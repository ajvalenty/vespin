import {
  type AgentPullRequestAnswerView,
  PULL_REQUEST_PART,
  type PullRequestPart,
} from "@repo/features/agent-view";
import {
  type AgentPullRequest,
  agentOverviewChecksAnswerSchema,
  agentOverviewConversationAnswerSchema,
  agentOverviewPullRequestAnswerSchema,
  type ListedAgent,
} from "@repo/features/agent-wire";
import { LIVE_READ, LIVE_SIGNED_OUT } from "@repo/features/live-wire";
import {
  type PullRequestMoved,
  pullRequestMovedOfLive,
  type RepositoryPullRequestMovedLiveAnswer,
} from "@repo/features/pull-request-moved-live";
import {
  REPOSITORY_PULL_REQUEST_CALL_FAILURE,
  type RepositoryOverviewChecksAnswerView,
  type RepositoryOverviewConversationAnswerView,
  type RepositoryOverviewPullRequestAnswerView,
  type RepositoryPullRequestAnswerView,
  type RepositoryPullRequestParams,
  type RepositoryPullRequestPartParams,
  type RepositoryPullRequestViewedAnswerView,
  type RepositoryReviewOptionsAnswerView,
} from "@repo/features/pull-request-view";
import type { ListedPullRequest } from "@repo/features/task-wire";
import {
  Data,
  Effect,
  Equal,
  FiberMap,
  MutableHashMap,
  Option,
  type Schema,
  type Scope,
  Stream,
} from "effect";
import { type AppHeldById, type AppRepositoryPullRequestParts, NO_KEYS_HELD } from "./app-state.js";
import { type HeldFetch, heldFetch } from "./held-fetch.js";
import {
  HELD_KEPT_CHARACTERS_EACH,
  type HeldKept,
  type HeldKeptStore,
  keptHeld,
} from "./held-kept.js";
import { type ListMove, movesBetween } from "./list-moves.js";
import { pushedFailure, pushLive } from "./live-push.js";
import type { WindowFocus } from "./window-focus.js";

export class RepositoryPullRequestKey extends Data.Class<{
  readonly workspaceId: string;
  readonly repository: string;
  readonly number: number;
}> {}

export interface ListDrawing {
  readonly taskAgents: readonly ListedAgent[];
  readonly agentPullRequests: readonly ListedPullRequest[];
}

export interface PullRequestListing {
  readonly whole: boolean;
  readonly agents: readonly ListMove<ListedAgent>[];
  readonly pullRequests: readonly ListMove<ListedPullRequest>[];
}

export function pullRequestListing(
  before: ListDrawing | undefined,
  after: ListDrawing,
): PullRequestListing {
  const agents = before && movesBetween(before.taskAgents, after.taskAgents);
  const pullRequests = before && movesBetween(before.agentPullRequests, after.agentPullRequests);

  if (agents === undefined || pullRequests === undefined) {
    return {
      whole: true,
      agents: [],
      pullRequests: after.agentPullRequests.map((now) => ({ was: undefined, now })),
    };
  }

  return { whole: false, agents: agents.moves, pullRequests: pullRequests.moves };
}

export interface AgentPullRequestsDependencies {
  readonly gate: () => boolean;
  readonly focus: WindowFocus;
  readonly ask: (agentId: string) => Effect.Effect<AgentPullRequestAnswerView>;
  readonly listings: Effect.Effect<Stream.Stream<PullRequestListing>, never, Scope.Scope>;
  readonly tell: (held: AppHeldById<AgentPullRequestAnswerView>) => void;
}

export interface PullRequestParts<Params> {
  readonly hold: (params: Params) => Effect.Effect<void, never, Scope.Scope>;
  readonly retry: (params: Params) => Effect.Effect<void>;
  readonly open: Effect.Effect<void>;
  readonly end: Effect.Effect<void>;
}

export interface RepositoryPullRequestPartsDependencies {
  readonly gate: () => boolean;
  readonly focus: WindowFocus;
  readonly ask: {
    readonly pullRequest: (
      key: RepositoryPullRequestKey,
    ) => Effect.Effect<RepositoryOverviewPullRequestAnswerView>;
    readonly checks: (
      key: RepositoryPullRequestKey,
    ) => Effect.Effect<RepositoryOverviewChecksAnswerView>;
    readonly conversation: (
      key: RepositoryPullRequestKey,
    ) => Effect.Effect<RepositoryOverviewConversationAnswerView>;
    readonly published: (
      key: RepositoryPullRequestKey,
    ) => Effect.Effect<RepositoryPullRequestAnswerView>;
    readonly reviewOptions: (
      key: RepositoryPullRequestKey,
    ) => Effect.Effect<RepositoryReviewOptionsAnswerView>;
    readonly viewed: (
      key: RepositoryPullRequestKey,
    ) => Effect.Effect<RepositoryPullRequestViewedAnswerView>;
  };
  readonly moved: {
    readonly seal: (
      key: RepositoryPullRequestKey,
      poll: boolean,
      userId: string,
      after?: string,
    ) => Effect.Effect<RepositoryPullRequestMovedLiveAnswer | { readonly failure: string }>;
    readonly accountId: () => string | undefined;
  };
  readonly refusals?: PullRequestRefusals | undefined;
  readonly tell: {
    readonly [Slice in keyof AppRepositoryPullRequestParts]: (
      held: AppRepositoryPullRequestParts[Slice],
    ) => void;
  };
}

type PartFetchOf<Key> = Omit<HeldFetch<Key, unknown>, "answered">;

function repositoryPathOf(key: RepositoryPullRequestKey): readonly [string, string, string] {
  return [key.workspaceId, key.repository, String(key.number)];
}

export function repositoryKeyOf(params: RepositoryPullRequestParams): RepositoryPullRequestKey {
  const { workspaceId, repository, number } = params;

  return new RepositoryPullRequestKey({ workspaceId, repository, number });
}

interface MoveAsks {
  readonly moved: boolean;
  readonly pushed: boolean;
}

function movedSince(
  was: PullRequestMoved | null | undefined,
  now: PullRequestMoved | null,
): MoveAsks {
  if (was === undefined || now === null) return { moved: false, pushed: false };
  const moved = was === null || now.movedAt !== was.movedAt;

  return { moved, pushed: moved && now.headSha !== null && now.headSha !== was?.headSha };
}

function keptOver<Answer extends object>(
  answer: Answer,
  held: Answer | undefined,
): Option.Option<Answer> {
  if (!("failure" in answer)) return Option.some(answer);

  return held !== undefined && !("failure" in held) ? Option.none() : Option.some(answer);
}

const DENIED: ReadonlySet<unknown> = new Set([
  REPOSITORY_PULL_REQUEST_CALL_FAILURE.NOT_FOUND,
  REPOSITORY_PULL_REQUEST_CALL_FAILURE.REPOSITORY_NOT_REACHABLE,
]);

const REFUSED = { failure: REPOSITORY_PULL_REQUEST_CALL_FAILURE.NOT_FOUND } as const;

export function isDenied<Answer extends object>(answer: Answer): boolean {
  return "failure" in answer && DENIED.has(answer.failure);
}

function deniedOrKeptOver<Answer extends object>(
  answer: Answer,
  held: Answer | undefined,
): Option.Option<Answer> {
  return isDenied(answer) ? Option.some(answer) : keptOver(answer, held);
}

const KEPT_PULL_REQUESTS = 20;

const KEPT_ENTRIES_CHARACTERS = HELD_KEPT_CHARACTERS_EACH - 16 * 1024;

type Answered<View> = Exclude<View, { readonly failure: unknown }>;

export const KEPT_PULL_REQUEST_READ = {
  PULL_REQUEST: "pullRequest",
  CHECKS: "pullRequestChecks",
  CONVERSATION: "pullRequestConversation",
  CHAPTERS: "pullRequestChapters",
} as const;

export function keptKeyOf(key: RepositoryPullRequestKey): string {
  return JSON.stringify([key.workspaceId, key.repository, key.number]);
}

export interface PullRequestRefusals {
  readonly store: HeldKeptStore | undefined;
  readonly refuse: (key: RepositoryPullRequestKey) => Effect.Effect<void>;
  readonly refused: (key: RepositoryPullRequestKey) => boolean;
  readonly asked: (key: RepositoryPullRequestKey) => void;
  readonly ended: () => void;
  readonly heard: (marked: (key: RepositoryPullRequestKey) => Effect.Effect<void>) => void;
}

export function pullRequestRefusals(store?: HeldKeptStore): PullRequestRefusals {
  const refused = new Set<string>();
  let marked: (key: RepositoryPullRequestKey) => Effect.Effect<void> = () => Effect.void;

  return {
    store:
      store === undefined
        ? undefined
        : {
            loaded: (name) => (refused.has(name.key) ? Effect.undefined : store.loaded(name)),
            kept: (name, json, bound) =>
              refused.has(name.key) ? Effect.void : store.kept(name, json, bound),
            forgotten: store.forgotten,
          },
    refuse: (key) =>
      Effect.suspend(() => {
        const keyOf = keptKeyOf(key);
        const first = !refused.has(keyOf);
        refused.add(keyOf);

        return Effect.andThen(
          store === undefined
            ? Effect.void
            : Effect.forEach(
                Object.values(KEPT_PULL_REQUEST_READ),
                (read) => store.forgotten({ read, key: keyOf }),
                { discard: true },
              ),
          first ? marked(key) : Effect.void,
        );
      }),
    refused: (key) => refused.has(keptKeyOf(key)),
    asked: (key) => void refused.delete(keptKeyOf(key)),
    ended: () => refused.clear(),
    heard: (told) => {
      marked = told;
    },
  };
}

function isAnswered<View extends object>(view: View): view is Answered<View> {
  return !("failure" in view);
}

function keptPart<View extends object>(
  store: HeldKeptStore,
  read: string,
  schema: Schema.Codec<Answered<View>, unknown>,
  keptOf: (answer: Answered<View>) => Answered<View> = (answer) => answer,
): HeldKept<RepositoryPullRequestKey, View> {
  const kept = keptHeld(store, {
    read,
    version: 1,
    entries: KEPT_PULL_REQUESTS,
    keyOf: keptKeyOf,
    schema,
    keptOf,
    rowsOf: (answer: Answered<View>) => answer,
  });

  return {
    loaded: kept.loaded,
    keep: (key, rows) => (isAnswered(rows) ? kept.keep(key, rows) : Effect.void),
    forget: kept.forget,
  };
}

function keptConversation<Answer extends typeof agentOverviewConversationAnswerSchema.Type>(
  answer: Answer,
): Answer {
  const { pullRequest } = answer;

  if (pullRequest === null) return answer;
  const { conversation } = pullRequest;
  let room = KEPT_ENTRIES_CHARACTERS;
  let from = conversation.length;

  while (from > 0) {
    const size = JSON.stringify(conversation[from - 1]).length;

    if (size > room) break;
    room -= size;
    from -= 1;
  }

  if (from === 0) return answer;

  return {
    ...answer,
    pullRequest: {
      ...pullRequest,
      conversation: conversation.slice(from),
      earlier: pullRequest.earlier + from,
    },
  };
}

function keptParts(store: HeldKeptStore) {
  return {
    pullRequest: keptPart<RepositoryOverviewPullRequestAnswerView>(
      store,
      KEPT_PULL_REQUEST_READ.PULL_REQUEST,
      agentOverviewPullRequestAnswerSchema,
    ),
    checks: keptPart<RepositoryOverviewChecksAnswerView>(
      store,
      KEPT_PULL_REQUEST_READ.CHECKS,
      agentOverviewChecksAnswerSchema,
    ),
    conversation: keptPart<RepositoryOverviewConversationAnswerView>(
      store,
      KEPT_PULL_REQUEST_READ.CONVERSATION,
      agentOverviewConversationAnswerSchema,
      keptConversation,
    ),
  };
}

function lineMoved(before: AgentPullRequest, after: AgentPullRequest | undefined): boolean {
  return (
    after === undefined ||
    after.state !== before.state ||
    after.checks !== before.checks ||
    after.queued !== before.queued ||
    after.headSha !== before.headSha
  );
}

type Moved = {
  readonly agents: ReadonlySet<string>;
  readonly opened: ReadonlySet<string>;
  readonly urls: ReadonlySet<string>;
};

function movedIn(listing: PullRequestListing): Moved {
  const agents = new Set<string>();

  for (const { was, now } of listing.agents) {
    if (was !== undefined && now?.status !== was.status) agents.add(was.id);
  }

  const opened = new Set<string>();
  const urls = new Set<string>();

  for (const { was, now } of listing.pullRequests) {
    if (now !== undefined && was?.pullRequest.url !== now.pullRequest.url) opened.add(now.agentId);

    if (was === undefined) continue;
    const line = was.pullRequest;
    const after = now?.pullRequest.url === line.url ? now.pullRequest : undefined;

    if (lineMoved(line, after)) urls.add(line.url);
  }

  return { agents, opened, urls };
}

function agentAddresses(): (
  listing: PullRequestListing,
) => (agentId: string) => string | undefined {
  const agentUrls = new Map<string, string>();

  return (listing) => {
    const wasUrls = new Map(
      listing.pullRequests.map(({ was, now }) => [
        (now ?? was)?.agentId ?? "",
        was?.pullRequest.url,
      ]),
    );

    if (listing.whole) agentUrls.clear();

    for (const { was, now } of listing.pullRequests) {
      if (now !== undefined) agentUrls.set(now.agentId, now.pullRequest.url);
      else if (was !== undefined) agentUrls.delete(was.agentId);
    }

    return (agentId) => (wasUrls.has(agentId) ? wasUrls.get(agentId) : agentUrls.get(agentId));
  };
}

export function agentPullRequests(
  dependencies: AgentPullRequestsDependencies,
): Effect.Effect<PullRequestParts<{ readonly agentId: string }>, never, Scope.Scope> {
  return Effect.gen(function* () {
    const { gate, focus, ask, tell } = dependencies;
    const urls = new Map<string, string>();

    const published = yield* heldFetch<typeof LIVE_READ.PULL_REQUEST_PUBLISHED, string>({
      empty: NO_KEYS_HELD,
      path: (agentId) => [agentId],
      gate,
      focus,
      fetch: (agentId, held) =>
        Effect.map(ask(agentId), (answer) => {
          if (!("failure" in answer) && answer.pullRequest !== null) {
            urls.set(agentId, answer.pullRequest.url);
          }

          return keptOver(answer, held);
        }),
      tell,
    });

    const addresses = agentAddresses();

    const heard = (listing: PullRequestListing) =>
      Effect.suspend(() => {
        const moved = movedIn(listing);
        const wasUrlOf = addresses(listing);

        if (listing.whole) return Effect.void;

        if (moved.agents.size === 0 && moved.opened.size === 0 && moved.urls.size === 0) {
          return Effect.void;
        }

        const named = (agentId: string) => {
          if (moved.agents.has(agentId) || moved.opened.has(agentId)) return true;
          const url = urls.get(agentId) ?? wasUrlOf(agentId);

          return url !== undefined && moved.urls.has(url);
        };

        return published.wake(named);
      });

    yield* Effect.forkScoped(Stream.runForEach(yield* dependencies.listings, heard));

    return {
      hold: ({ agentId }) => published.hold(agentId),
      retry: ({ agentId }) => published.retry(agentId),
      open: published.open,
      end: published.end,
    };
  });
}

export function repositoryPullRequestParts(
  dependencies: RepositoryPullRequestPartsDependencies,
): Effect.Effect<PullRequestParts<RepositoryPullRequestPartParams>, never, Scope.Scope> {
  return Effect.gen(function* () {
    const { gate, focus, ask, tell } = dependencies;
    const refusals = dependencies.refusals ?? pullRequestRefusals();
    const kept = refusals.store === undefined ? undefined : keptParts(refusals.store);

    refusals.heard((key) =>
      Effect.forEach(
        Object.values(fetches),
        (fetch) => fetch.wake((other) => Equal.equals(other, key)),
        { discard: true },
      ),
    );

    const askedOver =
      <View extends object>(
        ask: (key: RepositoryPullRequestKey) => Effect.Effect<View>,
        over: (answer: View, held: View | undefined) => Option.Option<View> = deniedOrKeptOver,
      ) =>
      (key: RepositoryPullRequestKey, held: View | undefined): Effect.Effect<Option.Option<View>> =>
        Effect.flatMap(ask(key), (answer) => {
          if (isDenied(answer)) return Effect.as(refusals.refuse(key), Option.some(answer));

          if (refusals.refused(key)) {
            // SAFETY: every part's answer view refuses a pull request out of the reader's reach as `not-found`, one of its own failures.
            return Effect.succeed(Option.some(REFUSED as View));
          }

          return Effect.succeed(over(answer, held));
        });

    const pullRequest = yield* heldFetch<
      typeof LIVE_READ.REPOSITORY_PULL_REQUEST,
      RepositoryPullRequestKey
    >({
      empty: NO_KEYS_HELD,
      path: repositoryPathOf,
      gate,
      focus,
      fetch: askedOver(ask.pullRequest),
      denied: isDenied,
      kept: kept?.pullRequest,
      tell: tell[LIVE_READ.REPOSITORY_PULL_REQUEST],
    });

    const checks = yield* heldFetch<
      typeof LIVE_READ.REPOSITORY_PULL_REQUEST_CHECKS,
      RepositoryPullRequestKey
    >({
      empty: NO_KEYS_HELD,
      path: repositoryPathOf,
      gate,
      focus,
      fetch: askedOver(ask.checks),
      denied: isDenied,
      kept: kept?.checks,
      tell: tell[LIVE_READ.REPOSITORY_PULL_REQUEST_CHECKS],
    });

    const conversation = yield* heldFetch<
      typeof LIVE_READ.REPOSITORY_PULL_REQUEST_CONVERSATION,
      RepositoryPullRequestKey
    >({
      empty: NO_KEYS_HELD,
      path: repositoryPathOf,
      gate,
      focus,
      fetch: askedOver(ask.conversation),
      denied: isDenied,
      kept: kept?.conversation,
      tell: tell[LIVE_READ.REPOSITORY_PULL_REQUEST_CONVERSATION],
    });

    const published = yield* heldFetch<
      typeof LIVE_READ.REPOSITORY_PULL_REQUEST_PUBLISHED,
      RepositoryPullRequestKey
    >({
      empty: NO_KEYS_HELD,
      path: repositoryPathOf,
      gate,
      focus,
      fetch: askedOver(ask.published),
      tell: tell[LIVE_READ.REPOSITORY_PULL_REQUEST_PUBLISHED],
    });

    const reviewOptions = yield* heldFetch<
      typeof LIVE_READ.REPOSITORY_REVIEW_OPTIONS,
      RepositoryPullRequestKey
    >({
      empty: NO_KEYS_HELD,
      path: repositoryPathOf,
      gate,
      focus,
      fetch: askedOver(ask.reviewOptions),
      tell: tell[LIVE_READ.REPOSITORY_REVIEW_OPTIONS],
    });

    const viewed = yield* heldFetch<
      typeof LIVE_READ.REPOSITORY_PULL_REQUEST_VIEWED,
      RepositoryPullRequestKey
    >({
      empty: NO_KEYS_HELD,
      path: repositoryPathOf,
      gate,
      focus,
      fetch: askedOver(ask.viewed, (answer) => Option.some(answer)),
      tell: tell[LIVE_READ.REPOSITORY_PULL_REQUEST_VIEWED],
    });

    const fetches: Readonly<Record<PullRequestPart, PartFetchOf<RepositoryPullRequestKey>>> = {
      [PULL_REQUEST_PART.PULL_REQUEST]: pullRequest,
      [PULL_REQUEST_PART.CHECKS]: checks,
      [PULL_REQUEST_PART.CONVERSATION]: conversation,
      [PULL_REQUEST_PART.PUBLISHED]: published,
      [PULL_REQUEST_PART.REVIEW_OPTIONS]: reviewOptions,
      [PULL_REQUEST_PART.VIEWED]: viewed,
    };

    const every = Object.values(fetches);

    const moving: readonly PartFetchOf<RepositoryPullRequestKey>[] = [
      pullRequest,
      checks,
      conversation,
      published,
    ];

    const follows = yield* FiberMap.make<RepositoryPullRequestKey>();

    const holders = MutableHashMap.empty<RepositoryPullRequestKey, number>();

    const holdersOf = (key: RepositoryPullRequestKey) =>
      Option.getOrElse(MutableHashMap.get(holders, key), () => 0);

    const followMoved = (key: RepositoryPullRequestKey): Effect.Effect<void> => {
      const userId = dependencies.moved.accountId();
      const stands = () => gate() && dependencies.moved.accountId() === userId;
      const named = (other: RepositoryPullRequestKey) => Equal.equals(other, key);
      let last: PullRequestMoved | null | undefined;

      return pushLive({
        seal: (poll, after) =>
          gate() && userId !== undefined
            ? dependencies.moved.seal(key, poll, userId, after).pipe(
                Effect.tap((sealed) =>
                  "failure" in sealed && isDenied(sealed) ? refusals.refuse(key) : Effect.void,
                ),
                Effect.map((sealed) =>
                  "failure" in sealed ? pushedFailure(sealed, stands()) : sealed,
                ),
              )
            : Effect.succeed({ ...LIVE_SIGNED_OUT, gone: true }),
        decode: (parts) => pullRequestMovedOfLive(parts.moved),
        publish: (now) =>
          Effect.suspend(() => {
            if (now === undefined) return Effect.void;
            const { moved, pushed } = movedSince(last, now);
            last = now;

            if (!moved) return Effect.void;

            return Effect.andThen(
              Effect.forEach(moving, (fetch) => fetch.wake(named), { discard: true }),
              pushed ? viewed.wake(named) : Effect.void,
            );
          }),
      });
    };

    const holdMoved = (key: RepositoryPullRequestKey) =>
      Effect.gen(function* () {
        MutableHashMap.set(holders, key, holdersOf(key) + 1);
        yield* FiberMap.run(follows, key, followMoved(key), { onlyIfMissing: true });
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => {
            const left = holdersOf(key) - 1;

            if (left > 0) {
              MutableHashMap.set(holders, key, left);

              return Effect.void;
            }

            MutableHashMap.remove(holders, key);

            return FiberMap.remove(follows, key);
          }),
        );
      });

    const reopen = Effect.suspend(() =>
      Effect.forEach(
        [...MutableHashMap.keys(holders)],
        (key) => FiberMap.run(follows, key, followMoved(key)),
        { discard: true },
      ),
    );

    return {
      hold: (params) =>
        Effect.andThen(
          holdMoved(repositoryKeyOf(params)),
          fetches[params.part].hold(repositoryKeyOf(params)),
        ),
      retry: (params) =>
        Effect.suspend(() => {
          const key = repositoryKeyOf(params);
          refusals.asked(key);

          return fetches[params.part].retry(key);
        }),
      open: Effect.andThen(
        Effect.forEach(every, (fetch) => fetch.open, { discard: true }),
        reopen,
      ),
      end: Effect.andThen(
        Effect.sync(() => refusals.ended()),
        Effect.andThen(
          FiberMap.clear(follows),
          Effect.forEach(every, (fetch) => fetch.end, { discard: true }),
        ),
      ),
    };
  });
}
