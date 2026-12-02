import type { tasksSettledPageAnswerSchema, tasksSettledPageParamsSchema } from "./tasks-view.js";

export type SettledPageAnswer<Cursor> =
  | { readonly next?: Cursor | undefined }
  | { readonly failure: string };

export type SettledPageAsk<Cursor> = (
  scope: string,
  before: Cursor | undefined,
) => Promise<SettledPageAnswer<Cursor>>;

interface ScopePaging<Cursor> {
  readonly scope: string;
  next: Cursor | undefined;
  last: boolean;
  reading: boolean;
  endWhileReading: boolean;
}

export interface SettledPages {
  readonly onRunEnd: (atEnd: boolean) => void;
  readonly onDrawn: (drawsSettled: boolean) => void;
}

export interface SettledPaging extends SettledPages {
  readonly show: (scope: string | undefined) => void;
}

export function settledPaging<Cursor>(ask: SettledPageAsk<Cursor>): SettledPaging {
  let paging: ScopePaging<Cursor> | undefined;
  let drawsNone = false;
  let atEnd = false;

  const read = (held: ScopePaging<Cursor>): void => {
    if (held.reading || held.last) return;
    held.reading = true;
    held.endWhileReading = false;

    const before = held.next;

    void ask(held.scope, before)
      .then((answer) => ("failure" in answer ? false : answer))
      .catch(() => false as const)
      .then((answer) => {
        held.reading = false;

        if (answer === false) return;
        held.next = answer.next;
        held.last = answer.next === undefined;
        const wants = held.endWhileReading || drawsNone;

        if (wants && paging === held) read(held);
      });
  };

  const show = (scope: string | undefined): void => {
    if (scope === undefined) {
      paging = undefined;

      return;
    }

    if (paging?.scope === scope) return;

    const held: ScopePaging<Cursor> = {
      scope,
      next: undefined,
      last: false,
      reading: false,
      endWhileReading: false,
    };

    paging = held;
    read(held);
    held.endWhileReading = atEnd;
  };

  const onRunEnd = (end: boolean): void => {
    atEnd = end;
    const held = paging;

    if (held === undefined) return;

    if (held.reading) {
      held.endWhileReading = end;

      return;
    }

    if (end) read(held);
  };

  const onDrawn = (drawsSettled: boolean): void => {
    drawsNone = !drawsSettled;
    const held = paging;

    if (drawsSettled || held === undefined) return;
    read(held);
  };

  return { show, onRunEnd, onDrawn };
}

type TasksSettledPage = typeof tasksSettledPageParamsSchema.Type;

export function tasksSettledPageAsk(
  act: (page: TasksSettledPage) => Promise<typeof tasksSettledPageAnswerSchema.Type>,
): SettledPageAsk<TasksSettledPage["before"]> {
  return (workspaceId, before) =>
    act({ workspaceId, ...(before === undefined ? undefined : { before }) });
}
