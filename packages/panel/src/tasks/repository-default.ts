import { workspaceReaches } from "@repo/features/tasks-model";
import type { Workspace } from "@repo/features/workspace-wire";
import { useState } from "react";
import type { RepositoryChooser } from "./repository-chip.js";

const NONE_DROPPED: readonly string[] = [];

function sameRepository(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export interface RepositoryDefault {
  readonly repository: string | null;
  readonly chosen: string | null | undefined;
  readonly judged: boolean;
  readonly choose: (repository: string | null) => void;
  readonly drop: (repository: string) => void;
  readonly onListed: (listed: readonly string[]) => void;
}

export function useRepositoryDefault(
  repositories: RepositoryChooser,
  workspace: Pick<Workspace, "github"> | undefined,
  preset: string | null | undefined,
  kept?: string | undefined,
): RepositoryDefault {
  const [chosen, setChosen] = useState<string | null | undefined>(preset);
  const [listed, setListed] = useState<readonly string[] | undefined>(undefined);
  const [dropped, setDropped] = useState<readonly string[]>(NONE_DROPPED);
  const [scope, setScope] = useState(repositories.scope);

  if (repositories.scope !== scope) {
    setListed(undefined);

    if (scope !== undefined) {
      setChosen(undefined);
      setDropped(NONE_DROPPED);
    }

    setScope(repositories.scope);
  }

  const isListed = (name: string) =>
    listed === undefined || listed.some((each) => sameRepository(each, name));

  const standing = (name: string) => !dropped.some((each) => sameRepository(each, name));

  const drafted = kept !== undefined && standing(kept) ? kept : undefined;

  const fallback =
    drafted ??
    repositories.recent.find((each) => standing(each) && isListed(each)) ??
    listed?.find(standing) ??
    null;

  const candidate = chosen === undefined ? fallback : chosen;
  const judged = repositories.scope !== undefined && repositories.scope === scope;

  const unlisted = [candidate, ...repositories.recent].filter(
    (each): each is string => each !== null && standing(each) && !isListed(each),
  );

  if (judged && unlisted.length > 0) {
    setDropped([...dropped, ...unlisted]);

    if (chosen !== undefined && chosen !== null) setChosen(undefined);
  }

  const repository =
    candidate !== null &&
    (!isListed(candidate) ||
      (listed === undefined && workspace !== undefined && !workspaceReaches(workspace, candidate)))
      ? null
      : candidate;

  return {
    repository,
    chosen,
    judged,
    choose: setChosen,
    drop: (name: string) => {
      setDropped((was) => (was.some((each) => sameRepository(each, name)) ? was : [...was, name]));
      setChosen(undefined);
    },
    onListed: setListed,
  };
}
