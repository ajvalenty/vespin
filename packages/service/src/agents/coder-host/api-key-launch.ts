import type { Agent } from "@repo/database/models/agent-store";
import { PROVIDER_KEY_UNREADABLE } from "@repo/database/models/provider-key-seal";
import { AGENT_PAYER } from "@repo/features/agent-wire";
import type { ModelProvider } from "@repo/features/models-wire";
import { Effect, type Redacted } from "effect";
import { ownApiKeyOf } from "../../accounts/own-api-key.js";
import { HostedEnvironment } from "../../environment.js";
import { LaunchRefused, type RunnerCredential } from "../machine/agent-machine.js";
import { KEY_REFUSAL } from "../sessions/agent-sessions.js";
import { launchPayerOf } from "./agent-runtime-choice.js";
import type { HarnessLaunch } from "./runner-sessions.js";

export const apiKeyLaunch = (
  userId: string,
  agent: Agent,
  provider: ModelProvider,
  wire: (key: Redacted.Redacted<string>) => RunnerCredential,
) =>
  Effect.gen(function* () {
    const turn = yield* launchPayerOf(userId, agent, provider);

    if (turn.payer === AGENT_PAYER.MAC_SIGN_IN) {
      const onMachineLogin: HarnessLaunch = { env: {} };

      return onMachineLogin;
    }

    const environment = yield* HostedEnvironment;
    const key = yield* ownApiKeyOf(userId, provider, environment, turn.subscriptionId);

    if (key === undefined) {
      return yield* new LaunchRefused({ reason: "no API key", keyRefusal: KEY_REFUSAL.MISSING });
    }

    if (key === PROVIDER_KEY_UNREADABLE) {
      return yield* new LaunchRefused({
        reason: "API key unreadable",
        keyRefusal: KEY_REFUSAL.UNREADABLE,
      });
    }

    const launched: HarnessLaunch = { env: {}, credentials: [wire(key)] };

    return launched;
  });
