import { BILLING_USAGE_KIND, type BillingStatusAnswer } from "@repo/features/billing-wire";
import { FAILURE_SURFACE } from "@repo/features/shown-failure";
import { readingWords } from "@repo/features/words";
import type { Workspace } from "@repo/features/workspace-wire";
import { ACT_KIND } from "@repo/host/acts";
import {
  BUTTON_VARIANT,
  Button,
  SETTINGS_ROW_STATE,
  SETTINGS_SKELETON_CONTROL,
  SettingsRow,
  type SettingsRowSkeletonLayout,
  SettingsRowStateLine,
  SettingsRowsSkeleton,
  SettingsRowValue,
  SettingsSection,
} from "@repo/ui";
import { rejectionWords, useAsyncAction } from "@repo/ui/use-async-action";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { actMutation } from "../act-mutations.js";
import { billingStatusQuery } from "../billing.js";
import { refusedShown } from "../failure-report.js";
import { ReadFailed, replayMaskedError } from "./marks.js";
import { SECTION, settingsSectionHead } from "./settings-sections.js";

const WORDS = {
  USAGE_CAPTION: "This month in UTC; usage past the included amount is billed at month's end.",
  INCLUDED_LEFT: "Included usage left",
  OWED: "Owed past included usage",
  READING: "billing",
  READ_FAILED: "Billing could not be read.",
  STATUS: "Card",
  SET_UP: "Set up billing",
  SETTING_UP: "Opening",
  MANAGE: "Manage billing",
  MANAGING: "Opening",
  NOT_SET_UP: "Not set up",
  NOT_SET_UP_LINE: "Add one to pay for usage past the included amount.",
  BLOCKED: "Blocked by a failed payment",
  BLOCKED_LINE:
    "An invoice could not be collected, so new cloud agents are held until it is paid. Update the card from Manage billing.",
} as const;

const USAGE_KIND_WORDS = new Map<string, string>([
  [BILLING_USAGE_KIND.SANDBOX_SESSION, "Cloud agents"],
]);

const SETUP_POLL_MS = 5_000;

const SETUP_POLL_LIMIT_MS = 120_000;

const MICRO_USD_PER_USD = 1_000_000;

function dollarsOf(microUsd: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(
    microUsd / MICRO_USD_PER_USD,
  );
}

function usageTotal(status: BillingStatusAnswer): number {
  return status.usage.reduce((sum, each) => sum + each.amountMicroUsd, 0);
}

const ROW_SKELETON: SettingsRowSkeletonLayout = {
  described: false,
  controls: [SETTINGS_SKELETON_CONTROL.BUTTON],
};

function UsageSection({ status }: { status: BillingStatusAnswer }): React.JSX.Element {
  const left = Math.max(0, status.includedMicroUsd - usageTotal(status));

  return (
    <SettingsSection {...settingsSectionHead(SECTION.BILLING_USAGE)} caption={WORDS.USAGE_CAPTION}>
      {status.usage.length === 0 ? (
        <SettingsRow label={USAGE_KIND_WORDS.get(BILLING_USAGE_KIND.SANDBOX_SESSION)}>
          {() => <SettingsRowValue>{dollarsOf(0)}</SettingsRowValue>}
        </SettingsRow>
      ) : (
        status.usage.map((each) => (
          <Fragment key={each.kind}>
            <SettingsRow label={USAGE_KIND_WORDS.get(each.kind) ?? each.kind}>
              {() => <SettingsRowValue>{dollarsOf(each.amountMicroUsd)}</SettingsRowValue>}
            </SettingsRow>
          </Fragment>
        ))
      )}
      <SettingsRow label={WORDS.INCLUDED_LEFT}>
        {() => (
          <SettingsRowValue>
            {dollarsOf(left)} of {dollarsOf(status.includedMicroUsd)}
          </SettingsRowValue>
        )}
      </SettingsRow>
      <SettingsRow label={WORDS.OWED}>
        {() => <SettingsRowValue>{dollarsOf(status.owedMicroUsd)}</SettingsRowValue>}
      </SettingsRow>
    </SettingsSection>
  );
}

function StatusSection({
  workspace,
  status,
  stale,
  onSetupOpened,
}: {
  workspace: Workspace;
  status: BillingStatusAnswer;
  stale: boolean;
  onSetupOpened: () => void;
}): React.JSX.Element {
  const { mutateAsync: sendSetup } = useMutation(actMutation(ACT_KIND.WORKSPACE_BILLING_SETUP));
  const { mutateAsync: sendPortal } = useMutation(actMutation(ACT_KIND.WORKSPACE_BILLING_PORTAL));
  const opening = useAsyncAction(rejectionWords);
  const queryClient = useQueryClient();
  const workspaceId = workspace.id;

  const state = status.blocked
    ? { tone: SETTINGS_ROW_STATE.ATTENTION, name: WORDS.BLOCKED, line: WORDS.BLOCKED_LINE }
    : status.setUp
      ? undefined
      : { tone: SETTINGS_ROW_STATE.PLAIN, name: WORDS.NOT_SET_UP, line: WORDS.NOT_SET_UP_LINE };

  let setupSent = false;

  const press = () =>
    void opening
      .run(async () => {
        const current = stale
          ? await queryClient.fetchQuery({ ...billingStatusQuery(workspaceId), staleTime: 0 })
          : status;

        setupSent = !current.setUp;
        await (current.setUp ? sendPortal({ workspaceId }) : sendSetup({ workspaceId }));
      })
      .then((opened) => {
        if (opened && setupSent) onSetupOpened();
      });

  return (
    <SettingsSection {...settingsSectionHead(SECTION.BILLING_STATUS)}>
      <SettingsRow
        label={WORDS.STATUS}
        description={
          state === undefined ? undefined : (
            <SettingsRowStateLine state={state.tone}>
              {state.name}. {state.line}
            </SettingsRowStateLine>
          )
        }
        error={replayMaskedError(refusedShown(opening.refusal, FAILURE_SURFACE.WORKSPACE_BILLING))}
      >
        {() => (
          <Button
            variant={BUTTON_VARIANT.OUTLINE}
            busy={opening.running}
            busyLabel={status.setUp ? WORDS.MANAGING : WORDS.SETTING_UP}
            onClick={press}
          >
            {status.setUp ? WORDS.MANAGE : WORDS.SET_UP}
          </Button>
        )}
      </SettingsRow>
    </SettingsSection>
  );
}

export function BillingPage({ workspace }: { workspace: Workspace }): React.JSX.Element {
  const [waitingSince, setWaitingSince] = useState<number | undefined>(undefined);

  const billing = useQuery({
    ...billingStatusQuery(workspace.id),
    refetchInterval: (query) =>
      waitingSince !== undefined &&
      Date.now() - waitingSince < SETUP_POLL_LIMIT_MS &&
      query.state.data?.setUp !== true
        ? SETUP_POLL_MS
        : false,
  });

  const status = billing.data;

  if (status === undefined && billing.isError) {
    return (
      <SettingsSection>
        <ReadFailed
          line={WORDS.READ_FAILED}
          surface={FAILURE_SURFACE.WORKSPACE_BILLING_READ}
          error={billing.error}
          onRetry={() => void billing.refetch()}
        />
      </SettingsSection>
    );
  }

  if (status === undefined) {
    return <SettingsRowsSkeleton label={readingWords(WORDS.READING)} rows={[ROW_SKELETON]} />;
  }

  return (
    <Fragment key={workspace.id}>
      <UsageSection status={status} />
      <StatusSection
        workspace={workspace}
        status={status}
        stale={billing.isError}
        onSetupOpened={() => setWaitingSince(Date.now())}
      />
    </Fragment>
  );
}
