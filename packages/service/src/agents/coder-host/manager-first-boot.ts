import type { DatabaseServices } from "@repo/database/core/query";
import type { beginAgentBoot } from "@repo/database/models/agent-boot-store";
import type { Agent } from "@repo/database/models/agent-store";
import type { Sandbox } from "@repo/sandbox";
import { Context, Effect } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import type { HostedRefusal } from "../../http/http-effect.js";
import type { AgentSessions } from "../sessions/agent-sessions.js";

export type ManagerFirstLine = NonNullable<Parameters<typeof beginAgentBoot>[2]>;

interface ManagerFirstBootService {
  readonly held: (
    sessions: AgentSessions,
    agent: Agent,
    first: ManagerFirstLine,
  ) => Effect.Effect<boolean, HostedRefusal, DatabaseServices | HttpClient.HttpClient | Sandbox>;
}

export const ManagerFirstBoot = Context.Reference<ManagerFirstBootService>(
  "@repo/service/ManagerFirstBoot",
  { defaultValue: () => ({ held: () => Effect.succeed(false) }) },
);
