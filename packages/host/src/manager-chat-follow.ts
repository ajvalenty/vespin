import {
  AGENT_CALL_FAILURE,
  type AgentChatSendAnswerView,
  type AgentChatSendParams,
  type AgentTranscriptOlderAnswer,
  agentChatSendAnswerViewSchema,
  type ManagerChatEditAnswerView,
  type ManagerChatEditParams,
  type ManagerChatReactAnswerView,
  type ManagerChatReactParams,
  type ManagerChatRefusal,
  type ManagerChatSending,
  type ManagerChatUnsendParams,
} from "@repo/features/agent-view";
import type { FailureFacts } from "@repo/features/failure-facts";
import { type LIVE_READ, LIVE_SIGNED_OUT } from "@repo/features/live-wire";
import {
  MANAGER_CHAT_PAGE,
  MANAGER_CHAT_READ,
  type ManagerChatPageView,
  managerChatPageOf,
  managerChatPageViewSchema,
  withEditPress,
  withReactionPress,
} from "@repo/features/manager-chat-live";
import { Clock, Effect, Option, PubSub, Schema, type Scope, Stream } from "effect";
import { type AppManagerChat, type AppManagerChats, NO_KEYS_HELD } from "./app-state.js";
import { type HeldKept, type HeldKeptStore, keptHeld } from "./held-kept.js";
import { type HeldAnswers, type HeldRows, type HeldSlice, heldSlice } from "./live-collection.js";
import type { LiveFailure, SealedRead } from "./live-follow.js";
import { pushedFailure, pushLive } from "./live-push.js";

interface ChatUnanswered {
  readonly failure: string;
  readonly cause?: FailureFacts;
}

type ChatPart = keyof typeof MANAGER_CHAT_READ.parts;

type ChatSealed = SealedRead<ChatPart>;

type ChatRows = Readonly<Record<ChatPart, readonly unknown[]>>;

export interface ManagerChatPageAsked {
  readonly agentId: string;
  readonly userId: string;
  readonly before?: number;
}

export interface ManagerChatFollowDependencies {
  readonly seal: (
    page: ManagerChatPageAsked,
    poll: boolean,
    after?: string,
  ) => Effect.Effect<ChatSealed | ChatUnanswered>;
  readonly accountId: () => string | undefined;
  readonly gate: () => boolean;
  readonly now: () => number;
  readonly tell: (held: AppManagerChats) => void;
  readonly held?: HeldKeptStore | undefined;
}

type ChatSend = (params: AgentChatSendParams) => Effect.Effect<AgentChatSendAnswerView>;

type ChatReact = (params: ManagerChatReactParams) => Effect.Effect<ManagerChatReactAnswerView>;

type ChatEdit = (params: ManagerChatEditParams) => Effect.Effect<ManagerChatEditAnswerView>;

export type HeldManagerChats = HeldSlice<string> &
  HeldRows<string, AppManagerChat> & {
    readonly older: (agentId: string, before: number) => Effect.Effect<AgentTranscriptOlderAnswer>;
    readonly sending: (send: ChatSend) => ChatSend;
    readonly unsend: (params: ManagerChatUnsendParams) => Effect.Effect<void>;
    readonly reacting: (react: ChatReact) => ChatReact;
    readonly editing: (edit: ChatEdit) => ChatEdit;
    readonly keptSends: () => readonly unknown[];
    readonly sendsMoved: Stream.Stream<void>;
    readonly sendsRestored: (account: string, kept: readonly unknown[]) => Effect.Effect<void>;
  };

const decodePage = Schema.decodeUnknownOption(MANAGER_CHAT_READ.rows);

const keptSendSchema = Schema.Struct({
  managerChat: Schema.Struct({
    agentId: Schema.String,
    clientKey: Schema.String,
    text: Schema.String,
    sentAt: Schema.Number,
    threadRoot: Schema.optionalKey(Schema.String),
    refused: agentChatSendAnswerViewSchema,
  }),
});

type KeptSend = typeof keptSendSchema.Type;

const decodeKeptSend = Schema.decodeUnknownOption(keptSendSchema);
const encodeKeptSend = Schema.encodeSync(keptSendSchema);

const UNSENT: ManagerChatRefusal = { failure: AGENT_CALL_FAILURE.UNANSWERED };

function keptSendOf(agentId: string, message: ManagerChatSending): KeptSend | undefined {
  const { clientKey, text, sentAt, threadRoot, attachments, refused = UNSENT } = message;

  if (attachments !== undefined && attachments.length > 0) return undefined;
  const { cause: _cause, ...why } = refused;

  return {
    managerChat: {
      agentId,
      clientKey,
      text,
      sentAt,
      ...(threadRoot === undefined ? undefined : { threadRoot }),
      refused: why,
    },
  };
}

function sendOfKept(kept: KeptSend, sentBy: string): [string, ManagerChatSending] | undefined {
  const { agentId, refused, ...message } = kept.managerChat;

  return "failure" in refused ? [agentId, { ...message, sentBy, refused }] : undefined;
}

function sealedOrGone(
  sealed: ChatSealed | ChatUnanswered,
  stands: boolean,
): ChatSealed | LiveFailure {
  return "failure" in sealed ? pushedFailure(sealed, stands) : sealed;
}

const KEPT_CHATS = 40;

function keptPage({ messages, before }: AppManagerChat): ManagerChatPageView {
  const page = messages.slice(0, MANAGER_CHAT_PAGE);
  const oldest = page.at(-1);

  if (page.length < messages.length && oldest !== undefined) {
    return { messages: page, before: oldest.seq };
  }

  return before === undefined ? { messages } : { messages, before };
}

function keptChats(
  store: HeldKeptStore,
  drawn: (agentId: string, chat: ManagerChatPageView) => AppManagerChat,
): HeldKept<string, AppManagerChat> {
  const kept = keptHeld(store, {
    read: "managerChat",
    version: 1,
    entries: KEPT_CHATS,
    keyOf: (agentId: string) => agentId,
    schema: managerChatPageViewSchema,
    keptOf: keptPage,
    rowsOf: (page): ManagerChatPageView => page,
  });

  return {
    loaded: (agentId) =>
      Effect.map(kept.loaded(agentId), (page) =>
        page === undefined ? undefined : drawn(agentId, page),
      ),
    keep: kept.keep,
    forget: kept.forget,
  };
}

function pageOfRows(rows: ChatRows): Option.Option<ManagerChatPageView> {
  return Option.map(decodePage(rows), managerChatPageOf);
}

function newestSeq(chat: AppManagerChat): number | undefined {
  return chat.messages[0]?.seq;
}

function withNewestPage(
  held: AppManagerChat | undefined,
  page: ManagerChatPageView,
): AppManagerChat {
  const oldest = page.messages.at(-1)?.seq;
  const newest = held === undefined ? undefined : newestSeq(held);

  if (held === undefined || page.before === undefined || oldest === undefined) return page;

  if (newest === undefined || oldest > newest) return page;
  const older = held.messages.filter((message) => message.seq < oldest);

  if (older.length === 0) return page;
  const messages = [...page.messages, ...older];

  return held.before === undefined ? { messages } : { messages, before: held.before };
}

function withOlderPage(
  held: AppManagerChat | undefined,
  before: number,
  page: ManagerChatPageView,
): AppManagerChat | undefined {
  if (held === undefined || held.before !== before) return undefined;
  const messages = [...held.messages, ...page.messages];

  return page.before === undefined ? { messages } : { messages, before: page.before };
}

function followChat(
  dependencies: ManagerChatFollowDependencies,
  agentId: string,
  answers: HeldAnswers<AppManagerChat>,
  drawn: (agentId: string, chat: ManagerChatPageView) => AppManagerChat,
): Effect.Effect<void> {
  const userId = dependencies.accountId();
  const stands = () => dependencies.gate() && dependencies.accountId() === userId;

  let refused = false;

  return pushLive({
    seal: (poll, after) =>
      dependencies.gate() && userId !== undefined
        ? Effect.map(dependencies.seal({ agentId, userId }, poll, after), (sealed) => {
            refused = "failure" in sealed && sealed.failure === AGENT_CALL_FAILURE.NOT_FOUND;

            return sealedOrGone(sealed, stands());
          })
        : Effect.succeed({ ...LIVE_SIGNED_OUT, gone: true }),
    decode: pageOfRows,
    publish: (page, cause) =>
      Effect.sync(() => {
        if (page === undefined) {
          return refused ? answers.refused(cause) : answers.unanswered(cause);
        }

        const held = answers.kept() ? undefined : answers.rows();
        answers.answered(drawn(agentId, withNewestPage(held, page)));
      }),
  });
}

function withSending(
  sending: readonly ManagerChatSending[],
  message: ManagerChatSending,
): readonly ManagerChatSending[] {
  const at = sending.findIndex((each) => each.clientKey === message.clientKey);

  return at === -1 ? [...sending, message] : sending.with(at, message);
}

export function heldManagerChats(
  dependencies: ManagerChatFollowDependencies,
): Effect.Effect<HeldManagerChats, never, Scope.Scope> {
  return Effect.gen(function* () {
    const sendings = new Map<string, readonly ManagerChatSending[]>();
    const moves = yield* PubSub.unbounded<void>();

    const sendingsAre = (agentId: string, sending: readonly ManagerChatSending[]) => {
      if (sending === sendings.get(agentId) || (sending.length === 0 && !sendings.has(agentId))) {
        return;
      }

      if (sending.length === 0) sendings.delete(agentId);
      else sendings.set(agentId, sending);
      PubSub.publishUnsafe(moves, undefined);
    };

    const drawn = (agentId: string, chat: ManagerChatPageView): AppManagerChat => {
      const landed = new Set(chat.messages.map((message) => message.clientKey));

      const was = sendings.get(agentId) ?? [];
      const sending = was.filter((message) => !landed.has(message.clientKey));

      sendingsAre(agentId, sending.length === was.length ? was : sending);
      const { messages, before } = chat;
      const page = before === undefined ? { messages } : { messages, before };

      return sending.length === 0 ? page : { ...page, sending };
    };

    const slice = yield* heldSlice<typeof LIVE_READ.MANAGER_CHAT, string>({
      empty: NO_KEYS_HELD,
      path: (agentId) => [agentId],
      gate: dependencies.gate,
      follow: (agentId, answers) => followChat(dependencies, agentId, answers, drawn),
      tell: dependencies.tell,
      pause: true,
      kept: dependencies.held === undefined ? undefined : keptChats(dependencies.held, drawn),
    });

    const redraw = (agentId: string) => {
      const chat = slice.rowsOf(agentId);

      if (chat !== undefined) slice.lay(agentId, drawn(agentId, chat));
    };

    const draw = (agentId: string, message: ManagerChatSending) => {
      sendingsAre(agentId, withSending(sendings.get(agentId) ?? [], message));
      redraw(agentId);
    };

    const older = (agentId: string, before: number) =>
      Effect.gen(function* () {
        const userId = dependencies.accountId();

        if (!dependencies.gate() || userId === undefined) {
          return { failure: AGENT_CALL_FAILURE.UNANSWERED };
        }

        const sealed = yield* dependencies.seal({ agentId, userId, before }, true);

        if ("failure" in sealed) {
          return {
            failure:
              sealed.failure === AGENT_CALL_FAILURE.NOT_FOUND
                ? AGENT_CALL_FAILURE.NOT_FOUND
                : AGENT_CALL_FAILURE.UNANSWERED,
          };
        }

        const rows = sealed.queries.messages.rows;
        const page = rows === undefined ? Option.none() : pageOfRows({ messages: rows });

        if (Option.isNone(page)) return { failure: AGENT_CALL_FAILURE.UNANSWERED };
        const laid = withOlderPage(slice.rowsOf(agentId), before, page.value);

        if (laid !== undefined) slice.lay(agentId, drawn(agentId, laid));

        return { landed: laid !== undefined };
      });

    const sending =
      (send: ChatSend): ChatSend =>
      (params) =>
        Effect.gen(function* () {
          const { agentId, clientKey, text, attachments, threadRoot } = params;
          const sentBy = dependencies.accountId();

          const message: ManagerChatSending = {
            clientKey,
            text,
            ...(attachments === undefined ? undefined : { attachments }),
            ...(threadRoot === undefined ? undefined : { threadRoot }),
            sentAt: dependencies.now(),
            ...(sentBy === undefined ? undefined : { sentBy }),
          };

          draw(agentId, message);

          const answer = yield* Effect.onInterrupt(send(params), () =>
            Effect.sync(() =>
              draw(agentId, { ...message, refused: { failure: AGENT_CALL_FAILURE.UNANSWERED } }),
            ),
          );

          if ("failure" in answer) draw(agentId, { ...message, refused: answer });

          return answer;
        });

    const unsend = ({ agentId, clientKey }: ManagerChatUnsendParams) =>
      Effect.sync(() => {
        const kept = (sendings.get(agentId) ?? []).filter(
          (message) => message.clientKey !== clientKey || message.refused === undefined,
        );

        sendingsAre(agentId, kept);
        redraw(agentId);
      });

    const reacting =
      (react: ChatReact): ChatReact =>
      (params) =>
        Effect.gen(function* () {
          const answer = yield* react(params);
          const { agentId, ...press } = params;
          const chat = slice.rowsOf(agentId);

          if ("failure" in answer || chat === undefined) return answer;
          slice.lay(agentId, { ...chat, messages: withReactionPress(chat.messages, press) });

          return answer;
        });

    const editing =
      (edit: ChatEdit): ChatEdit =>
      (params) =>
        Effect.gen(function* () {
          const answer = yield* edit(params);
          const { agentId, messageId, text } = params;
          const chat = slice.rowsOf(agentId);

          if ("failure" in answer || !answer.changed || chat === undefined) return answer;
          const editedAt = yield* Clock.currentTimeMillis;
          const messages = withEditPress(chat.messages, { messageId, text, editedAt });
          slice.lay(agentId, { ...chat, messages });

          return answer;
        });

    const keptSends = () => {
      const reader = dependencies.accountId();

      return [...sendings].flatMap(([agentId, messages]) =>
        messages.flatMap((message) => {
          const kept = message.sentBy === reader ? keptSendOf(agentId, message) : undefined;

          return kept === undefined ? [] : [encodeKeptSend(kept)];
        }),
      );
    };

    const sendsRestored = (account: string, kept: readonly unknown[]) =>
      Effect.sync(() => {
        for (const entry of kept) {
          const decoded = decodeKeptSend(entry);
          const read = Option.isNone(decoded) ? undefined : sendOfKept(decoded.value, account);

          if (read === undefined) continue;
          const [agentId, message] = read;
          const was = sendings.get(agentId) ?? [];

          if (was.some((each) => each.clientKey === message.clientKey)) continue;
          draw(agentId, message);
        }
      });

    const end = Effect.andThen(
      Effect.sync(() => {
        sendings.clear();
        PubSub.publishUnsafe(moves, undefined);
      }),
      slice.end,
    );

    return {
      ...slice,
      end,
      older,
      sending,
      unsend,
      reacting,
      editing,
      keptSends,
      sendsMoved: Stream.fromPubSub(moves),
      sendsRestored,
    };
  });
}
