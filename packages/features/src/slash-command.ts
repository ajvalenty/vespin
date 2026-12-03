/**
 * slash-command.ts -- the commands a message box runs itself, and how a message's leading `/name` is read.
 *
 * A message that opens with `/name` names a command: one of these, which
 * the box runs itself rather than sending as words (`/model` changes the
 * model, `/clear` and its alias `/new` start the agent's harness on a fresh
 * session), or `/compact`, which goes as a message the service hands its
 * harness as a compaction, or `/goal`, which goes as a message the service
 * hands its harness as its goal command; or one of the harness's own, which the service
 * hands it bare (`coder-host/harness-commands.ts`). A `/name` anywhere but
 * at the message's start is words, and so is a path (`/tmp/build.log`),
 * whose name is followed by another `/` rather than a space or the end.
 */

/** The commands the box knows by name. */
export const SLASH_COMMAND = {
  MODEL: "model",
  COMPACT: "compact",
  CLEAR: "clear",
  NEW: "new",
  GOAL: "goal",
} as const;

export type SlashCommand = (typeof SLASH_COMMAND)[keyof typeof SLASH_COMMAND];

/** The lines that change an agent's goal from its row: clear it, which Claude Code's and Codex's `/goal` take, and pause or resume it, which Codex's alone does (`harness-spec.ts`'s `GOAL_REACH`). */
export const GOAL_LINE = {
  CLEAR: "/goal clear",
  PAUSE: "/goal pause",
  RESUME: "/goal resume",
} as const;

/** A message's leading command: its name, without the slash, and the words after it. */
export interface LeadingCommand {
  readonly name: string;
  readonly words: string;
}

/** A command's name and the words after it, the name followed by a space, a line break, or nothing. */
const LEADING_COMMAND = /^\/([A-Za-z][\w.:-]*)(?:\s+([\s\S]*))?$/;

/** The command the words open with, the space ahead of it let go; none where they open with none. */
export function leadingCommand(text: string): LeadingCommand | undefined {
  const match = LEADING_COMMAND.exec(text.trim());
  const name = match?.[1];

  if (match === null || name === undefined) return undefined;

  return { name, words: (match[2] ?? "").trim() };
}

/** Whether a name is one of the box's own commands, as typed. */
export function isSlashCommand(name: string): name is SlashCommand {
  return Object.values(SLASH_COMMAND).some((command) => command === name);
}

/** What a command does, as the `/` list's row and its card say it, and the alias that names it too. */
interface CommandEntry {
  readonly detail: string;
  readonly alias?: SlashCommand;
}

/** Each command's words, as every client's `/` list and the panel's card say them. */
export const COMMAND_WORDS = {
  [SLASH_COMMAND.MODEL]: { detail: "Change the model" },
  [SLASH_COMMAND.COMPACT]: { detail: "Summarize to free up context" },
  [SLASH_COMMAND.CLEAR]: { detail: "Start a fresh session", alias: SLASH_COMMAND.NEW },
  [SLASH_COMMAND.NEW]: { detail: "Start a fresh session" },
  [SLASH_COMMAND.GOAL]: { detail: "Keep working until a condition holds" },
} as const satisfies Record<SlashCommand, CommandEntry>;

/** The commands the `/` list offers, in its order, `/new` named by `/clear`'s alias rather than a row of its own. */
const LISTED_COMMANDS = [
  SLASH_COMMAND.MODEL,
  SLASH_COMMAND.COMPACT,
  SLASH_COMMAND.CLEAR,
  SLASH_COMMAND.GOAL,
] as const satisfies readonly SlashCommand[];

/** Which of the commands a box runs: `/model` where it stands beside a model chip, the ones that act on a session where its agent has one to compact or clear, and `/goal` there or where the box starts an agent on its words. */
export interface CommandReach {
  readonly model: boolean;
  readonly session: boolean;
  readonly goal: boolean;
}

/** Whether a box runs a command, by name or by alias: `/model` beside its chip, `/goal` where a goal may be set, the rest on a session. */
export function runsCommand(name: SlashCommand, reach: CommandReach): boolean {
  if (name === SLASH_COMMAND.MODEL) return reach.model;

  return name === SLASH_COMMAND.GOAL ? reach.goal : reach.session;
}

/** The listed commands the box reaches that the `/` word's query finds, by name or by alias. */
export function matchingCommands(query: string, reach: CommandReach): readonly SlashCommand[] {
  const typed = query.toLowerCase();

  return LISTED_COMMANDS.filter((name) => {
    const entry: CommandEntry = COMMAND_WORDS[name];
    const found = name.startsWith(typed) || (entry.alias?.startsWith(typed) ?? false);

    return found && runsCommand(name, reach);
  });
}

/**
 * The command the box's words run rather than send, typed as their first
 * word: `/model`, whatever follows it, which is dropped as its picker opens,
 * since the agent would only read it as a stray line; or `/clear` and `/new`
 * typed alone. `/compact` and `/goal` go as the message's words, which the
 * service reads, so none is answered for them.
 */
export function typedCommand(text: string, reach: CommandReach): SlashCommand | undefined {
  const typed = leadingCommand(text);

  if (typed === undefined || !isSlashCommand(typed.name)) return undefined;

  if (typed.name === SLASH_COMMAND.MODEL) return reach.model ? typed.name : undefined;

  if (typed.name === SLASH_COMMAND.CLEAR || typed.name === SLASH_COMMAND.NEW) {
    return reach.session && typed.words === "" ? typed.name : undefined;
  }

  return undefined;
}

/** The words a `/compact` or a `/goal` chosen from the list writes in the box: its name, then whatever followed the command the words opened with, so what to keep or the goal's condition is typed after it. */
export function commandLine(name: SlashCommand, text: string): string {
  return `/${name} ${leadingCommand(text)?.words ?? ""}`;
}
