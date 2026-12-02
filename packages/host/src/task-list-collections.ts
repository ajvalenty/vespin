import type { ListedAgent } from "@repo/features/agent-wire";
import {
  agentGraceEnd,
  type ContinuedBy,
  standsLive,
  TASK_LIST_READ,
  type TaskListLiveRows,
} from "@repo/features/task-list-live";
import {
  type ListedPullRequest,
  TASK_SETTLED,
  type TaskAgentPin,
  type TaskListAnswer,
  type TaskPullRequests,
} from "@repo/features/task-wire";
import {
  type Answered,
  type Confirmation,
  type EntityPool,
  type FieldChange,
  fieldKind,
  type HeldRows,
  KEPT_BY_SCOPE,
  type PoolRead,
  type RowKind,
  scopedCollection,
} from "@repo/sync";
import {
  and,
  createCollection,
  createLiveQueryCollection,
  inArray,
  isNull,
  localOnlyCollectionOptions,
  lt,
} from "@tanstack/db";
import { Deferred, Effect, FiberSet, Hash, Option, Schema, type Scope } from "effect";
import { drawnRows } from "./drawn-rows.js";
import { KEPT_LIST } from "./kept-lists.js";
import { keyedListLog } from "./list-moves.js";
import { drawnAtEdges, drawnPerTick } from "./live-collection.js";
import { confirmWrite, type SyncStanding, syncIdOf, type TxWait } from "./live-follow.js";
import { archivedAgents, heldApart, mergedByStart } from "./task-list-archived.js";
import { taskListContinuations } from "./task-list-continuations.js";
import { taskListPullRequests } from "./task-list-pull-requests.js";
import type { AgentRow, PastGrace, PlanRow } from "./task-list-rows.js";
import { planTallies } from "./task-list-tallies.js";
import { apartPlans, taskListTasks } from "./task-list-tasks.js";
import { timeOrdered } from "./time-ordered.js";

const STORED_AGE_EVERY_MILLIS = 60 * 60 * 1000;

const RECHECKS = 3;

export const PLAN = fieldKind((row: PlanRow) => row.id);

export const AGENT = fieldKind((row: AgentRow) => row.id);

export const TASK_LIST_KEEPING = {
  WHOLE: "whole",
  STORED: "stored",
} as const;

export type TaskListKeeping = (typeof TASK_LIST_KEEPING)[keyof typeof TASK_LIST_KEEPING];

export interface TaskListKinds {
  readonly plan: RowKind<PlanRow, FieldChange<PlanRow>>;
  readonly agent: RowKind<AgentRow, FieldChange<AgentRow>>;
  readonly stored: boolean;
}

const WHOLE_KINDS: TaskListKinds = { plan: PLAN, agent: AGENT, stored: false };

const TASK_LIST_KEPT_GENERATION = 1;

function storedVersion(): number {
  const keptRows = JSON.stringify({
    generation: TASK_LIST_KEPT_GENERATION,
    rows: Schema.toJsonSchemaDocument(TASK_LIST_READ.rows),
  });

  return Hash.string(keptRows) >>> 0;
}

export function taskListKinds(keeping: TaskListKeeping): TaskListKinds {
  if (keeping === TASK_LIST_KEEPING.WHOLE) return WHOLE_KINDS;
  const version = storedVersion();

  return {
    plan: { ...PLAN, stored: { name: "plan", version } },
    agent: { ...AGENT, stored: { name: "agent", version } },
    stored: true,
  };
}

export interface LiveTaskList {
  readonly list: TaskListAnswer;
  readonly taskAgents: readonly ListedAgent[];
  readonly taskPullRequests: readonly TaskPullRequests[];
  readonly agentPullRequests: readonly ListedPullRequest[];
  readonly taskAgentPins: readonly TaskAgentPin[];
  readonly pendingTasks: readonly string[];
}

export interface TaskListDependencies {
  readonly pool: EntityPool;
  readonly draw: (read: LiveTaskList) => void;
  readonly txWait: () => TxWait | undefined;
  readonly readAgain: (id: string) => Effect.Effect<TaskListLiveRows | undefined>;
  readonly kinds?: TaskListKinds;
}

export interface TaskListCollections {
  readonly answer: (
    rows: TaskListLiveRows,
    standing?: SyncStanding,
    liveSince?: number,
    kept?: TaskListKept,
  ) => Effect.Effect<boolean>;
  readonly stored: () => StoredTaskList | undefined;
  readonly keptDrawn: Effect.Effect<void>;
  readonly holds: (id: string) => boolean;
  readonly mark: () => ColdMark;
  readonly cold: (rows: TaskListLiveRows, mark: ColdMark) => Effect.Effect<void>;
}

const taskListKeptSchema = Schema.Struct({
  at: Schema.String,
  taskWorkspaces: Schema.optionalKey(Schema.Array(Schema.String)),
});

type TaskListKept = typeof taskListKeptSchema.Type;

const decodeKept = Schema.decodeUnknownOption(taskListKeptSchema);

interface StoredTaskList {
  readonly kept: TaskListKept | undefined;
}

interface ColdMark {
  readonly answers: number;
  readonly asked: number;
}

const DRAWN_CHUNK = 100;

function inChunks(
  keys: readonly string[],
  draw: (keys: readonly string[]) => void,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    for (let at = 0; at < keys.length; at += DRAWN_CHUNK) {
      if (at > 0) yield* Effect.yieldNow;
      draw(keys.slice(at, at + DRAWN_CHUNK));
    }
  });
}

function agedOut(
  candidates: Iterable<string>,
  planOf: (id: string) => PlanRow | undefined,
  pinnedThroughAgent: (taskId: string) => boolean,
  liveSince: number,
): ReadonlySet<string> {
  const left = new Set<string>();

  for (const id of candidates) {
    const plan = planOf(id);

    if (plan !== undefined && !standsLive(plan, pinnedThroughAgent(id), liveSince)) left.add(id);
  }

  return left;
}

function storedAged(
  pool: EntityPool,
  kinds: TaskListKinds,
  liveSince: number,
): Effect.Effect<{ readonly plans: readonly string[]; readonly agents: readonly string[] }> {
  return Effect.gen(function* () {
    const plans = yield* pool.collection(kinds.plan);
    const agents = yield* pool.collection(kinds.agent);
    const pending = pool.standing(kinds.plan)?.pending;

    const candidates = yield* loadedOnce(() =>
      createLiveQueryCollection({
        query: (q) =>
          q
            .from({ plan: plans })
            .where(({ plan }) =>
              and(
                inArray(plan.status, [...TASK_SETTLED]),
                isNull(plan.pinnedAt),
                lt(plan.updatedAt, liveSince),
              ),
            )
            .select(({ plan }) => ({ id: plan.id })),
        startSync: true,
        gcTime: 0,
      }),
    );

    const ids = candidates.map(({ id }) => id).filter((id) => pending?.has(id) !== true);

    if (ids.length === 0) return { plans: [], agents: [] };

    const theirs = yield* loadedOnce(() =>
      createLiveQueryCollection({
        query: (q) =>
          q
            .from({ agent: agents })
            .where(({ agent }) => inArray(agent.taskId, ids))
            .select(({ agent }) => ({
              id: agent.id,
              taskId: agent.taskId,
              pinnedAt: agent.pinnedAt,
            })),
        startSync: true,
        gcTime: 0,
      }),
    );

    const pinned = new Set(
      theirs.flatMap(({ taskId, pinnedAt }) => (pinnedAt === null ? [] : [taskId])),
    );

    const aged = new Set(ids.filter((id) => !pinned.has(id)));

    return {
      plans: [...aged],
      agents: theirs.flatMap(({ id, taskId }) => (taskId !== null && aged.has(taskId) ? [id] : [])),
    };
  });
}

function loadedOnce<Row extends object>(
  made: () => {
    readonly preload: () => Promise<void>;
    readonly toArray: readonly Row[];
    readonly cleanup: () => Promise<void>;
  },
): Effect.Effect<readonly Row[]> {
  return Effect.promise(async () => {
    const read = made();

    try {
      await read.preload();

      return read.toArray;
    } finally {
      await read.cleanup();
    }
  });
}

function concatenated<Value>(live: readonly Value[], apart: readonly Value[]): readonly Value[] {
  return apart.length === 0 ? live : [...live, ...apart];
}

function merged<Value>(
  merge: (live: readonly Value[], apart: readonly Value[]) => readonly Value[],
  keyOf: (value: Value) => string,
): (live: readonly Value[], apart: readonly Value[]) => readonly Value[] {
  const logged = keyedListLog(keyOf);

  let last:
    | { live: readonly Value[]; apart: readonly Value[]; merged: readonly Value[] }
    | undefined;

  return (live, apart) => {
    if (last?.live !== live || last.apart !== apart) {
      last = { live, apart, merged: logged(merge(live, apart)) };
    }

    return last.merged;
  };
}

export function taskListCollections(
  dependencies: TaskListDependencies,
): Effect.Effect<TaskListCollections, never, Scope.Scope> {
  return Effect.gen(function* () {
    const { pool } = dependencies;
    let planKeys = new Set<string>();
    let agentKeys = new Set<string>();
    const mayAge = timeOrdered();
    const agentsOfTask = new Map<string, Set<string>>();
    const taskOfAgent = new Map<string, string>();
    let answers = 0;
    const letGoAt = new Map<string, number>();
    let agedThrough: number | undefined;
    let coldAsked = 0;
    const coldDrawnBy = new Map<string, number>();
    let open = true;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        open = false;
      }),
    );

    const confirmation = (): Confirmation | undefined => {
      const wait = dependencies.txWait();

      return wait === undefined ? undefined : (txid) => confirmWrite(wait, txid);
    };

    const redraw = () => Effect.suspend(() => ticks.drawn);

    const drawnPlans = yield* drawnRows<PlanRow>(PLAN.key);
    const apart = apartPlans();
    const drawnAgents = yield* drawnRows<AgentRow>(AGENT.key);
    const drawnStarted = yield* drawnRows<AgentRow>(AGENT.key);
    const continuations = yield* taskListContinuations(drawnStarted.collection);
    const continuedBy = new Map<string, ContinuedBy>();
    const archived = archivedAgents((agentId) => continuedBy.get(agentId));
    const tallies = planTallies((agentId) => pastGrace.get(agentId));

    const continuedMoves = continuations.subscribeChanges(
      (changes) => {
        const moved = new Set<string>();

        for (const change of changes) {
          const { agentId } = change.value;

          if (agentId === undefined) continue;
          moved.add(agentId);

          if (change.type === "delete") continuedBy.delete(agentId);
          else continuedBy.set(agentId, change.value.continuedBy);
        }

        archived.continued(moved);
      },
      { includeInitialState: false },
    );

    yield* Effect.addFinalizer(() => Effect.sync(() => continuedMoves.unsubscribe()));

    const plansDrawn = (keys: readonly string[]) => {
      for (const key of keys) {
        const row = plans.row(key);

        if (row === undefined || standsLive(row, false, Number.POSITIVE_INFINITY)) {
          mayAge.delete(key);
        } else mayAge.set(key, row.updatedAt);
      }

      const rowOf = (key: string) => plans.row(key) ?? coldPlans.row(key);
      drawnPlans.drawn(keys, (key) => (tallies.holds(key) ? rowOf(key) : undefined));
      apart.drawn(keys, (key) => (tallies.holds(key) ? undefined : rowOf(key)));
    };

    const plansRedraw: PoolRead<PlanRow>["redraw"] = (keys) =>
      Effect.suspend(() => {
        plansDrawn(keys);

        return ticks.drawn;
      });

    const kinds = dependencies.kinds ?? WHOLE_KINDS;
    const owns = kinds.stored ? ({ owns: true } as const) : undefined;

    const plans: HeldRows<PlanRow> = yield* pool.stand(kinds.plan, {
      redraw: plansRedraw,
      confirmation,
      adopts: () => true,
      kept: KEPT_LIST.TASK_LIST_PLANS,
      ...owns,
    });

    const agentsDrawn = (keys: readonly string[]) => {
      const rows = new Map(keys.map((key) => [key, agents.row(key) ?? coldAgents.row(key)]));

      for (const key of keys) {
        const taskId = agents.row(key)?.taskId ?? undefined;
        const was = taskOfAgent.get(key);

        if (was === taskId) continue;

        if (was !== undefined) agentsOfTask.get(was)?.delete(key);

        if (was !== undefined && agentsOfTask.get(was)?.size === 0) agentsOfTask.delete(was);

        if (taskId === undefined) {
          taskOfAgent.delete(key);
          continue;
        }

        taskOfAgent.set(key, taskId);
        agentsOfTask.set(taskId, (agentsOfTask.get(taskId) ?? new Set()).add(key));
      }

      const liveOf = (key: string) => {
        const row = rows.get(key);

        return row === undefined || heldApart(row) ? undefined : row;
      };

      drawnAgents.drawn(keys, liveOf);
      drawnStarted.drawn(keys, (key) => {
        const row = rows.get(key);

        return row?.startedFrom == null ? undefined : row;
      });
      archived.drawn(keys, (key) => rows.get(key));
      const turned = tallies.drawn(keys, liveOf);

      if (turned.length > 0) plansDrawn(turned);
    };

    const agentsRedraw: PoolRead<AgentRow>["redraw"] = (keys) =>
      Effect.suspend(() => {
        agentsDrawn(keys);

        return ticks.drawn;
      });

    const agents: HeldRows<AgentRow> = yield* pool.stand(kinds.agent, {
      redraw: agentsRedraw,
      confirmation,
      kept: KEPT_LIST.TASK_LIST_AGENTS,
      ...owns,
    });

    let coldPlanKeys: readonly string[] = [];
    let coldAgentKeys: readonly string[] = [];

    const coldPlans: HeldRows<PlanRow> = yield* pool.stand(PLAN, {
      redraw: plansRedraw,
      confirmation,
    });

    const coldAgents: HeldRows<AgentRow> = yield* pool.stand(AGENT, {
      redraw: agentsRedraw,
      confirmation,
    });

    const settleCold = Effect.suspend(() => {
      const planKeys = coldPlanKeys.filter((id) => !plans.holds(id));
      const agentKeys = coldAgentKeys.filter((id) => !agents.holds(id));

      if (planKeys.length === coldPlanKeys.length && agentKeys.length === coldAgentKeys.length) {
        return Effect.void;
      }

      coldPlanKeys = planKeys;
      coldAgentKeys = agentKeys;

      return Effect.asVoid(
        Effect.all([
          coldPlans.answer([], { held: coldPlanKeys }),
          coldAgents.answer([], { held: coldAgentKeys }),
        ]),
      );
    });

    const pastGrace = yield* scopedCollection(() =>
      createCollection(
        localOnlyCollectionOptions<PastGrace, string>({ getKey: (row) => row.agentId }),
      ),
    );

    const gracedMoves = pastGrace.subscribeChanges(
      (changes) => {
        tallies.graced(
          changes.flatMap((change) =>
            change.previousValue === undefined
              ? [change.value]
              : [change.value, change.previousValue],
          ),
        );
      },
      { includeInitialState: false },
    );

    yield* Effect.addFinalizer(() => Effect.sync(() => gracedMoves.unsubscribe()));

    const waiting = yield* scopedCollection(() =>
      createLiveQueryCollection({
        query: (q) =>
          q
            .from({ agent: drawnAgents.collection })
            .fn.where(({ agent }) => agentGraceEnd(agent) !== undefined)
            .fn.select(({ agent }) => ({
              agentId: agent.id,
              taskId: agent.taskId,
              end: agentGraceEnd(agent),
            })),
        gcTime: KEPT_BY_SCOPE,
        startSync: true,
      }),
    );

    const pullRequests = yield* taskListPullRequests(drawnAgents.collection);

    const tasks = yield* taskListTasks({
      plans: drawnPlans.collection,
      apart,
      agents: drawnAgents.collection,
      pastGrace,
      continuations,
      archived: { activityOf: archived.activityOf, moved: archived.activityMoved },
      tallies: { tallyOf: tallies.tallyOf, moved: tallies.moved },
    });

    const gracesAt = (at: number): number | undefined => {
      const waits = new Set<string>();
      const ended: PastGrace[] = [];
      let next: number | undefined;

      for (const { agentId, taskId, end } of waiting.values()) {
        if (end === undefined) continue;
        waits.add(agentId);

        if (at < end) next = next === undefined ? end : Math.min(next, end);
        else if (pastGrace.get(agentId)?.taskId !== taskId) ended.push({ agentId, taskId });
      }

      const gone = [...pastGrace.keys()].filter(
        (id) => !waits.has(id) || ended.some((each) => each.agentId === id),
      );

      if (gone.length > 0) pastGrace.delete(gone);

      if (ended.length > 0) pastGrace.insert(ended);

      return next;
    };

    let list: TaskListAnswer | undefined;
    const taskAgents = merged(mergedByStart<ListedAgent>, (agent) => agent.id);
    const agentPullRequests = merged(concatenated<ListedPullRequest>, (listed) => listed.agentId);

    const drawn: Effect.Effect<void> = yield* drawnAtEdges((at) => {
      if (!open) return undefined;
      const edge = gracesAt(at);
      const listed = tasks.plans();

      if (list?.tasks !== listed) list = { tasks: listed };

      dependencies.draw({
        list,
        taskAgents: taskAgents(tasks.taskAgents(), archived.taskAgents()),
        taskAgentPins: tasks.taskAgentPins(),
        taskPullRequests: tallies.taskPullRequests(),
        agentPullRequests: agentPullRequests(
          pullRequests.agentPullRequests(),
          archived.agentPullRequests(),
        ),
        pendingTasks: plans.pending(),
      });

      return edge;
    });

    const ticks = yield* drawnPerTick(drawn);

    const shownAtStand = plans.rows().length + agents.rows().length > 0;
    const keptDrawn = yield* Deferred.make<void>();

    if (!(plans.loaded || agents.loaded || shownAtStand))
      yield* Deferred.succeed(keptDrawn, undefined);
    else {
      planKeys = new Set(plans.synced().map((row) => row.id));
      agentKeys = new Set(agents.synced().map((row) => row.id));

      yield* Effect.forkScoped(
        Effect.gen(function* () {
          yield* inChunks(
            plans.rows().map((row) => row.id),
            plansDrawn,
          );
          yield* ticks.drawn;
          yield* Deferred.succeed(keptDrawn, undefined);
          yield* inChunks(
            agents.rows().map((row) => row.id),
            agentsDrawn,
          );
          yield* ticks.drawn;
        }),
      );
    }

    const mark = (): ColdMark => {
      coldAsked += 1;

      return { answers, asked: coldAsked };
    };

    const rechecks = yield* FiberSet.make<void>();

    const recheck = (id: string, tries: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        const at = mark();
        const rows = yield* dependencies.readAgain(id);

        if (rows !== undefined && open) yield* drawnCold(rows, at, tries);
      });

    const drawnCold = (rows: TaskListLiveRows, at: ColdMark, tries: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        const letGoSince = (id: string) => (letGoAt.get(id) ?? 0) > at.answers;
        const drawnLater = (id: string) => (coldDrawnBy.get(id) ?? 0) > at.asked;

        const standing = (row: { readonly id: string }) =>
          !letGoSince(row.id) && !drawnLater(row.id);

        const letGo = new Set([
          ...rows.tasks
            .filter((row) => !plans.holds(row.id) && letGoSince(row.id) && !drawnLater(row.id))
            .map((row) => row.id),
          ...rows.agents
            .filter(
              (row) =>
                !agents.holds(row.id) &&
                !drawnLater(row.id) &&
                (letGoSince(row.id) || (row.taskId !== null && letGoSince(row.taskId))),
            )
            .flatMap((row) => (row.taskId === null ? [] : [row.taskId])),
        ]);

        if (tries < RECHECKS) {
          for (const id of letGo) yield* FiberSet.run(rechecks, recheck(id, tries + 1));
        }

        const planRows = rows.tasks.filter((row) => !plans.holds(row.id) && standing(row));

        const agentRows = rows.agents.filter(
          (row) =>
            !agents.holds(row.id) &&
            standing(row) &&
            row.taskId !== null &&
            standing({ id: row.taskId }),
        );

        if (planRows.length + agentRows.length === 0) return;

        const tasksDrawn = new Set(planRows.map((row) => row.id));
        const answered = new Set(agentRows.map((row) => row.id));
        const inSnapshot = new Set(rows.agents.map((row) => row.id));

        const omitted = coldAgentKeys.filter(
          (id) => !inSnapshot.has(id) && tasksDrawn.has(coldAgents.row(id)?.taskId ?? ""),
        );

        for (const id of [...tasksDrawn, ...answered, ...omitted]) {
          coldDrawnBy.set(id, at.asked);
        }

        const gone = new Set(omitted);
        coldPlanKeys = [...new Set([...coldPlanKeys, ...tasksDrawn])];
        coldAgentKeys = [...new Set([...coldAgentKeys, ...answered])].filter((id) => !gone.has(id));
        yield* coldPlans.answer(planRows, { held: coldPlanKeys });
        yield* coldAgents.answer(agentRows, { held: coldAgentKeys });
        plansDrawn([...tasksDrawn]);
        agentsDrawn([...answered, ...omitted]);
        yield* redraw();
      });

    return {
      answer: (answeredRows, standing, liveSince, kept) =>
        Effect.suspend(() => {
          const past = standing?.past !== undefined;
          const gone = new Set(past ? standing.gone : []);
          const answeredPlans = new Map(answeredRows.tasks.map((row) => [row.id, row]));
          const answeredAgents = new Map(answeredRows.agents.map((row) => [row.id, row]));
          const planOf = (id: string) => answeredPlans.get(id) ?? plans.row(id);
          const agentOf = (id: string) => answeredAgents.get(id) ?? agents.row(id);

          const holdsAgent = (id: string) =>
            !gone.has(id) && (answeredAgents.has(id) || (past && agentKeys.has(id)));

          const holdsPlan = (id: string) =>
            !gone.has(id) && (answeredPlans.has(id) || (past && planKeys.has(id)));

          const answeredOfTask = new Map<string, string[]>();

          for (const { id, taskId } of answeredRows.agents) {
            if (taskId === null) continue;
            const ofTask = answeredOfTask.get(taskId) ?? [];
            ofTask.push(id);
            answeredOfTask.set(taskId, ofTask);
          }

          const agentsOf = (taskId: string): readonly string[] => [
            ...new Set(
              [
                ...(past ? (agentsOfTask.get(taskId) ?? []) : []),
                ...(answeredOfTask.get(taskId) ?? []),
              ].filter((id) => holdsAgent(id) && agentOf(id)?.taskId === taskId),
            ),
          ];

          const pinnedThroughAgent = (taskId: string) =>
            agentsOf(taskId).some((id) => (agentOf(id)?.pinnedAt ?? null) !== null);

          const left =
            liveSince === undefined
              ? new Set<string>()
              : agedOut(
                  [...(past ? mayAge.before(liveSince) : []), ...answeredPlans.keys()].filter(
                    holdsPlan,
                  ),
                  planOf,
                  pinnedThroughAgent,
                  liveSince,
                );

          const leftAgents = new Set([...left].flatMap(agentsOf));
          const ofStanding = (row: AgentRow) => row.taskId === null || !left.has(row.taskId);

          const rows = {
            plans: answeredRows.tasks.filter((row) => !left.has(row.id)),
            agents: answeredRows.agents.filter(ofStanding),
          };

          const plansGone = past
            ? [...gone, ...left].filter((id) => planKeys.has(id))
            : [...planKeys].filter((id) => !answeredPlans.has(id) || left.has(id));

          const agentsGone = past
            ? [...gone, ...leftAgents].filter((id) => agentKeys.has(id))
            : [...agentKeys].filter((id) => !answeredAgents.has(id) || leftAgents.has(id));

          const letGoKeys = plans.onDisk ? [...gone, ...left] : [...plansGone, ...agentsGone];

          const still =
            past && rows.plans.length + rows.agents.length === 0 && letGoKeys.length === 0;

          const keptAgedOut = Effect.suspend(() => {
            if (!plans.onDisk || liveSince === undefined) return Effect.void;

            if (agedThrough !== undefined && liveSince - agedThrough < STORED_AGE_EVERY_MILLIS) {
              return Effect.void;
            }

            agedThrough = liveSince;

            return Effect.gen(function* () {
              const aged = yield* storedAged(pool, kinds, liveSince);

              if (aged.agents.length > 0) yield* agents.answer([], { gone: aged.agents });

              if (aged.plans.length > 0) yield* plans.answer([], { gone: aged.plans });
            });
          });

          if (still) return Effect.as(keptAgedOut, false);
          answers += 1;
          const first = answers === 1;

          for (const id of letGoKeys) letGoAt.set(id, answers);

          if (!past) {
            planKeys = new Set();
            agentKeys = new Set();
          }

          for (const id of plansGone) planKeys.delete(id);

          for (const id of agentsGone) agentKeys.delete(id);

          for (const row of rows.plans) if (!gone.has(row.id)) planKeys.add(row.id);

          for (const row of rows.agents) if (!gone.has(row.id)) agentKeys.add(row.id);

          const at = syncIdOf(standing);
          const sinceAt = { ...(at === undefined ? undefined : { at }), cursor: kept };

          const answered = (held: ReadonlySet<string>, letGo: Iterable<string>): Answered =>
            past ? { gone: [...new Set(letGo)], ...sinceAt } : { held: [...held], ...sinceAt };

          const plansAnswered = answered(planKeys, [...gone, ...left]);
          const agentsAnswered = answered(agentKeys, [...gone, ...leftAgents]);

          return Effect.gen(function* () {
            const plansMoved = yield* plans.answer(rows.plans, plansAnswered);
            const agentsMoved = yield* agents.answer(rows.agents, agentsAnswered);

            yield* keptAgedOut;

            yield* settleCold;
            yield* inChunks(plansMoved, plansDrawn);
            yield* inChunks(agentsMoved, agentsDrawn);
            yield* past && !first ? ticks.soon : ticks.drawn;

            return plansMoved.length + agentsMoved.length > 0;
          });
        }),
      keptDrawn: Deferred.await(keptDrawn),
      stored: () => {
        if (!plans.loaded && !agents.loaded) return undefined;
        const plansAt = Option.getOrUndefined(decodeKept(plans.stored));
        const agentsAt = Option.getOrUndefined(decodeKept(agents.stored));

        return { kept: plansAt !== undefined && plansAt.at === agentsAt?.at ? plansAt : undefined };
      },
      holds: (id) =>
        plans.holds(id) || agents.holds(id) || coldPlans.holds(id) || coldAgents.holds(id),
      mark,
      cold: (rows, at) => drawnCold(rows, at, 0),
    };
  });
}
