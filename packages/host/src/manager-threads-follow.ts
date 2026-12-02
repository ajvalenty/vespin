import type { FailureFacts } from "@repo/features/failure-facts";
import { type LIVE_READ, LIVE_SIGNED_OUT } from "@repo/features/live-wire";
import {
  MANAGER_THREADS_READ,
  type ManagerThreadsPageView,
  managerThreadsPageOf,
  managerThreadsPageViewSchema,
} from "@repo/features/manager-threads-live";
import { READ_MARK, type ReadMark, unreadThroughOf } from "@repo/features/read-mark";
import { Effect, Option, Schema, type Scope } from "effect";
import type { AppManagerThreads } from "./app-state.js";
import { NO_KEYS_HELD } from "./app-state.js";
import { type HeldKept, type HeldKeptStore, keptHeld } from "./held-kept.js";
import { type HeldAnswers, type HeldRows, type HeldSlice, heldSlice } from "./live-collection.js";
import type { LiveFailure, SealedRead } from "./live-follow.js";
import { pushedFailure, pushLive } from "./live-push.js";

interface ThreadsUnanswered {
  readonly failure: string;
  readonly cause?: FailureFacts;
}

type ThreadsPart = keyof typeof MANAGER_THREADS_READ.parts;

export interface ManagerThreadsFollowDependencies {
  readonly seal: (
    userId: string,
    poll: boolean,
    after?: string,
  ) => Effect.Effect<SealedRead<ThreadsPart> | ThreadsUnanswered>;
  readonly accountId: () => string | undefined;
  readonly gate: () => boolean;
  readonly now: () => number;
  readonly tell: (held: AppManagerThreads) => void;
  readonly held?: HeldKeptStore | undefined;
}

interface ThreadMarkPress {
  readonly agentId: string;
  readonly thread: string;
  readonly readMark: ReadMark;
  readonly unreadFrom?: { readonly messageId: string; readonly sentAt: number };
}

interface ThreadReminderPress {
  readonly agentId: string;
  readonly thread: string;
  readonly until: number | null;
  readonly messageId?: string | undefined;
}

export type HeldManagerThreads = HeldSlice<string> &
  HeldRows<string, ManagerThreadsPageView> & {
    readonly markingThread: (press: ThreadMarkPress) => Effect.Effect<void>;
    readonly remindingThread: (press: ThreadReminderPress) => Effect.Effect<void>;
    readonly redrawn: Effect.Effect<void>;
  };

type ThreadView = ManagerThreadsPageView["threads"][number];

const decodePage = Schema.decodeUnknownOption(MANAGER_THREADS_READ.rows);

function sealedOrGone(
  sealed: SealedRead<ThreadsPart> | ThreadsUnanswered,
  stands: boolean,
): SealedRead<ThreadsPart> | LiveFailure {
  return "failure" in sealed ? pushedFailure(sealed, stands) : sealed;
}

function keptThreads(store: HeldKeptStore): HeldKept<string, ManagerThreadsPageView> {
  return keptHeld(store, {
    read: "managerThreads",
    version: 1,
    entries: 1,
    keyOf: (userId: string) => userId,
    schema: managerThreadsPageViewSchema,
    keptOf: (page: ManagerThreadsPageView) => page,
    rowsOf: (page): ManagerThreadsPageView => page,
  });
}

function followThreads(
  dependencies: ManagerThreadsFollowDependencies,
  userId: string,
  answers: HeldAnswers<ManagerThreadsPageView>,
): Effect.Effect<void> {
  const stands = () => dependencies.gate() && dependencies.accountId() === userId;

  return pushLive({
    seal: (poll, after) =>
      stands()
        ? Effect.map(dependencies.seal(userId, poll, after), (sealed) =>
            sealedOrGone(sealed, stands()),
          )
        : Effect.succeed({ ...LIVE_SIGNED_OUT, gone: true }),
    decode: (rows) => Option.map(decodePage(rows), managerThreadsPageOf),
    publish: (page, cause) =>
      Effect.sync(() => {
        if (page === undefined) return answers.unanswered(cause);
        answers.answered(page);
      }),
  });
}

function withThread(
  page: ManagerThreadsPageView,
  agentId: string,
  thread: string,
  change: (held: ThreadView) => ThreadView,
): ManagerThreadsPageView {
  const at = page.threads.findIndex((held) => held.agentId === agentId && held.rootId === thread);
  const held = page.threads[at];

  return held === undefined ? page : { ...page, threads: page.threads.with(at, change(held)) };
}

function threadMarked(held: ThreadView, press: ThreadMarkPress, now: number): ThreadView {
  const readThrough = Math.max(held.readThrough ?? now, now);

  switch (press.readMark) {
    case READ_MARK.READ:
      return { ...held, readThrough, markedUnread: false, unread: false };
    case READ_MARK.SEEN:
      return { ...held, readThrough, unread: held.markedUnread };
    case READ_MARK.UNREAD:
      return press.unreadFrom === undefined
        ? held
        : {
            ...held,
            readThrough: unreadThroughOf(press.unreadFrom.sentAt),
            markedUnread: true,
            unread: true,
          };
  }
}

function threadReminded(held: ThreadView, { until, messageId }: ThreadReminderPress): ThreadView {
  return until === null
    ? { ...held, remindAt: null, remindThrough: null, remindMessageId: null }
    : {
        ...held,
        remindAt: until,
        remindThrough: held.lastActivityAt,
        remindMessageId: messageId ?? null,
      };
}

export function heldManagerThreads(
  dependencies: ManagerThreadsFollowDependencies,
): Effect.Effect<HeldManagerThreads, never, Scope.Scope> {
  return Effect.gen(function* () {
    const slice = yield* heldSlice<typeof LIVE_READ.MANAGER_THREADS, string>({
      empty: NO_KEYS_HELD,
      path: (userId) => [userId],
      gate: dependencies.gate,
      follow: (userId, answers) => followThreads(dependencies, userId, answers),
      tell: dependencies.tell,
      kept: dependencies.held === undefined ? undefined : keptThreads(dependencies.held),
    });

    const drawing = (change: (page: ManagerThreadsPageView) => ManagerThreadsPageView) =>
      Effect.sync(() => {
        const userId = dependencies.accountId();
        const held = userId === undefined ? undefined : slice.rowsOf(userId);
        const drawn = held === undefined ? undefined : change(held);

        if (userId !== undefined && drawn !== undefined && drawn !== held) slice.lay(userId, drawn);
      });

    const markingThread = (press: ThreadMarkPress) =>
      drawing((page) =>
        withThread(page, press.agentId, press.thread, (held) =>
          threadMarked(held, press, dependencies.now()),
        ),
      );

    const remindingThread = (press: ThreadReminderPress) =>
      drawing((page) =>
        withThread(page, press.agentId, press.thread, (held) => threadReminded(held, press)),
      );

    const redrawn = Effect.suspend(() => {
      const userId = dependencies.accountId();

      return userId === undefined ? Effect.void : slice.retry(userId);
    });

    return { ...slice, markingThread, remindingThread, redrawn };
  });
}
