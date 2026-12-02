import {
  GEMINI_EFFORT,
  type GeminiConfig,
  type GeminiEffort,
  INPUT_LINE,
  type InputLine,
  RUNNER_ENV,
  RUNNER_HARNESS,
} from "@repo/agent-runner/protocol";
import type { Agent } from "@repo/database/models/agent-store";
import { AGENT_MACHINE } from "@repo/features/agent-wire";
import { MODEL_PROVIDER } from "@repo/features/models-wire";
import { EXPERIMENT } from "@repo/settings";
import { Effect, type Redacted } from "effect";
import { providerModelOf } from "../../providers/model-catalog.js";
import {
  LaunchRefused,
  type MachineLayout,
  type RunnerCredential,
} from "../machine/agent-machine.js";
import { LAUNCH_SWAP } from "../sandbox-firewall.js";
import type { SessionTurn } from "../sessions/agent-sessions.js";
import { experimentOnIn } from "../workspace-experiment-on.js";
import { apiKeyLaunch } from "./api-key-launch.js";
import type { LaunchAdapter } from "./harness-adapter.js";
import { geminiCommandRoute } from "./harness-commands.js";
import { launchAllowedCommands, launchPermissionMode } from "./permission-mode.js";
import {
  type RunnerServices,
  type RunnerSessionsOptions,
  runnerSessions,
} from "./runner-sessions.js";
import type { NativeSessions } from "./runtime-sessions.js";

const GOOGLE_KEY_HEADER = "x-goog-api-key";

const GEMINI_API = { domain: "generativelanguage.googleapis.com" } as const;

const FALLBACK_EFFORT: GeminiEffort = GEMINI_EFFORT.HIGH;

const EXPERIMENT_OFF = "gemini off in the workspace";

function apiKeyCredential(key: Redacted.Redacted<string>): RunnerCredential {
  return {
    variable: RUNNER_ENV.GEMINI_API_KEY,
    value: key,
    target: GEMINI_API,
    header: GOOGLE_KEY_HEADER,
    scheme: "",
    slot: LAUNCH_SWAP.GEMINI_KEY,
  };
}

function geminiModelOf(agent: Agent): string | undefined {
  const model = providerModelOf(agent.model);

  return model?.provider === MODEL_PROVIDER.GOOGLE ? model.modelId : undefined;
}

function effortOf(effort: string): GeminiEffort {
  return Object.values(GEMINI_EFFORT).find((level) => level === effort) ?? FALLBACK_EFFORT;
}

const experimentHeld = (agent: Agent) =>
  Effect.flatMap(experimentOnIn(agent.organizationId, EXPERIMENT.GEMINI), (on) =>
    on ? Effect.void : Effect.fail(new LaunchRefused({ reason: EXPERIMENT_OFF })),
  );

export function geminiAdapter(options: RunnerSessionsOptions): LaunchAdapter {
  const { userId } = options;

  const launch = (agent: Agent, _layout: MachineLayout) =>
    Effect.andThen(
      experimentHeld(agent),
      apiKeyLaunch(userId, agent, MODEL_PROVIDER.GOOGLE, apiKeyCredential),
    );

  const config = (
    agent: Agent,
    layout: MachineLayout,
    resume: string | undefined,
    firstSequence: number,
    _rewindBefore: string | undefined,
  ) =>
    Effect.gen(function* () {
      const model = geminiModelOf(agent);

      if (model === undefined) return yield* new LaunchRefused({ reason: "model" });

      if (agent.machine === AGENT_MACHINE.DEVICE) {
        return yield* new LaunchRefused({ reason: "no gemini" });
      }

      const mode = launchPermissionMode(agent);
      const allowed = yield* launchAllowedCommands(agent, mode);

      const written: GeminiConfig = {
        harness: RUNNER_HARNESS.GEMINI,
        cwd: layout.checkoutPath,
        agentId: agent.id,
        ...(resume === undefined ? undefined : { session: resume }),
        model,
        effort: effortOf(agent.effort),
        instructions: yield* options.instructions(agent, layout),
        firstSequence,
        eventsUrl: options.eventsUrl,
        mcpUrl: options.mcpUrl,
        integrations: yield* options.integrations(agent),
        ...mode,
        ...allowed,
      };

      return written;
    });

  const ahead = (agent: Agent) => {
    const model = geminiModelOf(agent);

    const choice: InputLine = {
      type: INPUT_LINE.MODEL,
      ...(model === undefined ? undefined : { model }),
      effort: effortOf(agent.effort),
    };

    return Effect.as(experimentHeld(agent), { lines: [choice] });
  };

  return {
    harness: RUNNER_HARNESS.GEMINI,
    sessionsOnDisk: true,
    sessionsInPlace: true,
    cutsSession: false,
    launch,
    config,
    ahead,
    commandRoute: geminiCommandRoute,
  };
}

export const geminiSessions = <Turn extends SessionTurn = SessionTurn>(
  options: RunnerSessionsOptions,
): Effect.Effect<NativeSessions<Turn>, never, RunnerServices> =>
  runnerSessions<Turn>(geminiAdapter(options), options);
