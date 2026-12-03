/**
 * use-skill-offer.ts -- the skills a `/` being typed offers in any of the app's composers, an agent's own and New task's and New agent's sheets alike, as the panel's box offers them.
 *
 * A `/` starting the word the words end with offers the skills of the place
 * they go (`TASKS_SKILLS`): a task's repository by the task, or, for a task
 * not made yet, the workspace's and the repository it starts in, as the
 * panel's New task reads them. They are read the first time one is typed,
 * kept a minute for the place under the account signed in, and narrowed as
 * the name is typed (`@repo/features/skill-mention`'s `skillOffer`); a
 * press writes the skill's `/name` in the word's place, which the agent
 * loads before it acts. Where the `/` word is the message's first and
 * the box runs them, the box's own commands its name finds stand over the
 * skills (`@repo/features/slash-command`'s `matchingCommands`), as the
 * panel's list stands them: `/model` and `/clear` (or `/new`) run at once on
 * an emptied field, and `/compact` and `/goal` lay themselves in it, to go as
 * the message's words, which the service reads. Note that a field hands no
 * caret, so the word is the one the words end with, which is where the caret
 * stands as a `/` is typed.
 */

import { signedInAccountId } from "@repo/credentials/snapshot";
import {
  mentionAt,
  SKILLS_UNANSWERED,
  type SkillOffer,
  type SkillsRead,
  skillOffer,
  skillsReadOf,
} from "@repo/features/skill-mention";
import { skillWord } from "@repo/features/skill-word";
import {
  type CommandReach,
  commandLine,
  isSlashCommand,
  matchingCommands,
  runsCommand,
  SLASH_COMMAND,
  type SlashCommand,
  typedCommand,
} from "@repo/features/slash-command";
import type { TasksSkillsParams } from "@repo/features/tasks-view";
import { ACT_KIND } from "@repo/host/acts";
import { BUZZ, buzz } from "@repo/ui-native";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { appStateQuery } from "./host/app-state-query.js";
import { useHostActs } from "./host/host-provider.js";
import { useSettledFocus } from "./use-settled-focus.js";

/** Where the skills read are kept among the app's queries. */
const QUERY_ROOT = "repository-skills";

/** How long a read of a place's skills stands before a `/` reads them again, as the panel's list reads them again behind. */
const SKILLS_FRESH_MS = 60_000;

/** What a `/` offers for a name typed after it: the box's own commands it finds, then the skills, and what stands in their place where none is offered. */
interface SlashOffer extends SkillOffer {
  /** The box's own commands the name finds, offered where the `/` word is the message's first word and the box runs them. */
  readonly commands: readonly SlashCommand[];
  /** The name typed after the `/` it answers, which a native list holds a pick to, so it never acts on a row the words have moved past. */
  readonly query: string;
}

/** What a `/` being typed offers, and the press that acts on one of its rows. */
interface SkillsOffered extends SlashOffer {
  /** Runs the command a row names, or writes the skill's `/name` in the `/` word's place. */
  readonly pick: (name: string) => void;
}

/** What a `/` offers in a composer: what the `/` word the words end with offers, what a bare `/` offers, held once the field has settled into the keyboard, and the name typed. */
export interface SkillsState {
  /** What the `/` word offers; none while no `/` word ends the words. */
  readonly offered: SkillsOffered | undefined;
  /** What a bare `/` opening the message offers, which a native list stands the moment a `/` is typed; none while the field is not settled into the keyboard or nothing is offered here. */
  readonly bare: SlashOffer | undefined;
  /** The name typed after the `/` the words end with; none while no `/` word ends them. */
  readonly typed: string | undefined;
}

/** The box's own commands, where a composer runs them: which it reaches (`CommandReach`), and what running one that acts rather than writes does, the field already emptied. */
export interface SkillCommands {
  readonly reach: CommandReach;
  readonly onRun: (name: SlashCommand) => void;
}

/** No command offered: a box that runs none, or a `/` word past the message's first. */
const NO_COMMANDS: readonly SlashCommand[] = [];

/** Skills not read for the place at all, as where the Skills experiment is off: none offered, and nothing said for them. */
const NOT_READ = Symbol("not-read");

/** The skills offered beside the commands where the box runs them: each but one named as a command the box runs, which is what its name runs, as the panel's list leaves it out. */
function skillsBeside(
  offer: SkillOffer,
  commands: SkillCommands | undefined,
  leads: boolean,
): SkillOffer {
  if (commands === undefined || !leads) return offer;

  const skills = offer.skills.filter(
    (skill) => !(isSlashCommand(skill.name) && runsCommand(skill.name, commands.reach)),
  );

  return { ...offer, skills };
}

/** What the `/` offers for `query`: the commands found, then the skills, and what stands where neither is, which no list says while a command stands. */
function slashOffer(
  read: SkillsRead | undefined | typeof NOT_READ,
  commands: SkillCommands | undefined,
  query: string,
  found: readonly SlashCommand[],
  leading: boolean,
): SlashOffer {
  const skills =
    read === NOT_READ
      ? { skills: [], empty: undefined }
      : skillsBeside(skillOffer(read, query), commands, leading);

  return { ...skills, empty: found.length > 0 ? undefined : skills.empty, commands: found, query };
}

/**
 * Runs one of the box's own commands the words Send took name as their
 * first word, rather than sending them, as the panel's Enter runs it:
 * `/model`, or `/clear` and `/new` typed alone (`typedCommand`); answers
 * whether it ran one. `/compact` and `/goal` go as words, which the service
 * reads, so it runs neither.
 */
export function ranTypedCommand(typed: string, commands: SkillCommands): boolean {
  const command = typedCommand(typed, commands.reach);

  if (command === undefined) return false;
  buzz(BUZZ.SELECTION);
  commands.onRun(command);

  return true;
}

/**
 * The skills the `/` word `words` end with offers, read for `place`, a pick
 * handing the words with the skill written in to `onWords`; none while no
 * `/` word ends them or no place is known; and what a bare `/` offers,
 * read once the field that `focused` names has settled into the keyboard, so
 * a native list stands it the moment a `/` is typed rather than once the read
 * lands.
 */
export function useSkillOffer(
  words: string,
  onWords: (words: string) => void,
  place: TasksSkillsParams | undefined,
  focused: boolean,
  /** The box's own commands, offered over the skills where the `/` word is the message's first; none where the box runs none. */
  commands?: SkillCommands | undefined,
): SkillsState {
  const acts = useHostActs();

  // Note that the read is kept under the account signed in, so another account's never offers from it.
  const { data: accountId } = useQuery({
    ...appStateQuery,
    select: (state) => signedInAccountId(state.account),
  });

  const mention = useMemo(() => mentionAt(words, words.length), [words]);
  const readsSkills = place !== undefined;
  // Note that the box's commands are offered for the message's first word alone, which is where they run, as the panel's list offers them.
  const leads = mention !== undefined && words.slice(0, mention.start).trim() === "";

  const found =
    commands === undefined || !leads || mention === undefined
      ? NO_COMMANDS
      : matchingCommands(mention.query, commands.reach);

  const asks = mention !== undefined && (readsSkills || found.length > 0);
  const settled = useSettledFocus(focused);
  const bareCommands = commands === undefined ? NO_COMMANDS : matchingCommands("", commands.reach);
  // Note that what a bare `/` offers is built ahead once the field has settled into the keyboard, the place's skills read then, so a `/` stands its list on the keystroke.
  const ahead = settled && (readsSkills || bareCommands.length > 0);

  const { data: read } = useQuery({
    queryKey: [QUERY_ROOT, accountId, place],
    enabled: readsSkills && (asks || ahead),
    staleTime: SKILLS_FRESH_MS,
    queryFn: (): Promise<SkillsRead> =>
      acts[ACT_KIND.TASKS_SKILLS](place ?? { taskId: "" }).then(skillsReadOf, (cause: unknown) => {
        console.error("The skills were not read.", cause);

        return { unread: SKILLS_UNANSWERED };
      }),
  });

  const skillsRead = readsSkills ? read : NOT_READ;

  // Note that what a bare `/` offers is built once each time the read moves, never at each key, as the native list keeps it, and stands the commands a `/` opening the message runs, the commonest place a bare `/` is typed.
  const bare = useMemo(
    () =>
      ahead
        ? slashOffer(
            skillsRead,
            commands,
            "",
            commands === undefined ? NO_COMMANDS : matchingCommands("", commands.reach),
            true,
          )
        : undefined,
    [ahead, skillsRead, commands],
  );

  if (!asks) return { offered: undefined, bare, typed: undefined };

  // Note that a command chosen that writes, `/compact` or `/goal`, lays itself in the field for what to keep or the goal's condition to be typed after it, and goes as the message's words, which the service reads; the others run at once on an emptied field.
  const run = (name: SlashCommand) => {
    buzz(BUZZ.SELECTION);

    if (name === SLASH_COMMAND.COMPACT || name === SLASH_COMMAND.GOAL) {
      return onWords(commandLine(name, words));
    }

    onWords("");
    commands?.onRun(name);
  };

  return {
    offered: {
      ...slashOffer(skillsRead, commands, mention.query, found, leads),
      pick: (name) => {
        const command = found.find((each) => each === name);

        if (command !== undefined) return run(command);
        onWords(`${words.slice(0, mention.start)}${skillWord(name)} `);
        buzz(BUZZ.SELECTION);
      },
    },
    bare,
    typed: mention.query,
  };
}
