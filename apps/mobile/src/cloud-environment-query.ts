import type { QueryKey } from "@tanstack/react-query";

const CLOUD_ENVIRONMENT_QUERY = {
  SIZE: "cloud-environment-size",
  VARIABLES: "cloud-environment-variables",
  SETUP: "cloud-environment-setup",
} as const;

export function sandboxSizeKey(accountId: string, workspaceId: string): QueryKey {
  return [CLOUD_ENVIRONMENT_QUERY.SIZE, accountId, workspaceId];
}

export function variablesKey(accountId: string, workspaceId: string): QueryKey {
  return [CLOUD_ENVIRONMENT_QUERY.VARIABLES, accountId, workspaceId];
}

export function cloudSetupKey(accountId: string, workspaceId: string): QueryKey {
  return [CLOUD_ENVIRONMENT_QUERY.SETUP, accountId, workspaceId];
}
