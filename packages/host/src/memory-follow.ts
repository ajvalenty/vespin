import {
  AGENT_CALL_FAILURE,
  type MemoriesAnswerView,
  type MemoryForgetParams,
  type MemorySaveAnswerView,
  type MemorySaveParams,
} from "@repo/features/agent-view";
import { type LIVE_READ, LIVE_SIGNED_OUT } from "@repo/features/live-wire";
import {
  type MemoryLiveRow,
  memoriesOfLiveRows,
  WORKSPACE_MEMORIES_READ,
  type WorkspaceMemoriesLiveAnswer,
} from "@repo/features/memory-live";
import { type MemorySummary, memorySummarySchema } from "@repo/features/memory-wire";
import {
  type EntityPool,
  type FieldChange,
  fieldKind,
  ROW_GONE,
  type WriteDeclaration,
} from "@repo/sync";
import { Data, Effect, Schema, type Scope } from "effect";
import { type AppMemories, memoriesHolder, NO_KEYS_HELD } from "./app-state.js";
import { type HeldKept, type HeldKeptStore, keptHeld } from "./held-kept.js";
import { type HeldSlice, heldSlice } from "./live-collection.js";
import { followLiveRead, type LiveReadUnanswered } from "./live-read-follow.js";

const MEMORY = fieldKind((row: MemoryLiveRow) => row.id);

export class MemoriesKey extends Data.Class<{
  readonly workspaceId: string;
  readonly managerId: string | undefined;
}> {}

export interface MemoriesFollowDependencies {
  readonly seal: (
    key: MemoriesKey,
    userId: string,
    poll: boolean,
    after?: string,
  ) => Effect.Effect<WorkspaceMemoriesLiveAnswer | LiveReadUnanswered>;
  readonly accountId: () => string | undefined;
  readonly gate: () => boolean;
  readonly pool: EntityPool;
  readonly tell: (held: AppMemories) => void;
  readonly held?: HeldKeptStore | undefined;
}

const KEPT_MEMORIES = 10;

function keptMemories(store: HeldKeptStore): HeldKept<MemoriesKey, readonly MemorySummary[]> {
  const kept = keptHeld(store, {
    read: "memories",
    version: 1,
    entries: KEPT_MEMORIES,
    keyOf: (workspaceId: string) => workspaceId,
    schema: Schema.Array(memorySummarySchema),
    keptOf: (memories: readonly MemorySummary[]) => memories,
    rowsOf: (memories): readonly MemorySummary[] => memories,
  });

  return {
    loaded: (key) =>
      key.managerId === undefined ? kept.loaded(key.workspaceId) : Effect.undefined,
    keep: (key, memories) =>
      key.managerId === undefined ? kept.keep(key.workspaceId, memories) : Effect.void,
    forget: (key) => (key.managerId === undefined ? kept.forget(key.workspaceId) : Effect.void),
  };
}

export function heldMemories(
  dependencies: MemoriesFollowDependencies,
): Effect.Effect<HeldSlice<MemoriesKey>, never, Scope.Scope> {
  return heldSlice<typeof LIVE_READ.MEMORIES, MemoriesKey>({
    empty: NO_KEYS_HELD,
    path: (key) => [key.workspaceId, memoriesHolder(key.managerId)],
    gate: dependencies.gate,
    follow: (key, answers) => {
      const userId = dependencies.accountId();

      return followLiveRead(
        {
          seal: (poll, after) =>
            userId === undefined
              ? Effect.succeed(LIVE_SIGNED_OUT)
              : dependencies.seal(key, userId, poll, after),
          rows: WORKSPACE_MEMORIES_READ.rows,
          part: "memories",
          pool: dependencies.pool,
          kind: MEMORY,
          endsFollow: (failure) => failure === AGENT_CALL_FAILURE.NOT_FOUND,
          draw: memoriesOfLiveRows,
        },
        answers,
      );
    },
    tell: dependencies.tell,
    kept: dependencies.held === undefined ? undefined : keptMemories(dependencies.held),
  });
}

export function memoryForget(
  send: (forget: MemoryForgetParams) => Effect.Effect<MemoriesAnswerView>,
): WriteDeclaration<
  MemoryLiveRow,
  FieldChange<MemoryLiveRow>,
  MemoryForgetParams,
  MemoriesAnswerView
> {
  return {
    kind: MEMORY,
    keys: (forget) => [forget.id],
    change: () => () => ROW_GONE,
    send: (forget) =>
      Effect.map(send(forget), (answer) =>
        "memories" in answer ? { answer, txid: answer.txid } : { refused: answer },
      ),
  };
}

export function memorySave(
  send: (save: MemorySaveParams) => Effect.Effect<MemorySaveAnswerView>,
): WriteDeclaration<
  MemoryLiveRow,
  FieldChange<MemoryLiveRow>,
  MemorySaveParams,
  MemorySaveAnswerView
> {
  return {
    kind: MEMORY,
    keys: (save) => (save.replaces === undefined ? [] : [save.replaces]),
    change: (save) => () => ({ text: save.text }),
    send: (save) =>
      Effect.map(send(save), (answer) => {
        if (!("memory" in answer)) return { refused: answer };
        const { memory } = answer;

        return {
          answer,
          txid: undefined,
          taken: () => ({
            text: memory.text,
            keeperId: memory.keptBy?.userId ?? null,
            keeperName: memory.keptBy?.name ?? null,
            forgettable: memory.forgettable,
            updatedAt: memory.updatedAt,
          }),
        };
      }),
  };
}
