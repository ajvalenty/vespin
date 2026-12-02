import { DIALOG_SIZE, Dialog, type DialogHandle } from "@repo/ui";
import { type RefObject, useId, useMemo, useRef, useState } from "react";
import { EDITOR_ROOT_SELECTOR } from "../description-editor/contract.js";
import { usePhoneRoom } from "../stage-room.js";
import { useDrawnThroughExit } from "../use-held-through-exit.js";
import { MENTION_MENU_SIDE } from "./mention-picker.js";
import { NewTaskComposer, PURPOSE_HEADING } from "./new-task-composer.js";
import { NEW_TASK_PURPOSE } from "./new-task-purpose.js";
import { type NewTaskPreset, useNewTaskShown } from "./use-new-task.js";
import type { TasksControl } from "./use-tasks-tab.js";

const CLOSE_LABEL = "Close";

const FIELD_SELECTOR = EDITOR_ROOT_SELECTOR;

const CARD_SELECTOR = '[aria-modal="true"]';

function NewTaskCard({
  open,
  preset,
  newTask,
  onExited,
}: {
  open: boolean;
  preset: NewTaskPreset | undefined;
  newTask: TasksControl["newTask"];
  onExited: () => void;
}): React.JSX.Element {
  const [starting, setStarting] = useState(false);
  const purpose = preset?.purpose ?? NEW_TASK_PURPOSE.TASK;
  const related = preset?.relation ?? preset?.refused?.card.relations[0];
  const workspaceId = related?.task.workspaceId ?? newTask.workspaceId;
  const dialog = useRef<DialogHandle>(null);
  const titleId = useId();
  const body = useRef<HTMLDivElement>(null);

  const field = useMemo(
    (): RefObject<HTMLElement | null> => ({
      get current() {
        const card = body.current?.closest<HTMLElement>(CARD_SELECTOR) ?? null;

        return body.current?.querySelector<HTMLElement>(FIELD_SELECTOR) ?? card;
      },
    }),
    [],
  );

  const phone = usePhoneRoom();

  const name = phone
    ? { size: DIALOG_SIZE.PAGE_SHEET, title: PURPOSE_HEADING[purpose], closeLabel: CLOSE_LABEL }
    : { size: DIALOG_SIZE.COMPOSER, labelledBy: titleId };

  const close = () => {
    if (!starting) newTask.onClose();
  };

  return (
    <Dialog
      open={open}
      {...name}
      ref={dialog}
      busy={starting}
      initialFocus={field}
      onDismiss={close}
      onExited={onExited}
    >
      <div className="new-task flex min-h-0 flex-col gap-block-gap" ref={body}>
        <NewTaskComposer
          newTask={newTask}
          preset={preset}
          workspaceId={workspaceId}
          onStarting={setStarting}
          onLeave={() => dialog.current?.dismiss()}
          focusedByOwner
          titleId={phone ? undefined : titleId}
          titledByOwner={phone}
          purpose={purpose}
          listSide={MENTION_MENU_SIDE.ABOVE}
        />
      </div>
    </Dialog>
  );
}

export function NewTaskDialog({
  newTask,
}: {
  newTask: TasksControl["newTask"];
}): React.JSX.Element | null {
  const { open, preset } = useNewTaskShown();
  const { drawn, onExited } = useDrawnThroughExit(open);
  const [openings, setOpenings] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  const [wasPreset, setWasPreset] = useState(preset);

  if (wasOpen !== open || wasPreset !== preset) {
    if (open && (!wasOpen || wasPreset !== preset)) {
      setOpenings((count) => count + 1);
    }

    setWasOpen(open);
    setWasPreset(preset);
  }

  if (!drawn) return null;

  return (
    <NewTaskCard key={openings} open={open} preset={preset} newTask={newTask} onExited={onExited} />
  );
}
