import { queryBuilder } from "@repo/database/core/query";
import { workspaceReachableBy } from "@repo/database/models/workspace-store";
import { member, user } from "@repo/database/schemas/auth";
import { TOPIC } from "@repo/database/sync/notification";
import {
  agentSync,
  automationSync,
  descriptionRevisionSync,
  inboxItemSync,
  memberSync,
  taskSync,
  userSync,
} from "@repo/database/sync/tables";
import { WORKSPACE_MEMBERS_READ } from "@repo/features/workspace-live";
import { and, eq } from "drizzle-orm";
import { formerOf } from "../../accounts/workspace-members.js";
import { bindLiveRead, liveRowsStatement } from "../live-read-binding.js";
import { admitWorkspaceMember } from "./workspace-member.js";

export const workspaceMembersRead = bindLiveRead(WORKSPACE_MEMBERS_READ, {
  reads: [
    memberSync,
    userSync,
    taskSync,
    agentSync,
    automationSync,
    descriptionRevisionSync,
    inboxItemSync,
  ],
  topics: ({ workspaceId }) => [[TOPIC.WORKSPACE_PEOPLE, workspaceId]],
  statements: ({ userId, workspaceId }) => {
    const reached = workspaceReachableBy(userId, workspaceId);

    return {
      members: liveRowsStatement(
        WORKSPACE_MEMBERS_READ.parts.members,
        {
          ordered: false,
          columns: {
            userId: user.id,
            name: user.name,
            email: user.email,
            role: member.role,
            image: user.image,
          },
        },
        (selection) =>
          queryBuilder
            .select(selection)
            .from(member)
            .innerJoin(user, eq(user.id, member.userId))
            .where(and(eq(member.organizationId, workspaceId), reached)),
      ),
      former: liveRowsStatement(
        WORKSPACE_MEMBERS_READ.parts.former,
        { ordered: false, columns: { userId: user.id, name: user.name, image: user.image } },
        (selection) =>
          queryBuilder
            .select(selection)
            .from(user)
            .where(and(formerOf(workspaceId), reached)),
      ),
    };
  },
  admit: admitWorkspaceMember,
});
