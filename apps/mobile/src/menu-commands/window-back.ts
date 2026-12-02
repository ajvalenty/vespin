const ROOT_SLOT = "__root";

const APP_ROUTE = "(app)";

const TABS_ROUTE = "(tabs)";

export type NavigatorState = {
  readonly index?: number;
  readonly routes: readonly NavigatorRoute[];
};

type NavigatorRoute = { readonly name: string; readonly state?: NavigatorState };

function focusedRoute(state: NavigatorState | undefined): NavigatorRoute | undefined {
  return state?.routes[state.index ?? 0];
}

export function tabsInFront(root: NavigatorState | undefined): NavigatorRoute | undefined {
  const slot = focusedRoute(root);
  const top = slot?.name === ROOT_SLOT ? focusedRoute(slot.state) : slot;
  const front = top?.name === APP_ROUTE ? focusedRoute(top.state) : top;

  return front?.name === TABS_ROUTE ? front : undefined;
}

export function tabStackBacks(tabs: NavigatorRoute): boolean {
  const stack = focusedRoute(tabs.state)?.state;

  return (stack?.index ?? 0) > 0;
}
