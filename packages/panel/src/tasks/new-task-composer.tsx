import type { AgentPermissionMode } from "@repo/features/agent-approval-wire";
import { AGENT_BOUNDS, AGENT_STATUS, hasWordsOrFiles } from "@repo/features/agent-wire";
import {
  automationAgentBrief,
  CREATE_WITH_AGENT_WORDS,
} from "@repo/features/automation-agent-brief";
import { FAILURE_REASON, type Failure, rejectedFailure } from "@repo/features/failure-remedy";
import { wordsWithoutMarkers } from "@repo/features/file-marker";
import { encodeMention, MENTION_KIND } from "@repo/features/mention-link";
import { providerOf } from "@repo/features/model-label";
import { type MacOffer, MODEL_PROVIDER, type ModelChoice } from "@repo/features/models-wire";
import { PRODUCT_NAME } from "@repo/features/product-name";
import type { TaskSection } from "@repo/features/task-section-wire";
import { REMOVE_FROM_SECTION } from "@repo/features/task-sections-model";
import { TASK_CREATE_RELATION_KIND, type TaskCreateRelationKind } from "@repo/features/task-wire";
import { TERM } from "@repo/features/words";
import { EXPERIMENT } from "@repo/settings";
import { SETTINGS_VIEW } from "@repo/settings/settings-views";
import { SHORTCUT_KEY, type ShortcutChord, shortcutMatches } from "@repo/settings/shortcuts";
import {
  CHIP_LOOK,
  CHIP_WIDTH,
  Chip,
  ChipName,
  POPOVER_ALIGN,
  TEXT_ELEMENT,
  TEXT_VARIANT,
  Text,
  VisuallyHidden,
} from "@repo/ui";
import { GLYPH } from "@repo/ui/icons";
import { ReplayMask } from "@repo/ui/session-replay-marks";
import { useAsyncAction } from "@repo/ui/use-async-action";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAgentDefault } from "../account-choices.js";
import { appPlatform } from "../app-platform.js";
import {
  DRAFT_PLACE,
  type Draft,
  type DraftPlace,
  EMPTY_DRAFT,
  useDraft,
  useDraftBeside,
  useDraftWords,
  useDraftWriter,
} from "../composer-drafts.js";
import { sectionGlyph } from "../desktop/section-icon-picker.js";
import { MemberDirectory } from "../member-directory.js";
import { useOpenSettings } from "../open-settings.js";
import { useRelatableTasks } from "../task-list-collections.js";
import { appStateQuery, selectNewAgentServersOff } from "../use-app-state.js";
import type { CallWhenStarted } from "../voice-call.js";
import { useWorkspaceExperiment } from "../workspace-experiments.js";
import { useNewAgentPermissionMode } from "./agent-approvals.js";
import { AgentComposer, COMPOSER_DOCK_CLASS, type ComposerWords } from "./agent-composer.js";
import { modelsRunOn, unrunnableChoice } from "./agent-model.js";
import { repositorySkillsQueryOptions } from "./agent-reads.js";
import type { AgentServersControl } from "./agent-servers.js";
import { useWordsOf } from "./box-words.js";
import { ConnectAgentBanner } from "./connect-agent-banner.js";
import type { MentionMenuSide } from "./mention-picker.js";
import { useMentionedReader } from "./mentioned-place.js";
import { NEW_TASK_PURPOSE, type NewTaskPurpose } from "./new-task-purpose.js";
import {
  type NewTaskRelation,
  NewTaskRelationRows,
  type NewTaskRelations,
  relationMenuPanel,
  relationsAsked,
  treeKind,
  treeRelationOf,
} from "./new-task-relation.js";
import { heldUpdateOver, putBackRefused } from "./refused-send.js";
import { CHIP_PLACE, RepositoryChip } from "./repository-chip.js";
import { useRepositoryDefault } from "./repository-default.js";
import { keptSkills } from "./repository-skills.js";
import { NewTaskRunsOnChip, newTaskRunsOn, useDevicesRead, useNewTaskRunsOn } from "./runs-on.js";
import { SkillFiles } from "./skill-chip.js";
import type { SkillWithFile } from "./skill-ref.js";
import { TaskMentions, useTasklessMentions } from "./task-mentions.js";
import type { AgentComposerControl } from "./use-agent-composer.js";
import {
  type AgentAsk,
  type NewTaskPreset,
  type NewTaskPress,
  type NewTaskRefusal,
  type NewTaskStart,
  useNewTaskShown,
} from "./use-new-task.js";
import { useTaskSections } from "./use-pin-writes.js";
import type { TasksControl } from "./use-tasks-tab.js";

const BARE_CHORD: ShortcutChord = { key: SHORTCUT_KEY.ENTER };

export const PURPOSE_HEADING = {
  [NEW_TASK_PURPOSE.TASK]: "New task",
  [NEW_TASK_PURPOSE.AUTOMATION]: CREATE_WITH_AGENT_WORDS.TITLE,
} as const satisfies Record<NewTaskPurpose, string>;

const PURPOSE_WORDS = {
  [NEW_TASK_PURPOSE.TASK]: {
    placeholder: "Describe the task",
    label: "Task prompt",
    send: "Start agent",
  },
  [NEW_TASK_PURPOSE.AUTOMATION]: {
    placeholder: CREATE_WITH_AGENT_WORDS.PLACEHOLDER,
    label: CREATE_WITH_AGENT_WORDS.LABEL,
    send: "Start agent",
  },
} as const satisfies Record<NewTaskPurpose, ComposerWords>;

const BARE_WORDS: ComposerWords = {
  ...PURPOSE_WORDS[NEW_TASK_PURPOSE.TASK],
  send: `Start a ${TERM.TASK.one} with no ${TERM.AGENT.one}`,
  chord: BARE_CHORD,
};

const TOO_LONG = CREATE_WITH_AGENT_WORDS.TOO_LONG;

const REPOSITORY_HELD = "A sub-task and its parent share one repository";

const DEVICES_UNREAD: Failure = {
  reason: FAILURE_REASON.OTHER,
  text: "Couldn't load the models and devices this task can run on.",
};

const LAST_PICK_UNREAD: Failure = {
  reason: FAILURE_REASON.OTHER,
  text: `Couldn't read where you last ran an agent, so ${PRODUCT_NAME} can't tell where this task should run.`,
};

const NONE_OFF: readonly string[] = [];

const NO_DEVICES: readonly MacOffer[] = [];

const PUT_BACK = new WeakSet<NewTaskRefusal>();

function sameAsk(a: AgentAsk, b: AgentAsk): boolean {
  return (
    a.repository === b.repository &&
    a.workspaceId === b.workspaceId &&
    a.deviceId === b.deviceId &&
    a.relations.length === b.relations.length &&
    a.relations.every(
      (relation, index) =>
        relation.kind === b.relations[index]?.kind &&
        relation.taskId === b.relations[index]?.taskId,
    ) &&
    a.agent.prompt === b.agent.prompt &&
    a.agent.attachments.length === b.agent.attachments.length &&
    a.agent.attachments.every((file, index) => file === b.agent.attachments[index]) &&
    a.agent.choice?.model === b.agent.choice?.model &&
    a.agent.choice?.effort === b.agent.choice?.effort &&
    a.agent.choice?.contextWindow === b.agent.choice?.contextWindow &&
    sameServers(a.agent.disabledServers, b.agent.disabledServers) &&
    a.agent.permissionMode === b.agent.permissionMode
  );
}

function sameServers(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;

  return a.length === b.length && a.every((server) => b.includes(server));
}

function newTaskPlace(workspaceId: string | undefined, purpose: NewTaskPurpose): DraftPlace {
  const kind =
    purpose === NEW_TASK_PURPOSE.AUTOMATION ? DRAFT_PLACE.NEW_AUTOMATION : DRAFT_PLACE.NEW_TASK;

  return { kind, workspaceId: workspaceId ?? null };
}

function withRepository(draft: Draft, repository: string | null | undefined): Draft {
  const next = repository ?? undefined;

  return draft.repository === next ? draft : { ...draft, repository: next };
}

function SectionChip({
  section,
  onRemove,
}: {
  section: TaskSection;
  onRemove: () => void;
}): React.JSX.Element {
  return (
    <Chip look={CHIP_LOOK.FIELD} onRemove={onRemove} removeLabel={REMOVE_FROM_SECTION}>
      {sectionGlyph(section.icon) ?? <GLYPH.SECTION />}
      <ChipName>
        <ReplayMask>{section.title}</ReplayMask>
      </ChipName>
    </Chip>
  );
}

function useDefaultChoice(
  kept: ModelChoice | undefined,
  geminiOn: boolean,
): readonly [ModelChoice | undefined, ModelChoice | undefined, (next: ModelChoice) => void] {
  const [held, setPicked] = useState<ModelChoice | undefined>(kept);
  const { choice } = useAgentDefault();

  const picked =
    held !== undefined && !geminiOn && providerOf(held.model) === MODEL_PROVIDER.GOOGLE
      ? undefined
      : held;

  return [picked ?? choice, picked, setPicked];
}

export function NewTaskComposer({
  newTask,
  preset,
  workspaceId,
  onStarting,
  onLeave,
  focusedByOwner = false,
  takesFocus = true,
  titleId,
  titledByOwner = false,
  listSide,
  purpose = NEW_TASK_PURPOSE.TASK,
}: {
  newTask: TasksControl["newTask"];
  preset?: NewTaskPreset | undefined;
  workspaceId: string | undefined;
  onStarting?: ((starting: boolean) => void) | undefined;
  onLeave: () => void;
  focusedByOwner?: boolean;
  takesFocus?: boolean;
  titleId?: string | undefined;
  titledByOwner?: boolean | undefined;
  listSide: MentionMenuSide;
  purpose?: NewTaskPurpose | undefined;
}): React.JSX.Element {
  const forAutomation = purpose === NEW_TASK_PURPOSE.AUTOMATION;
  const draft = useDraftBeside(newTaskPlace(workspaceId, purpose));
  const typed = useDraftWords(newTaskPlace(workspaceId, purpose));
  const { attachments } = draft.draft;
  const loose = useDraft(newTaskPlace(undefined, purpose)).draft;
  const writer = useDraftWriter();
  useEffect(() => {
    if (workspaceId === undefined || !hasWordsOrFiles(loose.text, loose.attachments)) return;
    writer.update(newTaskPlace(workspaceId, purpose), () => loose);
    writer.update(newTaskPlace(undefined, purpose), () => EMPTY_DRAFT);
  }, [workspaceId, loose, writer, purpose]);
  const refused = preset?.refused;
  const presetRelation = preset?.relation;

  const repositories = newTask.repositoriesIn(workspaceId);
  const workspace = newTask.workspaces.find((each) => each.id === workspaceId);

  const repositoryDefault = useRepositoryDefault(
    repositories,
    workspace,
    refused !== undefined
      ? refused.card.repository
      : presetRelation !== undefined && treeKind(presetRelation.kind)
        ? presetRelation.task.repository
        : preset?.repository,
    repositories.scope === workspaceId ? draft.draft.repository : undefined,
  );

  const { chosen, choose: setChosen } = repositoryDefault;

  const geminiOn = useWorkspaceExperiment(workspaceId, EXPERIMENT.GEMINI);
  const [choice, pickedModel, choose] = useDefaultChoice(refused?.card.choice, geminiOn);

  const [sectionId, setSectionId] = useState<string | undefined>(
    refused !== undefined ? refused.card.sectionId : preset?.sectionId,
  );

  const [sectionScope, setSectionScope] = useState(workspaceId);

  if (workspaceId !== sectionScope) {
    if (sectionScope !== undefined) setSectionId(undefined);
    setSectionScope(workspaceId);
  }

  const sections = useTaskSections();

  const section = forAutomation
    ? undefined
    : sections.sections.find((each) => each.id === sectionId && each.workspaceId === workspaceId);

  const [disabledServers, setDisabledServers] = useState<readonly string[] | undefined>(
    refused?.card.press.ask.agent.disabledServers,
  );

  const { data: newAgentServersOff = NONE_OFF } = useQuery({
    ...appStateQuery,
    select: selectNewAgentServersOff,
  });

  const [pickedMode, pickMode] = useState<AgentPermissionMode | undefined>(
    refused?.card.press.ask.agent.permissionMode,
  );

  const mode = useNewAgentPermissionMode({
    model: choice?.model,
    picked: pickedMode,
    choose: pickMode,
  });

  const openSettings = useOpenSettings();

  const servers: AgentServersControl = {
    disabled: disabledServers ?? newAgentServersOff,
    onSwitch: setDisabledServers,
    onOpenSettings: () => openSettings({ page: SETTINGS_VIEW.INTEGRATIONS }),
  };

  const starts = useAsyncAction<Failure>(rejectedFailure);
  const starting = starts.running;
  const [handed, setHanded] = useState<Failure | undefined>(refused?.note);
  const note = starts.refusal ?? handed;

  const [related, setRelated] = useState<readonly NewTaskRelation[]>(
    refused?.card.relations ?? (presetRelation === undefined ? [] : [presetRelation]),
  );

  const [relationKind, setRelationKind] = useState<TaskCreateRelationKind>(
    TASK_CREATE_RELATION_KIND.SUB_TASK_OF,
  );

  const relationSearchId = useId();

  const relations = forAutomation
    ? []
    : related.filter((each) => each.task.workspaceId === workspaceId);

  const treeRelation = treeRelationOf(relations);
  const tree = treeRelation !== undefined;

  const relate = (next: readonly NewTaskRelation[]) => {
    setRelated(next);
    const nextTree = treeRelationOf(next);

    if (nextTree !== undefined) setChosen(nextTree.task.repository);
  };

  const workspaceNow = useRef(workspaceId);
  workspaceNow.current = workspaceId;
  useLayoutEffect(() => {
    if (refused === undefined || PUT_BACK.has(refused)) return;
    PUT_BACK.add(refused);
    const { words: kept, press } = refused.card;
    putBackRefused({
      went: { text: kept, attachments: press.ask.agent.attachments },
      most: AGENT_BOUNDS.MAX_MESSAGE_CHARS,
      update: heldUpdateOver<Draft>((next) =>
        writer.update(newTaskPlace(workspaceNow.current, purpose), next),
      ),
    });
  }, []);
  const pressed = useRef<NewTaskPress | undefined>(refused?.card.press);
  const relatable = useRelatableTasks(newTask.typedNames, workspaceId);

  const runsOnStands = !forAutomation;
  const readModels = useRef(newTask.readModels);
  readModels.current = newTask.readModels;
  useEffect(() => {
    if (runsOnStands) readModels.current();
  }, [runsOnStands]);
  const devices = (runsOnStands ? newTask.devices : undefined) ?? NO_DEVICES;
  const runsOnPick = useNewTaskRunsOn(devices);
  const { device, choose: chooseDevice } = runsOnPick;

  const { modelsRead } = useNewTaskShown();
  const devicesRead = useDevicesRead(modelsRead, runsOnStands && runsOnPick.onDevice);
  const devicesUnread = devicesRead.unread || (runsOnStands && runsOnPick.unread);
  const devicesFailed = devicesRead.failed;
  const pickFailed = runsOnStands && runsOnPick.failed;

  const models = useMemo(
    () => modelsRunOn(newTask.models, device, geminiOn),
    [newTask.models, device, geminiOn],
  );

  const runsOn = runsOnStands ? newTaskRunsOn(device) : undefined;
  const { repository: picked, judged, drop } = repositoryDefault;

  const repository = treeRelation === undefined ? picked : treeRelation.task.repository;
  const requested = useWordsOf(typed, (text) => wordsWithoutMarkers(text.trim()).trim() !== "");
  const holdsWords = useWordsOf(typed, (text) => hasWordsOrFiles(text.trim(), attachments));
  const filled = forAutomation ? requested : holdsWords;

  const unpaid =
    models === undefined || choice === undefined ? undefined : unrunnableChoice(models, choice);

  const catalogFailed = runsOnStands && newTask.models === undefined && newTask.modelsFailed;
  const agentHeld = unpaid !== undefined || catalogFailed;
  const catalogSaid = catalogFailed && starts.refusal === undefined;

  const canStart = !devicesUnread && !agentHeld && filled;
  const reader = useMentionedReader();

  const mentions = useTasklessMentions(
    workspaceId === undefined
      ? undefined
      : { workspace: workspace?.slug ?? workspaceId, workspaceId, repository },
    { tasks: relatable, models: newTask.models },
    newTask.onShowMention,
  );

  const queryClient = useQueryClient();

  const skills = useMemo(
    () =>
      workspaceId === undefined
        ? undefined
        : keptSkills(() =>
            queryClient.fetchQuery(
              repositorySkillsQueryOptions(
                repository === null ? { workspaceId } : { workspaceId, repository },
              ),
            ),
          ),
    [queryClient, workspaceId, repository],
  );

  const openSkill = (skill: SkillWithFile) => {
    if (mentions === undefined || repository === null) return;
    appPlatform().openGitHub(
      encodeMention({ kind: MENTION_KIND.FILE, path: skill.path }, mentions.doors.place),
    );
  };

  const begin = (handing: Pick<NewTaskStart, "handed" | "card"> = {}) => {
    if (devicesUnread) return;
    void starts.run(() => {
      onStarting?.(true);
      setHanded(undefined);
      const agentStart = handing.handed !== undefined;

      if (agentStart) draft.update(() => EMPTY_DRAFT);

      return newTask
        .start("", tree ? null : repository, workspaceId, {
          ...(runsOn === undefined ? undefined : { runsOn }),
          ...(device === undefined ? undefined : { device }),
          ...(relations.length === 0 ? undefined : { relations: relationsAsked(relations) }),
          ...(section === undefined ? undefined : { sectionId: section.id }),
          ...handing,
        })
        .then((refused) => {
          if (refused === undefined) {
            pressed.current = undefined;

            if (!agentStart) draft.update(() => EMPTY_DRAFT);
          }

          return refused;
        })
        .finally(() => onStarting?.(false));
    });
  };

  const start = () => {
    if (!canStart) return;
    const words = typed.get();
    const said = words.trim();
    const prompt = forAutomation ? automationAgentBrief(said) : said;

    if (forAutomation && prompt.length > AGENT_BOUNDS.MAX_MESSAGE_CHARS) {
      starts.refuse({ reason: FAILURE_REASON.OTHER, text: TOO_LONG });

      return;
    }

    const ask: AgentAsk = {
      repository,
      workspaceId,
      deviceId: device?.deviceId,
      relations: relationsAsked(relations),
      agent: {
        prompt,
        attachments,
        choice: pickedModel,
        ...(disabledServers === undefined ? undefined : { disabledServers }),
        ...(pickedMode === undefined ? undefined : { permissionMode: pickedMode }),
      },
    };

    const held = pressed.current;
    const key = held !== undefined && sameAsk(held.ask, ask) ? held.key : crypto.randomUUID();
    const press = { ask, key };
    pressed.current = press;
    begin({
      handed: { idempotencyKey: key, ...ask.agent },
      card: {
        ...(forAutomation ? { purpose } : undefined),
        relations,
        repository,
        sectionId: section?.id,
        choice: pickedModel,
        press,
        words,
      },
    });
  };

  const talk = (call: CallWhenStarted) => {
    if (devicesUnread || agentHeld) return call(undefined);

    const ask: AgentAsk = {
      repository,
      workspaceId,
      deviceId: device?.deviceId,
      relations: relationsAsked(relations),
      agent: {
        prompt: "",
        attachments: [],
        choice: pickedModel,
        ...(disabledServers === undefined ? undefined : { disabledServers }),
        ...(pickedMode === undefined ? undefined : { permissionMode: pickedMode }),
      },
    };

    const press = { ask, key: crypto.randomUUID() };
    begin({
      handed: { idempotencyKey: press.key, ...ask.agent, talk: call },
      card: {
        relations,
        repository,
        sectionId: section?.id,
        choice: pickedModel,
        press,
        words: "",
      },
    });
  };

  const startsTalk = forAutomation
    ? undefined
    : { start: talk, starting: starting || devicesUnread || agentHeld };

  const bare = () => begin();
  const startsBare = !forAutomation && !filled;

  const onKey = (event: KeyboardEvent): boolean => {
    if (!shortcutMatches(BARE_CHORD, event)) return false;

    if (filled) start();
    else if (!forAutomation) bare();

    return true;
  };

  const repositoryChip = (
    <RepositoryChip
      key={repositories.scope}
      place={CHIP_PLACE.FIELD}
      width={CHIP_WIDTH.AUTO}
      align={POPOVER_ALIGN.START}
      value={repository}
      chooser={repositories}
      onChoose={(next) => {
        setChosen(next);
        draft.update((was) => withRepository(was, tree ? undefined : next));
      }}
      onUnreached={judged && repository !== null ? () => drop(repository) : undefined}
      onClear={
        tree
          ? undefined
          : () => {
              setChosen(null);
              draft.update((was) => withRepository(was, null));
            }
      }
      onListed={repositoryDefault.onListed}
      pending={!tree && chosen !== null && repository === null}
      held={tree ? REPOSITORY_HELD : undefined}
    />
  );

  const composer: AgentComposerControl = {
    held: { words: typed, attachments },
    updateHeld: (next) => {
      let edited = false;
      heldUpdateOver<Draft>((move) =>
        draft.update((was) => {
          const moved = withRepository(
            move(was),
            tree ? undefined : chosen === undefined ? was.repository : chosen,
          );

          edited = moved.text !== was.text;

          return moved;
        }),
      )(next);

      if (!edited) return;
      setHanded(undefined);
      starts.clear();
    },
    sending: starting,
    note: pickFailed ? LAST_PICK_UNREAD : devicesFailed || catalogSaid ? DEVICES_UNREAD : note,
    closed: undefined,
    send: start,
    retry: pickFailed
      ? runsOnPick.retry
      : devicesFailed || catalogSaid
        ? () => readModels.current()
        : start,
    sent: [],
  };

  const relationControl: NewTaskRelations = {
    relations,
    tasks: relatable,
    workspaceName: workspace?.name ?? "",
    repository,
    disabled: starting,
    onChange: relate,
  };

  const relationPlus = forAutomation
    ? undefined
    : [relationMenuPanel(relationSearchId, relationControl, relationKind, setRelationKind)];

  const agentNotice =
    unpaid === undefined || models === undefined ? null : (
      <ConnectAgentBanner models={models} unpaid={unpaid} />
    );

  const card = (
    <div className="new-task-composer flex min-w-0 flex-col gap-control-gap">
      <div className="new-task-head flex min-w-0 flex-wrap items-center gap-item-gap">
        <div className="new-task-title flex min-w-0 max-w-full items-center gap-item-gap">
          {titledByOwner ? null : forAutomation ? (
            <Text
              variant={TEXT_VARIANT.DIALOG}
              as={TEXT_ELEMENT.H2}
              id={titleId}
              className="max-w-new-task-title shrink-0"
            >
              {PURPOSE_HEADING[purpose]}
            </Text>
          ) : (
            <VisuallyHidden id={titleId}>{PURPOSE_HEADING[purpose]}</VisuallyHidden>
          )}
          {repositoryChip}
          {section === undefined ? null : (
            <SectionChip section={section} onRemove={() => setSectionId(undefined)} />
          )}
        </div>
      </div>
      {relations.length === 0 ? null : (
        <div className={`new-task-relations-dock ${COMPOSER_DOCK_CLASS}`}>
          <NewTaskRelationRows control={relationControl} />
        </div>
      )}
      {agentNotice}
      <AgentComposer
        status={AGENT_STATUS.STARTING}
        composer={composer}
        startsGoal={!forAutomation}
        wording={startsBare ? BARE_WORDS : PURPOSE_WORDS[purpose]}
        sendable={!devicesUnread && (startsBare || !agentHeld) && (!forAutomation || requested)}
        model={choice === undefined ? undefined : { choice, note: undefined, choose }}
        models={models}
        modelsFailed={newTask.modelsFailed}
        readModels={newTask.readModels}
        usage={undefined}
        mode={mode}
        servers={servers}
        plus={relationPlus}
        skills={skills}
        onStop={() => Promise.resolve(false)}
        startsTalk={startsTalk}
        followsUp={false}
        onKey={onKey}
        onLeave={onLeave}
        focusedByOwner={focusedByOwner}
        takesFocus={takesFocus}
        listSide={listSide}
        tools={
          runsOnStands
            ? (narrow) => (
                <NewTaskRunsOnChip
                  devices={devices}
                  device={device}
                  disabled={starting}
                  narrow={narrow}
                  onChoose={chooseDevice}
                />
              )
            : undefined
        }
      />
    </div>
  );

  return (
    <MemberDirectory workspace={workspace} readerId={reader}>
      <TaskMentions value={mentions}>
        <SkillFiles source={skills} onOpen={openSkill}>
          {card}
        </SkillFiles>
      </TaskMentions>
    </MemberDirectory>
  );
}
