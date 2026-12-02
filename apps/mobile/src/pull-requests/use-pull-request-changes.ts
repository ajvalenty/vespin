import { signedInAccountId } from "@repo/credentials/snapshot";
import type { AgentChangedFile } from "@repo/features/agent-wire";
import type { RepositoryChangesAnswerView } from "@repo/features/pull-request-view";
import { ACT_KIND } from "@repo/host/acts";
import { useQuery } from "@tanstack/react-query";
import { appStateQuery } from "../host/app-state-query.js";
import { useHostActs } from "../host/host-provider.js";
import type { PullRequestKey } from "./use-pull-request.js";

const QUERY_ROOT = "pull-request-changes";

export interface PullRequestChanges {
  readonly files: readonly AgentChangedFile[] | undefined;
  readonly truncated: boolean;
  readonly url: string | undefined;
  readonly failed: boolean;
  readonly refresh: () => Promise<void>;
}

class ChangesUnread extends Error {}

function landedOf(answer: RepositoryChangesAnswerView) {
  if ("failure" in answer) throw new ChangesUnread();

  const { pullRequest } = answer;

  return pullRequest === null
    ? { files: [], truncated: false, url: undefined }
    : { files: pullRequest.files, truncated: pullRequest.truncated, url: pullRequest.url };
}

export function usePullRequestChanges(key: PullRequestKey): PullRequestChanges {
  const acts = useHostActs();

  const { data: accountId } = useQuery({
    ...appStateQuery,
    select: (state) => signedInAccountId(state.account),
  });

  const read = useQuery({
    queryKey: [QUERY_ROOT, accountId, key.repository.toLowerCase(), key.number],
    queryFn: () => acts[ACT_KIND.PULL_REQUESTS_CHANGES](key).then(landedOf),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });

  return {
    files: read.data?.files,
    truncated: read.data?.truncated ?? false,
    url: read.data?.url,
    failed: read.isError,
    refresh: async () => {
      await read.refetch();
    },
  };
}
