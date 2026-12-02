import { queryBuilder } from "@repo/database/core/query";
import { readVisibleAgent } from "@repo/database/models/agent-store";
import { agentReachableBy } from "@repo/database/models/workspace-store";
import { agentTable } from "@repo/database/schemas/agent";
import { member } from "@repo/database/schemas/auth";
import { managerChatMessage } from "@repo/database/schemas/manager-chat-message";
import { TOPIC } from "@repo/database/sync/notification";
import {
  agentSync,
  githubPersonalTokenSync,
  githubRepositoryReadSync,
  managerChatMessageSync,
  managerChatReactionSync,
  memberSync,
  userSync,
} from "@repo/database/sync/tables";
import { AGENT_KIND } from "@repo/features/agent-wire";
import { MANAGER_CHAT_PAGE, MANAGER_CHAT_READ } from "@repo/features/manager-chat-live";
import { and, desc, eq, lt, type SQL, sql } from "drizzle-orm";
import { Effect, Option } from "effect";
import { HOSTED_REFUSAL, hostedStoreOrUnavailable } from "../../http/http-effect.js";
import { bindLiveRead, liveRowsStatement, ownOrder } from "../live-read-binding.js";
import { managerChatMessageColumns } from "../manager-chat-rows.js";

const SEQ = /^\d{1,15}$/u;

function beforeOf(before: string): SQL | undefined {
  if (before === "") return undefined;

  return SEQ.test(before) ? lt(managerChatMessage.seq, Number(before)) : sql`false`;
}

function messagesStatement(userId: string, agentId: string, before: string) {
  return liveRowsStatement(
    MANAGER_CHAT_READ.parts.messages,
    {
      ordered: false,
      ...managerChatMessageColumns(userId),
    },
    (selection) =>
      ownOrder(
        queryBuilder
          .select(selection)
          .from(managerChatMessage)
          .innerJoin(agentTable, eq(agentTable.id, managerChatMessage.agentId))
          .innerJoin(
            member,
            and(eq(member.organizationId, agentTable.organizationId), eq(member.userId, userId)),
          )
          .where(
            and(
              eq(managerChatMessage.agentId, agentId),
              eq(agentTable.kind, AGENT_KIND.MANAGER),
              agentReachableBy(userId),
              beforeOf(before),
            ),
          )
          .orderBy(desc(managerChatMessage.seq))
          .limit(MANAGER_CHAT_PAGE + 1),
      ),
  );
}

export const managerChatRead = bindLiveRead(MANAGER_CHAT_READ, {
  reads: [
    managerChatMessageSync,
    managerChatReactionSync,
    agentSync,
    memberSync,
    userSync,
    githubPersonalTokenSync,
    githubRepositoryReadSync,
  ],
  topics: ({ userId, id }) => [
    [TOPIC.AGENT, id],
    [TOPIC.ACCOUNT, userId],
  ],
  statements: ({ userId, id, before }) => ({
    messages: messagesStatement(userId, id, before),
  }),
  admit: ({ userId, id }) =>
    Effect.flatMap(hostedStoreOrUnavailable(readVisibleAgent(userId, id)), (agent) =>
      Option.isSome(agent) && agent.value.kind === AGENT_KIND.MANAGER
        ? Effect.void
        : Effect.fail(HOSTED_REFUSAL.NOT_FOUND),
    ),
});
