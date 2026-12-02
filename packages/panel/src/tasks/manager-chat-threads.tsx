import type { ChatThreadReplier } from "@repo/features/manager-chat-ask";
import { MANAGER_CHAT_AUTHOR } from "@repo/features/manager-chat-live";
import { CHAT_THREAD_WORDS, type ManagerChatLine } from "@repo/features/manager-chat-view";
import type { ManagerFace as ManagerFaceValue } from "@repo/features/manager-face";
import { ThreadReplies, ThreadRule } from "@repo/ui";
import type { ConversationPlace } from "@repo/ui/conversation";
import { MANAGER_FACE_SIZE, ManagerFace } from "@repo/ui/manager-face";
import { createContext, type ReactNode, use } from "react";
import { ACTOR_SIZE, ActorMark } from "../actor-ref.js";
import { usePerson } from "../member-directory.js";
import { useThreadMark, useThreadReplies } from "./manager-chat-ask.js";

export const THREAD_WORDS = CHAT_THREAD_WORDS;

function PersonFace({ userId, name }: { userId: string | null; name: string }): ReactNode {
  const actor = usePerson(userId === null ? undefined : { userId, name });

  return <ActorMark actor={actor} size={ACTOR_SIZE.ROW} />;
}

const NO_REPLIES: readonly ManagerChatLine[] = [];

function replierFaces(
  repliers: readonly ChatThreadReplier[],
  face: ManagerFaceValue | undefined,
): readonly ReactNode[] {
  return repliers.map((replier) =>
    replier.kind === MANAGER_CHAT_AUTHOR.AGENT ? (
      face === undefined ? null : (
        <ManagerFace face={face} size={MANAGER_FACE_SIZE.ROW} />
      )
    ) : (
      <PersonFace userId={replier.userId} name={replier.name} />
    ),
  );
}

export function ThreadSummary({
  agentId,
  root,
  replies,
  face,
  open,
  onOpen,
}: {
  root: string;
  agentId: string;
  replies: readonly ManagerChatLine[] | undefined;
  face: ManagerFaceValue | undefined;
  open: boolean;
  onOpen: () => void;
}): ReactNode {
  const answered = replies ?? NO_REPLIES;
  const messages = [root, ...answered.map(({ message }) => message.id)];
  const mark = useThreadMark(agentId, messages);
  const { count, lastAt, repliers } = useThreadReplies(root, answered);

  if (count === 0 && mark === undefined) return null;

  return (
    <ThreadReplies
      count={count}
      lastAt={lastAt}
      faces={replierFaces(repliers, face)}
      open={open}
      mark={mark}
      onOpen={onOpen}
    />
  );
}

export function ThreadAskRule({
  agentId,
  count,
  messages,
}: {
  agentId: string;
  count: number;
  messages: readonly string[];
}): ReactNode {
  return <ThreadRule count={count} mark={useThreadMark(agentId, messages)} />;
}

export interface ThreadDoors {
  readonly open: string | undefined;
  readonly onOpen: (root: string) => void;
}

const ThreadDoorsContext = createContext<ThreadDoors | undefined>(undefined);

export const ThreadDoorsProvider = ThreadDoorsContext.Provider;

export function useThreadDoors(): ThreadDoors | undefined {
  return use(ThreadDoorsContext);
}

const ChatPlaceContext = createContext<ConversationPlace | undefined>(undefined);

export const ChatPlaceProvider = ChatPlaceContext.Provider;

export function useChatPlace(): ConversationPlace | undefined {
  return use(ChatPlaceContext);
}
