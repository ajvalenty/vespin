import { AGENT_STATUS, type AgentSummary } from "./agent-wire.js";
import { type ManagedAgent, managerOfAgent } from "./manager-of-agent.js";
import { agentLastMovedAt } from "./task-agents-model.js";
import type { TaskSummary } from "./task-wire.js";
import { isManager } from "./workspace-managers-model.js";

export type GroupedAgent = ManagedAgent &
  Pick<
    AgentSummary,
    "id" | "kind" | "status" | "archivedAt" | "pendingApprovals" | "createdAt" | "runStartedAt"
  > & { readonly settledAt?: number };

export interface AgentHolds {
  readonly unread: (agent: GroupedAgent) => boolean;
  readonly waiting: ReadonlySet<string>;
  readonly pullRequestOpen: ReadonlySet<string>;
  readonly shown: string | undefined;
}

export interface SidebarAgentGroups<Agent> {
  readonly byManager: ReadonlyMap<string, readonly Agent[]>;
  readonly other: readonly Agent[];
}

const WORKING: ReadonlySet<string> = new Set([AGENT_STATUS.STARTING, AGENT_STATUS.RUNNING]);

const NONE: readonly never[] = [];

function newestMovedFirst(a: GroupedAgent, b: GroupedAgent): number {
  return agentLastMovedAt(b) - agentLastMovedAt(a) || a.id.localeCompare(b.id);
}

function agentStandsOpen(agent: GroupedAgent, holds: AgentHolds): boolean {
  if (agent.archivedAt !== undefined) return false;

  return (
    WORKING.has(agent.status) ||
    (agent.pendingApprovals?.length ?? 0) > 0 ||
    holds.waiting.has(agent.id) ||
    holds.pullRequestOpen.has(agent.id) ||
    holds.shown === agent.id ||
    holds.unread(agent)
  );
}

export function sidebarAgentGroups<Agent extends GroupedAgent>(input: {
  readonly agents: readonly Agent[];
  readonly managerIds: ReadonlySet<string>;
  readonly taskById: ReadonlyMap<string, Pick<TaskSummary, "manager">>;
  readonly holds: AgentHolds;
  readonly apart: ReadonlySet<string>;
}): SidebarAgentGroups<Agent> {
  const { managerIds, taskById, holds, apart } = input;
  const byManager = new Map<string, Agent[]>();
  const other: Agent[] = [];

  for (const agent of input.agents) {
    if (isManager(agent) || apart.has(agent.id) || !agentStandsOpen(agent, holds)) continue;
    const managerId = managerOfAgent(agent, taskById, managerIds);

    if (managerId === undefined || !managerIds.has(managerId)) {
      other.push(agent);
      continue;
    }

    const group = byManager.get(managerId);

    if (group === undefined) byManager.set(managerId, [agent]);
    else group.push(agent);
  }

  for (const group of byManager.values()) group.sort(newestMovedFirst);

  return { byManager, other: other.length === 0 ? NONE : other.sort(newestMovedFirst) };
}
