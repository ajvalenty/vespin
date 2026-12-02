import { RUNNER_HARNESS } from "@repo/agent-runner/protocol";
import type { DatabaseServices, StoreFailure } from "@repo/database/core/query";
import { type Agent, recordAgentPayer } from "@repo/database/models/agent-store";
import { type Device, deviceLayout, devicesSeenSince } from "@repo/database/models/device-store";
import { openProviderKey, parseKeyRing } from "@repo/database/models/provider-key-seal";
import {
  listAccountProviderKeyRows,
  type ProviderKeyRow,
} from "@repo/database/models/provider-key-store";
import { CONVERSATION_RUNTIME } from "@repo/database/storage-vocabulary";
import {
  AGENT_MACHINE,
  AGENT_PAYER,
  type AgentMachineKind,
  type AgentPayer,
  LOCAL_AGENT_REFUSAL,
  type LocalAgentRefusal,
  MAC_PRESENCE,
} from "@repo/features/agent-wire";
import {
  DEVICE_CAPABILITY,
  DEVICE_KIND,
  DEVICE_SETUP,
  type DeviceSetup,
} from "@repo/features/device-agent-wire";
import { HARNESS_SPEC, harnessOfProvider, planPayerOfHarness } from "@repo/features/harness-spec";
import { type MacOffer, MODEL_PROVIDER, type ModelProvider } from "@repo/features/models-wire";
import {
  apiKeyName,
  PLAN_NAME,
  PROVIDER_KEY_KIND,
  PROVIDER_KEY_PROVIDER,
  PROVIDER_KEY_STATUS,
  planLimitResetsAt,
  planNamesOf,
  planStanding,
} from "@repo/features/provider-key-wire";
import type { UsageLimitMove } from "@repo/wire/ui-messages";
import { Clock, Data, Duration, Effect, Option, type Redacted, Result } from "effect";
import { previewKeysOf } from "../../accounts/own-api-key.js";
import { HostedEnvironment, type HostedEnvironmentValues } from "../../environment.js";
import { type AccountFastOffer, providerModelOf } from "../../providers/model-catalog.js";
import type { NativeRuntime } from "./native-runtime.js";

export class AgentCredentialMissing extends Data.TaggedError("AgentCredentialMissing")<{
  readonly provider: ModelProvider;
}> {}

export class LocalAgentRefused extends Data.TaggedError("LocalAgentRefused")<{
  readonly reason: LocalAgentRefusal;
}> {}

export const THIS_MAC = {
  FRESH: Duration.millis(MAC_PRESENCE.FRESH_MS),
} as const;

export interface AgentMachineChoice {
  readonly machine: AgentMachineKind;
  readonly deviceId: string | undefined;
}

const IN_A_SANDBOX: AgentMachineChoice = {
  machine: AGENT_MACHINE.VERCEL,
  deviceId: undefined,
};

export interface AgentRuntimeChoice {
  readonly runtime: NativeRuntime;
  readonly payer: AgentPayer | undefined;
}

function onApiKey(provider: ModelProvider): AgentRuntimeChoice {
  return { runtime: harnessOfProvider(provider), payer: AGENT_PAYER.API_KEY };
}

function onPlan(provider: ModelProvider): AgentRuntimeChoice {
  const runtime = harnessOfProvider(provider);

  return { runtime, payer: planPayerOfHarness(runtime) };
}

export interface TurnPayer {
  readonly payer: AgentPayer;
  readonly subscriptionId: string | undefined;
}

const UNUSABLE_SIGN_IN: ReadonlySet<string> = new Set([
  PROVIDER_KEY_STATUS.INVALID,
  PROVIDER_KEY_STATUS.INELIGIBLE,
  PROVIDER_KEY_STATUS.UNREADABLE,
]);

export type AccountKeyRows = readonly ProviderKeyRow[];

const keyRowsOf = (
  userId: string,
  rows: AccountKeyRows | undefined,
): Effect.Effect<AccountKeyRows, StoreFailure, DatabaseServices> =>
  rows === undefined ? listAccountProviderKeyRows(userId) : Effect.succeed(rows);

function keptPlans(
  userId: string,
  provider: string,
  ring: Redacted.Redacted | undefined,
  rows: AccountKeyRows,
): readonly ProviderKeyRow[] {
  if (provider === MODEL_PROVIDER.GOOGLE) return [];

  if (provider === MODEL_PROVIDER.ANTHROPIC) {
    return rows.filter(
      (row) =>
        row.kind === PROVIDER_KEY_KIND.CLAUDE_SETUP_TOKEN &&
        row.provider === PROVIDER_KEY_PROVIDER.ANTHROPIC,
    );
  }

  const parsed = ring === undefined ? undefined : parseKeyRing(ring);

  if (parsed === undefined || Result.isFailure(parsed)) return [];

  const owner = {
    userId,
    provider: PROVIDER_KEY_PROVIDER.OPENAI,
    kind: PROVIDER_KEY_KIND.CHATGPT_OAUTH,
  };

  return rows.filter(
    (row) =>
      row.kind === PROVIDER_KEY_KIND.CHATGPT_OAUTH &&
      row.provider === PROVIDER_KEY_PROVIDER.OPENAI &&
      !UNUSABLE_SIGN_IN.has(row.status) &&
      Result.isSuccess(openProviderKey(parsed.success, owner, row)),
  );
}

const hasRoom = (row: ProviderKeyRow, now: number): boolean =>
  !UNUSABLE_SIGN_IN.has(row.status) &&
  (row.kind === PROVIDER_KEY_KIND.API_KEY
    ? row.status !== PROVIDER_KEY_STATUS.QUOTA_EXCEEDED
    : planStanding(row, now) !== PROVIDER_KEY_STATUS.LIMIT_REACHED);

function soonestReset(plans: readonly ProviderKeyRow[], now: number): ProviderKeyRow | undefined {
  let soonest: { readonly row: ProviderKeyRow; readonly resetsAt: number } | undefined;

  for (const row of plans) {
    const resetsAt = planLimitResetsAt(row, now);

    if (resetsAt !== undefined && (soonest === undefined || resetsAt < soonest.resetsAt)) {
      soonest = { row, resetsAt };
    }
  }

  return soonest?.row ?? plans[0];
}

const keepsApiKey = (
  userId: string,
  provider: ModelProvider,
  rows: AccountKeyRows,
  environment: HostedEnvironmentValues | undefined,
): Effect.Effect<boolean, StoreFailure, DatabaseServices> => {
  if (rows.some((row) => row.kind === PROVIDER_KEY_KIND.API_KEY && row.provider === provider)) {
    return Effect.succeed(true);
  }

  if (environment === undefined) return Effect.succeed(false);

  return Effect.map(
    previewKeysOf(userId, environment),
    (standIns) => standIns[provider] !== undefined,
  );
};

const providerOfModel = (model: string): Effect.Effect<ModelProvider> => {
  const named = providerModelOf(model);

  return named === undefined
    ? Effect.die(new Error(`no provider for the model ${model}`))
    : Effect.succeed(named.provider);
};

const deploymentEnvironment = Effect.map(
  Effect.serviceOption(HostedEnvironment),
  Option.getOrUndefined,
);

const providerRuntimeChoice = Effect.fnUntraced(function* (
  userId: string,
  provider: ModelProvider,
  rows: AccountKeyRows,
): Effect.fn.Return<AgentRuntimeChoice, StoreFailure | AgentCredentialMissing, DatabaseServices> {
  const environment = yield* deploymentEnvironment;
  const plans = keptPlans(userId, provider, environment?.providerKeyEncryptionKeys, rows);

  if (plans.length > 0) return onPlan(provider);

  if (!(yield* keepsApiKey(userId, provider, rows, environment)))
    return yield* Effect.fail(new AgentCredentialMissing({ provider }));

  return onApiKey(provider);
});

export const agentRuntimeChoice = /* @__PURE__ */ Effect.fnUntraced(function* (
  userId: string,
  model: string,
  rows?: AccountKeyRows,
): Effect.fn.Return<AgentRuntimeChoice, StoreFailure | AgentCredentialMissing, DatabaseServices> {
  const provider = yield* providerOfModel(model);

  return yield* providerRuntimeChoice(userId, provider, yield* keyRowsOf(userId, rows));
});

export const modelRuntimeOf = (model: string): Effect.Effect<NativeRuntime> =>
  Effect.map(providerOfModel(model), harnessOfProvider);

export const localAgentRuntimeChoice = (model: string): Effect.Effect<AgentRuntimeChoice> =>
  Effect.map(modelRuntimeOf(model), (runtime) => ({ runtime, payer: AGENT_PAYER.MAC_SIGN_IN }));

const MAC_PROVIDERS: readonly ModelProvider[] = Object.values(RUNNER_HARNESS)
  .filter((harness) => HARNESS_SPEC[harness].onMac)
  .map((harness) => HARNESS_SPEC[harness].provider);

const runsCodex = (device: Device): boolean => device.codexExecutable !== null;

const runsCursor = (device: Device): boolean => device.cursorSdk !== null;

function macRunsProvider(device: Device, provider: ModelProvider): boolean {
  switch (provider) {
    case MODEL_PROVIDER.ANTHROPIC:
      return true;
    case MODEL_PROVIDER.OPENAI:
      return runsCodex(device);
    case MODEL_PROVIDER.CURSOR:
      return runsCursor(device);
    case MODEL_PROVIDER.GOOGLE:
      return false;
  }
}

export const macOffers = /* @__PURE__ */ Effect.fnUntraced(function* (
  userId: string,
): Effect.fn.Return<readonly MacOffer[], StoreFailure, DatabaseServices> {
  const registered = yield* devicesSeenSince(userId, new Date(0));

  return registered.map((device) => ({
    deviceId: device.id,
    name: device.name,
    providers: MAC_PROVIDERS.filter((provider) => macRunsProvider(device, provider)),
    kind: DEVICE_KIND.HOST,
    platform: device.platform,
    seenAt: device.lastSeenAt.getTime(),
    ...(device.setup === null ? undefined : { setup: device.setup }),
    ...(device.setupFailure === null ? undefined : { setupFailure: device.setupFailure }),
    ...(device.machineId === null ? undefined : { machineId: device.machineId }),
    ...(device.model === null ? undefined : { model: device.model }),
  }));
});

const MISSING_HARNESS_REFUSAL = {
  [CONVERSATION_RUNTIME.CLAUDE_CODE]: LOCAL_AGENT_REFUSAL.NO_HARNESS,
  [CONVERSATION_RUNTIME.CODEX]: LOCAL_AGENT_REFUSAL.CODEX,
  [CONVERSATION_RUNTIME.CURSOR]: LOCAL_AGENT_REFUSAL.CURSOR,
  [CONVERSATION_RUNTIME.GEMINI]: LOCAL_AGENT_REFUSAL.NO_HARNESS,
} as const satisfies Record<NativeRuntime, LocalAgentRefusal>;

const SETUP_REFUSAL = {
  [DEVICE_SETUP.PREPARING]: LOCAL_AGENT_REFUSAL.PREPARING,
  [DEVICE_SETUP.FAILED]: LOCAL_AGENT_REFUSAL.SETUP_FAILED,
} as const satisfies Record<DeviceSetup, LocalAgentRefusal>;

const freshOffer = /* @__PURE__ */ Effect.fnUntraced(function* (
  userId: string,
  deviceId: string | null | undefined,
): Effect.fn.Return<MacOffer | undefined, StoreFailure, DatabaseServices> {
  if (deviceId === null || deviceId === undefined) return undefined;
  const now = yield* Clock.currentTimeMillis;
  const since = now - Duration.toMillis(THIS_MAC.FRESH);

  return (yield* macOffers(userId)).find(
    (each) => each.deviceId === deviceId && (each.seenAt ?? 0) >= since,
  );
});

export const agentMachineChoice = /* @__PURE__ */ Effect.fnUntraced(function* (
  userId: string,
  asked: {
    readonly machine?: AgentMachineKind | undefined;
    readonly deviceId?: string | undefined;
  },
  runtime: NativeRuntime,
  inRepository: boolean,
): Effect.fn.Return<AgentMachineChoice, StoreFailure | LocalAgentRefused, DatabaseServices> {
  if (asked.machine !== AGENT_MACHINE.DEVICE) return IN_A_SANDBOX;
  const offer = yield* freshOffer(userId, asked.deviceId);

  if (offer === undefined) {
    return yield* new LocalAgentRefused({ reason: LOCAL_AGENT_REFUSAL.MAC_AWAY });
  }

  if (offer.setup !== undefined) {
    return yield* new LocalAgentRefused({ reason: SETUP_REFUSAL[offer.setup] });
  }

  if (!offer.providers.includes(HARNESS_SPEC[runtime].provider)) {
    return yield* new LocalAgentRefused({ reason: MISSING_HARNESS_REFUSAL[runtime] });
  }

  if (inRepository && !(yield* signsInOwnGithub(userId, offer.deviceId))) {
    return yield* new LocalAgentRefused({ reason: LOCAL_AGENT_REFUSAL.GITHUB_SIGN_IN });
  }

  return { machine: AGENT_MACHINE.DEVICE, deviceId: offer.deviceId };
});

export const deviceHarnessRefusal = /* @__PURE__ */ Effect.fnUntraced(function* (
  userId: string,
  deviceId: string,
  runtime: NativeRuntime,
): Effect.fn.Return<LocalAgentRefusal | undefined, StoreFailure, DatabaseServices> {
  const offer = (yield* macOffers(userId)).find((each) => each.deviceId === deviceId);

  if (offer?.providers.includes(HARNESS_SPEC[runtime].provider) === true) return undefined;

  return MISSING_HARNESS_REFUSAL[runtime];
});

const signsInOwnGithub = (userId: string, deviceId: string) =>
  Effect.map(deviceLayout(userId, deviceId), (standing) =>
    Option.exists(standing, (device) =>
      device.capabilities.includes(DEVICE_CAPABILITY.GITHUB_SIGN_IN),
    ),
  );

const byPlace = (a: ProviderKeyRow, b: ProviderKeyRow): number =>
  a.position - b.position || a.createdAt.getTime() - b.createdAt.getTime();

const keysOf = (provider: ModelProvider, rows: AccountKeyRows): readonly ProviderKeyRow[] =>
  rows
    .filter((row) => row.kind === PROVIDER_KEY_KIND.API_KEY && row.provider === provider)
    .toSorted(byPlace);

const payersOf = Effect.fnUntraced(function* (
  userId: string,
  provider: ModelProvider,
): Effect.fn.Return<
  {
    readonly rows: AccountKeyRows;
    readonly plans: readonly ProviderKeyRow[];
    readonly ordered: readonly ProviderKeyRow[];
    readonly environment: HostedEnvironmentValues | undefined;
    readonly now: number;
  },
  StoreFailure,
  DatabaseServices
> {
  const rows = yield* keyRowsOf(userId, undefined);
  const environment = yield* deploymentEnvironment;
  const now = yield* Clock.currentTimeMillis;
  const plans = keptPlans(userId, provider, environment?.providerKeyEncryptionKeys, rows);
  const ordered = [...plans, ...keysOf(provider, rows)].toSorted(byPlace);

  return { rows, plans, ordered, environment, now };
});

function firstPayerRow(
  ordered: readonly ProviderKeyRow[],
  now: number,
  passedOver?: string,
): ProviderKeyRow | undefined {
  return ordered.find((row) => row.id !== passedOver && hasRoom(row, now));
}

export const turnPayerOf = /* @__PURE__ */ Effect.fnUntraced(function* (
  userId: string,
  agentId: string,
  provider: ModelProvider,
): Effect.fn.Return<TurnPayer, StoreFailure, DatabaseServices> {
  const { rows, plans, ordered, environment, now } = yield* payersOf(userId, provider);
  const first = firstPayerRow(ordered, now) ?? keysOf(provider, rows)[0];

  let chosen: TurnPayer =
    first?.kind === PROVIDER_KEY_KIND.API_KEY
      ? { payer: AGENT_PAYER.API_KEY, subscriptionId: first.id }
      : { payer: planPayerOfHarness(harnessOfProvider(provider)), subscriptionId: first?.id };

  if (first === undefined) {
    chosen = (yield* keepsApiKey(userId, provider, rows, environment))
      ? { payer: AGENT_PAYER.API_KEY, subscriptionId: undefined }
      : {
          payer: planPayerOfHarness(harnessOfProvider(provider)),
          subscriptionId: soonestReset(plans, now)?.id,
        };
  }

  yield* recordAgentPayer(userId, agentId, chosen.payer, chosen.subscriptionId ?? null);

  return chosen;
});

export const launchPayerOf = /* @__PURE__ */ Effect.fnUntraced(function* (
  userId: string,
  agent: Pick<Agent, "id" | "machine">,
  provider: ModelProvider,
): Effect.fn.Return<TurnPayer, StoreFailure, DatabaseServices> {
  if (agent.machine !== AGENT_MACHINE.DEVICE) return yield* turnPayerOf(userId, agent.id, provider);
  yield* recordAgentPayer(userId, agent.id, AGENT_PAYER.MAC_SIGN_IN, null);

  return { payer: AGENT_PAYER.MAC_SIGN_IN, subscriptionId: undefined };
});

function payerNameOf(provider: ModelProvider, rows: AccountKeyRows, row: ProviderKeyRow): string {
  if (row.kind === PROVIDER_KEY_KIND.API_KEY) return apiKeyName(row);

  const plans = rows.filter(
    (each) => each.provider === provider && each.kind !== PROVIDER_KEY_KIND.API_KEY,
  );

  const names = planNamesOf(
    provider,
    plans.map((each) => ({
      id: each.id,
      label: each.label ?? undefined,
      email: each.accountEmail ?? undefined,
      addedAt: each.createdAt.getTime(),
    })),
  );

  return names.get(row.id) ?? PLAN_NAME[provider];
}

export const roomAfterLimit = /* @__PURE__ */ Effect.fnUntraced(function* (
  userId: string,
  provider: ModelProvider,
  limitedSubscriptionId: string | undefined,
): Effect.fn.Return<UsageLimitMove | undefined, StoreFailure, DatabaseServices> {
  const { rows, ordered, environment, now } = yield* payersOf(userId, provider);
  const limited = rows.find((row) => row.id === limitedSubscriptionId);
  const from = limited === undefined ? PLAN_NAME[provider] : payerNameOf(provider, rows, limited);
  const next = firstPayerRow(ordered, now, limitedSubscriptionId);

  if (next !== undefined) return { from, to: payerNameOf(provider, rows, next) };

  if (keysOf(provider, rows).length > 0) return undefined;

  if (!(yield* keepsApiKey(userId, provider, rows, environment))) return undefined;

  return { from, to: "API key" };
});

export const soonestResetBeside = /* @__PURE__ */ Effect.fnUntraced(function* (
  userId: string,
  provider: ModelProvider,
  limitedSubscriptionId: string | undefined,
): Effect.fn.Return<number | undefined, StoreFailure, DatabaseServices> {
  const rows = yield* keyRowsOf(userId, undefined);
  const environment = yield* deploymentEnvironment;
  const now = yield* Clock.currentTimeMillis;
  const plans = keptPlans(userId, provider, environment?.providerKeyEncryptionKeys, rows);

  const resets = plans.flatMap((row) => {
    const resetsAt = row.id === limitedSubscriptionId ? undefined : planLimitResetsAt(row, now);

    return resetsAt === undefined ? [] : [resetsAt];
  });

  return resets.length === 0 ? undefined : Math.min(...resets);
});

export const messageCredentialMissing = /* @__PURE__ */ Effect.fnUntraced(function* (
  agent: { readonly userId: string; readonly model: string },
  routing: { readonly payer: AgentPayer | null },
): Effect.fn.Return<ModelProvider | undefined, StoreFailure, DatabaseServices> {
  if (routing.payer !== AGENT_PAYER.API_KEY) return undefined;
  const provider = yield* providerOfModel(agent.model);

  return (yield* unconnectedProviders(agent.userId)).has(provider) ? provider : undefined;
});

export const unconnectedProviders = /* @__PURE__ */ Effect.fnUntraced(function* (
  userId: string,
  read?: AccountKeyRows,
): Effect.fn.Return<ReadonlySet<ModelProvider>, StoreFailure, DatabaseServices> {
  const rows = yield* keyRowsOf(userId, read);
  const missing = new Set<ModelProvider>();

  for (const provider of Object.values(MODEL_PROVIDER)) {
    const paid = yield* providerRuntimeChoice(userId, provider, rows).pipe(
      Effect.as(true),
      Effect.catchTag("AgentCredentialMissing", () => Effect.succeed(false)),
    );

    if (!paid) missing.add(provider);
  }

  return missing;
});

export const PAYER_KIND = {
  SUBSCRIPTION: "subscription",
  API_KEY: "api_key",
} as const;

export type PayerKind = (typeof PAYER_KIND)[keyof typeof PAYER_KIND];

export const providerPayerKinds = /* @__PURE__ */ Effect.fnUntraced(function* (
  userId: string,
  read?: AccountKeyRows,
): Effect.fn.Return<
  ReadonlyMap<ModelProvider, readonly PayerKind[]>,
  StoreFailure,
  DatabaseServices
> {
  const rows = yield* keyRowsOf(userId, read);
  const environment = yield* deploymentEnvironment;
  const ring = environment?.providerKeyEncryptionKeys;
  const kinds = new Map<ModelProvider, readonly PayerKind[]>();

  for (const provider of Object.values(MODEL_PROVIDER)) {
    const plan =
      HARNESS_SPEC[harnessOfProvider(provider)].plan !== undefined &&
      keptPlans(userId, provider, ring, rows).length > 0;

    const key = yield* keepsApiKey(userId, provider, rows, environment);

    kinds.set(provider, [
      ...(plan ? [PAYER_KIND.SUBSCRIPTION] : []),
      ...(key ? [PAYER_KIND.API_KEY] : []),
    ]);
  }

  return kinds;
});

export const markedUnconnected = /* @__PURE__ */ Effect.fnUntraced(function* <
  Model extends { readonly provider: ModelProvider },
>(
  userId: string,
  offered: readonly Model[],
  rows?: AccountKeyRows,
): Effect.fn.Return<readonly Model[], StoreFailure, DatabaseServices> {
  const missing = yield* unconnectedProviders(userId, rows);

  if (missing.size === 0) return offered;

  return offered.map((model) =>
    missing.has(model.provider) ? { ...model, credentialMissing: true } : model,
  );
});

export const accountFastOffer = /* @__PURE__ */ Effect.fnUntraced(function* (
  userId: string,
  read?: AccountKeyRows,
): Effect.fn.Return<AccountFastOffer, StoreFailure, DatabaseServices> {
  const rows = yield* keyRowsOf(userId, read);

  const anthropic = rows.find(
    (row) =>
      row.kind === PROVIDER_KEY_KIND.API_KEY && row.provider === PROVIDER_KEY_PROVIDER.ANTHROPIC,
  )?.fastAccess;

  const ring = (yield* deploymentEnvironment)?.providerKeyEncryptionKeys;
  const plans = keptPlans(userId, MODEL_PROVIDER.OPENAI, ring, rows);

  return { anthropic: anthropic ?? undefined, chatGptPlan: plans.length > 0 };
});
