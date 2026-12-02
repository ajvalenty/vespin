import type { AgentSummary } from "@repo/features/agent-wire";
import type { ManagerChatLiveMessage } from "@repo/features/manager-chat-live";
import { READ_MARK, type ReadMark, unreadThroughOf } from "@repo/features/read-mark";
import { ACT_KIND } from "@repo/host/acts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createStore, useSelector } from "@tanstack/react-store";
import { useCallback, useEffect, useRef, useState } from "react";
import { actMutation, pressMutation } from "../act-mutations.js";
import { managerThreadsQuery } from "../live-reads.js";
import { useWindowLooked } from "../use-page-visible.js";

export interface ManagerChatMark {
  readonly newAfter: number | undefined;
  readonly newOverOwn: boolean;
  readonly markUnread: ((message: ManagerChatLiveMessage) => void) | undefined;
}

type ChatMarkRead = Pick<AgentSummary, "saidAt" | "readThrough" | "markedUnread">;

interface ChatStay {
  readonly agentId: string | undefined;
  readonly newAfter: number | undefined;
  readonly newOverOwn: boolean;
}

const markedUnreadStore = createStore<string | undefined>(undefined);

export function useChatMarkedUnread(agentId: string): boolean {
  return useSelector(markedUnreadStore, (marked) => marked === agentId);
}

function openedStay(agentId: string | undefined, mark: ChatMarkRead): ChatStay {
  const { saidAt, readThrough, markedUnread } = mark;
  const said = saidAt !== undefined && readThrough !== undefined && saidAt > readThrough;
  const unread = markedUnread === true || said;

  return { agentId, newAfter: unread ? readThrough : undefined, newOverOwn: markedUnread === true };
}

export function useManagerChatLooks(
  agentId: string | undefined,
  mark: ChatMarkRead,
): ManagerChatMark {
  const { saidAt } = mark;
  const { mutate: markAgentRead } = useMutation(actMutation(ACT_KIND.AGENTS_MARK_READ));
  const { mutate: markAgentUnread } = useMutation(pressMutation(ACT_KIND.AGENTS_MARK_READ));
  const [stay, setStay] = useState(() => openedStay(agentId, mark));

  if (stay.agentId !== agentId) setStay(openedStay(agentId, mark));

  const markedUnread = useRef(false);

  const look = useCallback(
    (agentId: string, readMark: ReadMark) => {
      if (!markedUnread.current) markAgentRead({ agentId, readMark });
    },
    [markAgentRead],
  );

  useEffect(() => {
    if (agentId === undefined) return;
    markedUnread.current = false;
    look(agentId, READ_MARK.READ);

    return () => {
      look(agentId, READ_MARK.SEEN);
      markedUnreadStore.setState((marked) => (marked === agentId ? undefined : marked));
    };
  }, [agentId, look]);

  const seen = useRef<{ agentId: string; saidAt: number | undefined } | undefined>(undefined);

  useEffect(() => {
    const was = seen.current;
    seen.current = agentId === undefined ? undefined : { agentId, saidAt };

    if (agentId === undefined || was?.agentId !== agentId || was.saidAt === saidAt) return;
    look(agentId, READ_MARK.SEEN);
  }, [agentId, saidAt, look]);

  const markUnread = useCallback(
    (message: ManagerChatLiveMessage) => {
      if (agentId === undefined) return;
      const before = stay;
      const held = markedUnread.current;
      markedUnread.current = true;
      markedUnreadStore.setState(() => agentId);
      setStay({ agentId, newAfter: unreadThroughOf(message.createdAt), newOverOwn: true });

      const refused = () => {
        markedUnread.current = held;
        setStay((standing) => (standing.agentId === agentId ? before : standing));

        if (held) return;
        markedUnreadStore.setState((marked) => (marked === agentId ? undefined : marked));
        markAgentRead({ agentId, readMark: READ_MARK.SEEN });
      };

      markAgentUnread(
        {
          agentId,
          readMark: READ_MARK.UNREAD,
          unreadFrom: { messageId: message.id, sentAt: message.createdAt },
        },
        {
          onError: refused,
          onSuccess: (answer) => {
            if ("failure" in answer) refused();
          },
        },
      );
    },
    [agentId, stay, markAgentRead, markAgentUnread],
  );

  const current = stay.agentId === agentId;

  return {
    newAfter: current ? stay.newAfter : undefined,
    newOverOwn: current && stay.newOverOwn,
    markUnread: agentId === undefined ? undefined : markUnread,
  };
}

interface ThreadStay {
  readonly agentId: string;
  readonly root: string;
  read: boolean;
  readonly markedAsBegun: number | undefined;
  newestAt: number | undefined;
}

export interface ThreadLooking {
  readonly agentId: string;
  readonly root: string;
  readonly readerId: string | undefined;
  readonly shown: boolean;
  readonly newestAt: number | undefined;
}

export function useManagerThreadLooks({
  agentId,
  root,
  readerId,
  shown,
  newestAt,
}: ThreadLooking): void {
  const { mutateAsync: markThread } = useMutation(actMutation(ACT_KIND.AGENTS_MARK_READ));
  const looked = useWindowLooked();

  const { data: handMark } = useQuery({
    ...managerThreadsQuery(readerId),
    select: (page) => {
      const thread = page.threads.find((each) => each.agentId === agentId && each.rootId === root);

      return thread?.markedUnread === true
        ? (thread.readThrough ?? Number.NEGATIVE_INFINITY)
        : undefined;
    },
  });

  const handMarked = useRef(handMark);
  handMarked.current = handMark;

  const stay = useRef<ThreadStay>(undefined);

  useEffect(() => {
    if (!shown) {
      stay.current = undefined;

      return;
    }

    if (!looked) return;
    const held = stay.current;

    const current =
      held !== undefined && held.agentId === agentId && held.root === root
        ? held
        : { agentId, root, read: false, markedAsBegun: handMarked.current, newestAt: undefined };

    stay.current = current;

    const opening = !current.read;

    if (
      opening &&
      handMarked.current !== undefined &&
      handMarked.current !== current.markedAsBegun
    ) {
      return;
    }

    if (
      !opening &&
      (newestAt === undefined || newestAt === current.newestAt || handMarked.current !== undefined)
    ) {
      return;
    }

    const seen = current.newestAt;
    current.read = true;
    current.newestAt = newestAt;

    const missed = () => {
      if (stay.current !== current) return;

      if (opening) current.read = false;
      else if (current.newestAt === newestAt) current.newestAt = seen;
    };

    void markThread({
      agentId,
      readMark: opening ? READ_MARK.READ : READ_MARK.SEEN,
      thread: root,
    }).then((answer) => ("failure" in answer ? missed() : undefined), missed);
  }, [agentId, root, shown, looked, newestAt, markThread]);
}
