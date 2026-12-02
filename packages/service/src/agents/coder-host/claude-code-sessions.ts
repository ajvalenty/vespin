import { CLAUDE_EXECUTABLE } from "@repo/agent-runner/pins";
import {
  type ClaudeCodeConfig,
  EFFORT,
  type Effort,
  INPUT_LINE,
  RUNNER_ENV,
  RUNNER_HARNESS,
} from "@repo/agent-runner/protocol";
import { type Agent, readAgentRouting } from "@repo/database/models/agent-store";
import {
  openProviderKey,
  PROVIDER_KEY_UNREADABLE,
  parseKeyRing,
} from "@repo/database/models/provider-key-seal";
import { listProviderKeyRows } from "@repo/database/models/provider-key-store";
import { AGENT_MACHINE, AGENT_PAYER } from "@repo/features/agent-wire";
import { MODEL_PROVIDER, MODEL_SPEED } from "@repo/features/models-wire";
import {
  PROVIDER_KEY_KIND,
  PROVIDER_KEY_PROVIDER,
  PROVIDER_KEY_STATUS,
  planLimitResetsAt,
} from "@repo/features/provider-key-wire";
import { Clock, Effect, Option, type Redacted, Result } from "effect";
import { ownApiKeyOf } from "../../accounts/own-api-key.js";
import { HostedEnvironment } from "../../environment.js";
import { providerModelOf } from "../../providers/model-catalog.js";
import { LaunchRefused, type MachineLayout } from "../machine/agent-machine.js";
import { LAUNCH_SWAP } from "../sandbox-firewall.js";
import { KEY_REFUSAL, PLAN_REFUSAL, type SessionTurn } from "../sessions/agent-sessions.js";
import { BEARER_PREFIX } from "../workspace-mcp/bearer.js";
import { launchPayerOf, roomAfterLimit } from "./agent-runtime-choice.js";
import type { LaunchAdapter } from "./harness-adapter.js";
import { claudeCodeCommandRoute, claudeCodeHeldAsWords } from "./harness-commands.js";
import { launchAllowedCommands, launchPermissionMode } from "./permission-mode.js";
import {
  type HarnessLaunch,
  type RunnerServices,
  type RunnerSessionsOptions,
  runnerSessions,
} from "./runner-sessions.js";
import type { NativeSessions } from "./runtime-sessions.js";

const ANTHROPIC_API = "api.anthropic.com";

const CLI_CREDENTIAL = {
  PLAN: { variable: RUNNER_ENV.CLAUDE_TOKEN, header: "authorization", scheme: BEARER_PREFIX },
  API_KEY: { variable: RUNNER_ENV.API_KEY, header: "x-api-key", scheme: "" },
} as const;

type CliCredential = (typeof CLI_CREDENTIAL)[keyof typeof CLI_CREDENTIAL];

function launchCredential(
  sent: CliCredential,
  credential: Redacted.Redacted<string>,
): HarnessLaunch {
  return {
    env: {},
    credentials: [
      {
        variable: sent.variable,
        value: credential,
        target: { domain: ANTHROPIC_API },
        header: sent.header,
        scheme: sent.scheme,
        slot: LAUNCH_SWAP.CLAUDE,
      },
    ],
  };
}

const ON_MACHINE_LOGIN: HarnessLaunch = { env: {} };

function effortOf(effort: string): Effort | undefined {
  return Object.values(EFFORT).find((level) => level === effort);
}

export function claudeCodeAdapter(options: RunnerSessionsOptions): LaunchAdapter {
  const { userId } = options;

  const standingPlan = Effect.fnUntraced(function* (subscriptionId: string | undefined) {
    const rows = (yield* listProviderKeyRows(userId, PROVIDER_KEY_KIND.CLAUDE_SETUP_TOKEN)).filter(
      (each) => each.provider === PROVIDER_KEY_PROVIDER.ANTHROPIC,
    );

    const row =
      subscriptionId === undefined ? rows[0] : rows.find((each) => each.id === subscriptionId);

    if (row === undefined) {
      return yield* new LaunchRefused({
        reason: "no setup-token",
        planRefusal: PLAN_REFUSAL.SIGNED_OUT,
      });
    }

    if (row.status === PROVIDER_KEY_STATUS.INVALID) {
      return yield* new LaunchRefused({
        reason: "setup-token refused",
        planRefusal: PLAN_REFUSAL.SIGNED_OUT,
      });
    }

    const planResetsAt = planLimitResetsAt(row, yield* Clock.currentTimeMillis);

    if (planResetsAt !== undefined) {
      return yield* new LaunchRefused({
        reason: "plan limit reached",
        planRefusal: PLAN_REFUSAL.LIMIT_REACHED,
        planResetsAt,
      });
    }

    return row;
  });

  const recordedPayer = (agent: Agent) =>
    Effect.map(readAgentRouting(userId, agent.id), (routing) => ({
      payer: Option.getOrUndefined(Option.flatMapNullishOr(routing, (row) => row.payer)),
      subscriptionId: Option.getOrUndefined(
        Option.flatMapNullishOr(routing, (row) => row.subscriptionId),
      ),
    }));

  const keyRing = Effect.gen(function* () {
    const environment = yield* HostedEnvironment;
    const ring = environment.providerKeyEncryptionKeys;
    const parsed = ring === undefined ? undefined : parseKeyRing(ring);

    if (parsed === undefined || Result.isFailure(parsed)) {
      return yield* Effect.fail(new LaunchRefused({ reason: "no key ring" }));
    }

    return parsed.success;
  });

  const apiKeyCredential = Effect.fnUntraced(function* (keyId: string | undefined) {
    const environment = yield* HostedEnvironment;
    const key = yield* ownApiKeyOf(userId, PROVIDER_KEY_PROVIDER.ANTHROPIC, environment, keyId);

    if (key === undefined) {
      return yield* new LaunchRefused({ reason: "no API key", keyRefusal: KEY_REFUSAL.MISSING });
    }

    if (key === PROVIDER_KEY_UNREADABLE) {
      return yield* new LaunchRefused({
        reason: "API key unreadable",
        keyRefusal: KEY_REFUSAL.UNREADABLE,
      });
    }

    return launchCredential(CLI_CREDENTIAL.API_KEY, key);
  });

  const planCredential = Effect.fnUntraced(function* (subscriptionId: string | undefined) {
    const ring = yield* keyRing;
    const row = yield* standingPlan(subscriptionId);

    const opened = openProviderKey(
      ring,
      {
        userId,
        provider: PROVIDER_KEY_PROVIDER.ANTHROPIC,
        kind: PROVIDER_KEY_KIND.CLAUDE_SETUP_TOKEN,
      },
      row,
    );

    if (Result.isFailure(opened)) {
      return yield* new LaunchRefused({
        reason: "setup-token unreadable",
        planRefusal: PLAN_REFUSAL.UNREADABLE,
      });
    }

    return launchCredential(CLI_CREDENTIAL.PLAN, opened.success);
  });

  const config = (
    agent: Agent,
    layout: MachineLayout,
    resume: string | undefined,
    firstSequence: number,
    rewindBefore: string | undefined,
  ) =>
    Effect.gen(function* () {
      const model = providerModelOf(agent.model);

      if (model === undefined) return yield* Effect.fail(new LaunchRefused({ reason: "model" }));
      const mode = launchPermissionMode(agent);

      if (mode !== undefined && !layout.permissionModes) {
        return yield* new LaunchRefused({ reason: "permission mode", modesUnsupported: true });
      }

      const effort = effortOf(agent.effort);
      const { payer } = yield* recordedPayer(agent);

      const cacheHour = payer === AGENT_PAYER.API_KEY;

      const written: ClaudeCodeConfig = {
        harness: RUNNER_HARNESS.CLAUDE_CODE,
        cwd: layout.checkoutPath,
        agentId: agent.id,
        executable: layout.claudeExecutable ?? CLAUDE_EXECUTABLE,
        model: model.modelId,
        ...(effort === undefined ? undefined : { effort }),
        ...(model.speed === MODEL_SPEED.FAST ? { fast: true } : undefined),
        ...(cacheHour ? { promptCacheHour: true } : undefined),
        append: yield* options.instructions(agent, layout),
        ...(resume === undefined ? undefined : { resume }),
        ...(rewindBefore === undefined ? undefined : { rewindBefore }),
        firstSequence,
        eventsUrl: options.eventsUrl,
        mcpUrl: options.mcpUrl,
        integrations: yield* options.integrations(agent),
        ...(layout.installedSkills === undefined
          ? undefined
          : { installedSkills: layout.installedSkills }),
        ...mode,
        ...(yield* launchAllowedCommands(agent, mode)),
      };

      return written;
    });

  const ahead = (agent: Agent) => {
    const effort = effortOf(agent.effort);
    const model = providerModelOf(agent.model);

    const asked = Effect.gen(function* () {
      if (agent.machine === AGENT_MACHINE.DEVICE) return;
      const recorded = yield* recordedPayer(agent);

      if (recorded.payer === AGENT_PAYER.API_KEY) return;
      yield* standingPlan(recorded.subscriptionId).pipe(
        Effect.catchTag("LaunchRefused", (refused) =>
          Effect.flatMap(
            roomAfterLimit(userId, MODEL_PROVIDER.ANTHROPIC, recorded.subscriptionId),
            (room) => (room ? Effect.void : Effect.fail(refused)),
          ),
        ),
      );
    });

    return Effect.as(asked, {
      lines: [
        {
          type: INPUT_LINE.MODEL,
          ...(model === undefined
            ? undefined
            : { model: model.modelId, fast: model.speed === MODEL_SPEED.FAST }),
          ...(effort === undefined ? undefined : { effort }),
        },
      ],
    });
  };

  return {
    harness: RUNNER_HARNESS.CLAUDE_CODE,
    sessionsOnDisk: true,
    launch: (agent) =>
      Effect.gen(function* () {
        const turn = yield* launchPayerOf(userId, agent, MODEL_PROVIDER.ANTHROPIC);

        if (turn.payer === AGENT_PAYER.MAC_SIGN_IN) return ON_MACHINE_LOGIN;

        return yield* turn.payer === AGENT_PAYER.API_KEY
          ? apiKeyCredential(turn.subscriptionId)
          : planCredential(turn.subscriptionId);
      }),
    config,
    commandRoute: claudeCodeCommandRoute,
    heldAsWords: claudeCodeHeldAsWords,
    ahead,
  };
}

export const claudeCodeSessions = <Turn extends SessionTurn = SessionTurn>(
  options: RunnerSessionsOptions,
): Effect.Effect<NativeSessions<Turn>, never, RunnerServices> =>
  runnerSessions<Turn>(claudeCodeAdapter(options), options);
