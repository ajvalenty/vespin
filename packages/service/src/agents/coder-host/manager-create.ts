import { AGENT_TOOL } from "@repo/features/agent-tools";
import { AGENT_KIND, AGENT_MACHINE } from "@repo/features/agent-wire";
import { managerFacePickSchema } from "@repo/features/manager-face";
import { managerCreateRequestSchema } from "@repo/features/manager-wire";
import { MENTION_KIND } from "@repo/features/mention-link";
import { type ModelChoice, modelChoiceSchema } from "@repo/features/models-wire";
import type { WireRecord } from "@repo/wire";
import { describeWire } from "@repo/wire/effect";
import { Effect, Option, Result, Schema } from "effect";
import { ACTION_RESULT_STATUS, type UnparsedWireValue } from "../../core.js";
import { ModelChoiceRefused } from "../../providers/model-catalog.js";
import {
  AGENT_TOOL_REFUSAL,
  type AgentCall,
  type AgentToolServices,
  agentToolRejected,
  askingMember,
  callerAgent,
  callerUserId,
  callerWorkspace,
  choiceRefusal,
  orStoreRefusal,
  startRefusalWords,
} from "../agent-tools.js";
import { workspaceAgent } from "../workspace-agents.js";
import { workspaceStepOf, writtenMention } from "../written-mentions.js";
import {
  MAX_MESSAGE_WORDS_CHARS,
  messageRefusalWords,
  steerAgentMessage,
} from "./agent-message.js";
import { startManager } from "./manager-start.js";
import { acceptedAgentChoice } from "./start.js";

const CREATE_MANAGER_REFUSAL = {
  UNREADABLE:
    "Not made: pass a name, and optionally a face, a model with its " +
    "effort, and a message; nothing else is read.",
  NOT_MANAGER: "Not made: only a Manager makes another Manager.",
  NO_DEFAULT: `Not made: the default model of the member who asked is not offered to them; name a model and effort ${AGENT_TOOL.LIST_MODELS} lists.`,
} as const;

const CREATE_MANAGER_INPUT = Schema.Struct({
  name: describeWire(
    managerCreateRequestSchema.fields.name,
    "The new Manager's name, its title from the start.",
  ),
  face: Schema.optionalKey(
    describeWire(
      managerFacePickSchema,
      "The face it wears: a character and a color, and one emoji or one Lucide icon, by its kebab-case name, in the character's place if you like; left out, one is picked.",
    ),
  ),
  model: Schema.optionalKey(
    describeWire(
      modelChoiceSchema.fields.model,
      `The model it runs on, by its catalog id, as ${AGENT_TOOL.LIST_MODELS} lists it; left out with effort, the asking member's default.`,
    ),
  ),
  effort: Schema.optionalKey(
    describeWire(
      modelChoiceSchema.fields.effort,
      "The reasoning effort, as the model lists it; given with the model or not at all.",
    ),
  ),
  message: Schema.optionalKey(
    describeWire(
      Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(MAX_MESSAGE_WORDS_CHARS)),
      "A first message handed to it from you, which opens its first turn; left out, it waits for the member's first words.",
    ),
  ),
});

const readCreate = Schema.decodeUnknownResult(CREATE_MANAGER_INPUT);

export const CREATE_MANAGER_TOOL = {
  name: AGENT_TOOL.CREATE_MANAGER,
  description:
    "Make a new Manager in your workspace, owned by the member who asked this turn, only when a member asks you for one. " +
    "It answers the new Manager's id and mention link.",
  inputSchema: CREATE_MANAGER_INPUT,
} as const;

const acceptedAgentChoiceOf = (asker: string, named: ModelChoice | undefined) =>
  acceptedAgentChoice(asker, named).pipe(
    Effect.map((choice) => Result.succeed(choice)),
    Effect.catch((refusal) =>
      Effect.succeed(
        Result.fail(
          !(refusal instanceof ModelChoiceRefused)
            ? startRefusalWords(refusal)
            : named === undefined
              ? CREATE_MANAGER_REFUSAL.NO_DEFAULT
              : choiceRefusal(named, refusal.offered, "Not made"),
        ),
      ),
    ),
  );

export function runCreateManager(
  call: AgentCall,
  input: UnparsedWireValue,
): Effect.Effect<WireRecord, never, AgentToolServices> {
  const asked = readCreate(input);

  if (
    Result.isFailure(asked) ||
    (asked.success.model === undefined) !== (asked.success.effort === undefined)
  ) {
    return Effect.succeed(agentToolRejected(CREATE_MANAGER_REFUSAL.UNREADABLE));
  }

  const made = asked.success;
  const calling = callerAgent(call.caller);

  if (calling?.kind !== AGENT_KIND.MANAGER) {
    return Effect.succeed(agentToolRejected(CREATE_MANAGER_REFUSAL.NOT_MANAGER));
  }

  return orStoreRefusal(
    Effect.gen(function* () {
      const workspace = yield* callerWorkspace(call.caller);

      if (Option.isNone(workspace)) return agentToolRejected(AGENT_TOOL_REFUSAL.NO_WORKSPACE);

      const asker = yield* askingMember(call.caller);

      const named =
        made.model === undefined || made.effort === undefined
          ? undefined
          : { model: made.model, effort: made.effort };

      const choice = yield* acceptedAgentChoiceOf(asker, named);

      if (Result.isFailure(choice)) return agentToolRejected(choice.failure);

      const started = yield* startManager(Effect.succeed(call.agentSessionsAs(asker)), asker, {
        idempotencyKey: call.clientKey,
        workspaceId: workspace.value,
        name: made.name,
        runsOn: { machine: AGENT_MACHINE.VERCEL },
        model: choice.success.model,
        effort: choice.success.effort,
        ...(made.face === undefined ? undefined : { face: made.face }),
      }).pipe(Effect.result);

      if (Result.isFailure(started)) return agentToolRejected(startRefusalWords(started.failure));
      const { id } = started.success.agent;
      const step = yield* workspaceStepOf(asker, workspace.value);

      const manager = {
        id,
        title: made.name,
        mention: writtenMention({ kind: MENTION_KIND.AGENT, agentId: id }, made.name, step),
      };

      if (made.message === undefined) {
        return { status: ACTION_RESULT_STATUS.ACCEPTED, agent: manager };
      }

      const target = yield* workspaceAgent(
        callerUserId(call.caller),
        workspace.value,
        id,
        calling.id,
      );

      const sent = Option.isNone(target)
        ? Result.fail(AGENT_TOOL_REFUSAL.NO_AGENT)
        : Result.mapError(
            yield* steerAgentMessage(call, calling, target.value, workspace.value, made.message),
            messageRefusalWords,
          );

      return Result.isSuccess(sent)
        ? { status: ACTION_RESULT_STATUS.ACCEPTED, agent: manager, delivery: sent.success }
        : {
            status: ACTION_RESULT_STATUS.ACCEPTED,
            agent: manager,
            note: `Made, but your message was not sent: ${sent.failure} Send it with ${AGENT_TOOL.MESSAGE_AGENT}.`,
          };
    }),
  );
}
