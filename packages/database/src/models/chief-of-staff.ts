import { randomUUID } from "node:crypto";
import type { AgentPermissionMode } from "@repo/features/agent-approval-wire";
import { AGENT_KIND, AGENT_MACHINE, MANAGER_ROLE } from "@repo/features/agent-wire";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import { SqlSchema } from "effect/sql";
import { Database, type DatabaseServices, type StoreFailure } from "../core/query.js";
import { literal } from "../schemas/_helpers.js";
import { agentTable } from "../schemas/agent.js";
import { user } from "../schemas/auth.js";
import type { ConversationRuntime } from "../storage-vocabulary.js";
import { createAgent } from "./agent-store.js";

const CHIEF_OF_STAFF_NAME = "Chief of Staff";

const UNNAMED_MEMBER = "this member";

function chiefOfStaffStarterInstructions(memberName: string): string {
  const name = memberName.trim() === "" ? UNNAMED_MEMBER : memberName.trim();

  return `You're ${name}'s point person. You set up the team's Managers, hand work to them, and check in on how things are going.`;
}

export interface ChiefOfStaffChoice {
  readonly model: string;
  readonly effort: string;
  readonly runtime: ConversationRuntime;
  readonly permissionMode: AgentPermissionMode;
}

export interface WorkspaceMembership {
  readonly userId: string;
  readonly workspaceId: string;
}

const CHIEF_OF_STAFF_ROW = sql`${agentTable.managerRole} = ${literal(MANAGER_ROLE.CHIEF_OF_STAFF)}`;

const MembershipRowSchema = Schema.Struct({ userId: Schema.String, workspaceId: Schema.String });

const findChiefOfStaffId = SqlSchema.findOneOption({
  Request: MembershipRowSchema,
  Result: Schema.Struct({ id: Schema.String }),
  execute: ({ userId, workspaceId }) =>
    Database.use((db) =>
      db
        .select({ id: agentTable.id })
        .from(agentTable)
        .where(
          and(
            eq(agentTable.organizationId, workspaceId),
            eq(agentTable.servesUserId, userId),
            CHIEF_OF_STAFF_ROW,
          ),
        )
        .limit(1),
    ),
});

const findMemberName = SqlSchema.findOneOption({
  Request: Schema.String,
  Result: Schema.Struct({ name: Schema.String }),
  execute: (userId) =>
    Database.use((db) =>
      db.select({ name: user.name }).from(user).where(eq(user.id, userId)).limit(1),
    ),
});

export function ensureChiefOfStaff(
  membership: WorkspaceMembership,
  choice: ChiefOfStaffChoice,
): Effect.Effect<boolean, StoreFailure, DatabaseServices> {
  return Effect.gen(function* () {
    const { userId, workspaceId } = membership;

    if (Option.isSome(yield* findChiefOfStaffId(membership))) return false;
    const member = yield* findMemberName(userId);

    const made = yield* createAgent(userId, {
      taskId: null,
      workspaceId,
      idempotencyKey: randomUUID(),
      title: CHIEF_OF_STAFF_NAME,
      kind: AGENT_KIND.MANAGER,
      managerRole: MANAGER_ROLE.CHIEF_OF_STAFF,
      instructions: chiefOfStaffStarterInstructions(
        Option.match(member, {
          onNone: () => "",
          onSome: ({ name }) => name,
        }),
      ),
      model: choice.model,
      effort: choice.effort,
      runtime: choice.runtime,
      permissionMode: choice.permissionMode,
      machine: AGENT_MACHINE.VERCEL,
      repository: null,
      descriptionSnapshot: null,
      prompt: null,
    }).pipe(
      Effect.catch((failure) =>
        Effect.flatMap(findChiefOfStaffId(membership), (standing) =>
          Option.isSome(standing) ? Effect.succeed(Option.none()) : Effect.fail(failure),
        ),
      ),
    );

    return Option.isSome(made) && made.value.created;
  });
}
