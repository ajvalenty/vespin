import { agentTable } from "@repo/database/schemas/agent";
import { user } from "@repo/database/schemas/auth";
import { managerChatMessage } from "@repo/database/schemas/manager-chat-message";
import { managerChatReaction } from "@repo/database/schemas/manager-chat-reaction";
import {
  MANAGER_CHAT_REACTION,
  MANAGER_CHAT_REACTION_NAMES,
  type ManagerChatAttachment,
} from "@repo/features/manager-chat-live";
import { sql } from "drizzle-orm";

const REACTION_ORDER = sql`array[${sql.join(
  Object.values(MANAGER_CHAT_REACTION).map((kind) => sql.raw(`'${kind}'`)),
  sql`, `,
)}]`;

const REACTION_LIST = {
  KINDS: "kind",
  COUNTS: "count",
  REACTED: "reacted",
  EMOJI: "emoji",
} as const;

function reactionListOf<Value>(
  userId: string,
  field: (typeof REACTION_LIST)[keyof typeof REACTION_LIST],
) {
  return sql<Value[]>`array(
    select ${sql.identifier(field)}
    from (
      select
        ${managerChatReaction.kind} as kind,
        count(*)::int as count,
        coalesce(bool_or(${managerChatReaction.reactorUserId} = ${userId}), false) as reacted,
        min(${managerChatReaction.emoji}) as emoji,
        min(${managerChatReaction.createdAt}) as given_at
      from ${managerChatReaction}
      where ${managerChatReaction.agentId} = ${managerChatMessage.agentId}
        and ${managerChatReaction.messageId} = ${managerChatMessage.id}
      group by ${managerChatReaction.kind}
    ) as given
    order by array_position(${REACTION_ORDER}, given.kind), given.given_at, given.kind
  )`;
}

const REACTOR_LIST = {
  KINDS: "kind",
  NAMES: "name",
} as const;

function reactorListOf(userId: string, field: (typeof REACTOR_LIST)[keyof typeof REACTOR_LIST]) {
  return sql<string[]>`array(
    select ${sql.identifier(field)}
    from (
      select
        ${managerChatReaction.kind} as kind,
        coalesce(${user.name}, ${agentTable.title}, '') as name,
        row_number() over (
          partition by ${managerChatReaction.kind}
          order by ${managerChatReaction.createdAt}, ${managerChatReaction.reactorUserId} nulls first
        ) as place
      from ${managerChatReaction}
      left join ${user} on ${user.id} = ${managerChatReaction.reactorUserId}
      left join ${agentTable} on ${agentTable.id} = ${managerChatReaction.agentId}
        and ${managerChatReaction.reactorUserId} is null
      where ${managerChatReaction.agentId} = ${managerChatMessage.agentId}
        and ${managerChatReaction.messageId} = ${managerChatMessage.id}
        and ${managerChatReaction.reactorUserId} is distinct from ${userId}
    ) as giver
    where giver.place <= ${sql.raw(String(MANAGER_CHAT_REACTION_NAMES))}
    order by giver.kind, giver.place
  )`;
}

export function managerChatMessageColumns(userId: string) {
  return {
    columns: {
      id: managerChatMessage.id,
      seq: sql<number>`(${managerChatMessage.seq})::float8`,
      clientKey: managerChatMessage.clientKey,
      authorKind: managerChatMessage.authorKind,
      authorUserId: managerChatMessage.authorUserId,
      authorName: managerChatMessage.authorName,
      text: managerChatMessage.text,
      attachments: sql<readonly ManagerChatAttachment[]>`${managerChatMessage.attachments}`,
      threadRoot: managerChatMessage.threadRoot,
      broadcast: managerChatMessage.broadcast,
      turnId: sql<string | null>`${managerChatMessage.turnId}`,
      lineId: sql<string | null>`${managerChatMessage.lineId}`,
      inboxMessageId: sql<string | null>`${managerChatMessage.inboxMessageId}`,
      reactionKinds: reactionListOf<string>(userId, REACTION_LIST.KINDS),
      reactionCounts: reactionListOf<number>(userId, REACTION_LIST.COUNTS),
      reactionsReacted: reactionListOf<boolean>(userId, REACTION_LIST.REACTED),
      reactionEmoji: reactionListOf<string>(userId, REACTION_LIST.EMOJI),
      reactorKinds: reactorListOf(userId, REACTOR_LIST.KINDS),
      reactorNames: reactorListOf(userId, REACTOR_LIST.NAMES),
    },
    instants: { createdAt: managerChatMessage.createdAt, editedAt: managerChatMessage.editedAt },
  } as const;
}
