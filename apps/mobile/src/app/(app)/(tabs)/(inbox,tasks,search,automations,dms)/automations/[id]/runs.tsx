import { useLocalSearchParams } from "expo-router";
import { AutomationRunsScreen } from "../../../../../../screens/automation-page-screens.js";

export { ScreenBoundary as ErrorBoundary } from "../../../../../../screen-boundary.js";

export default function AutomationRunsRoute() {
  const { id = "" } = useLocalSearchParams<{ id: string }>();

  return <AutomationRunsScreen automationId={id} />;
}
