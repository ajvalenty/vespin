import { FAILURE_SURFACE } from "@repo/features/shown-failure";
import { ACT_KIND } from "@repo/host/acts";
import type { ComputerUseStatus } from "@repo/host/contract";
import { AccessibilityIcon, ScreenRecordingIcon } from "@repo/ui";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actFailureWords, askAct } from "../act.js";
import { pressMutation } from "../act-mutations.js";
import { refusalShown } from "../failure-report.js";
import { QUERY_ROOT } from "../query-keys.js";
import { useForwardOnGrant, useGrantFlow } from "./forward-on-grant.js";
import { PERMISSION_STANDING, PermissionRow } from "./permission-row.js";
import type { SettingRefusal } from "./row-write.js";

const computerUseStatusQuery = queryOptions({
  queryKey: [QUERY_ROOT.COMPUTER_USE_STATUS],
  queryFn: () => askAct(ACT_KIND.COMPUTER_USE_STATUS, {}),
  refetchInterval: 1000,
});

const COMPUTER_USE_GRANTS = [
  {
    key: "screenRecording",
    icon: ScreenRecordingIcon,
    label: "Screen Recording",
    purpose: "To let agents see the windows of the apps you allow.",
  },
  {
    key: "accessibility",
    icon: AccessibilityIcon,
    label: "Accessibility",
    purpose: "To let agents click and type in the apps you allow.",
  },
] as const satisfies readonly {
  key: keyof ComputerUseStatus["permissions"];
  icon: () => React.JSX.Element;
  label: string;
  purpose: string;
}[];

export function ComputerUsePermissionRows(): React.JSX.Element | null {
  const queries = useQueryClient();
  const flow = useGrantFlow();

  const status = useQuery({ ...computerUseStatusQuery, refetchIntervalInBackground: flow.open });

  const asking = useMutation({
    mutationFn: () => askAct(ACT_KIND.COMPUTER_USE_ASK_PERMISSIONS, {}),
    onSettled: () => queries.invalidateQueries({ queryKey: computerUseStatusQuery.queryKey }),
  });

  const { mutate: openScreenRecordingSettings } = useMutation(
    pressMutation(ACT_KIND.SCREEN_RECORDING_OPEN_SETTINGS),
  );

  const { mutate: openAccessibilitySettings } = useMutation(
    pressMutation(ACT_KIND.ACCESSIBILITY_OPEN_SETTINGS),
  );

  const openSettings = {
    screenRecording: () => openScreenRecordingSettings(),
    accessibility: () => openAccessibilitySettings(),
  } as const satisfies Record<(typeof COMPUTER_USE_GRANTS)[number]["key"], () => void>;

  const askRefused: SettingRefusal | undefined =
    asking.error === null
      ? undefined
      : { words: actFailureWords(asking.error), cause: asking.error };

  const permissions = status.data?.permissions;

  useForwardOnGrant(
    flow,
    COMPUTER_USE_GRANTS.map((grant) => permissions?.[grant.key] ?? true),
  );

  if (permissions === undefined) return null;
  const firstMissing = COMPUTER_USE_GRANTS.find((grant) => !permissions[grant.key]);
  const missing = firstMissing !== undefined;

  return (
    <>
      {COMPUTER_USE_GRANTS.map((grant) => (
        <PermissionRow
          key={grant.key}
          icon={<grant.icon />}
          label={grant.label}
          standing={permissions[grant.key] ? PERMISSION_STANDING.ALLOWED : PERMISSION_STANDING.ASK}
          purpose={grant.purpose}
          error={
            firstMissing === grant
              ? refusalShown(askRefused, FAILURE_SURFACE.COMPUTER_USE_PERMISSIONS)
              : undefined
          }
          onOpenSettings={flow.sent(openSettings[grant.key], missing)}
          onAllow={flow.sent(
            () =>
              asking.mutateAsync().then(
                () => undefined,
                () => undefined,
              ),
            missing,
          )}
        />
      ))}
    </>
  );
}
