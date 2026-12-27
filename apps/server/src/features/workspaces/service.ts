import { randomBytes, randomUUID } from "node:crypto";
import {
  avatarUrlFor,
  InvitationDelivery,
  InvitationStatus,
  ProjectAccessLevel,
  WorkSessionPurpose,
  WorkspaceKind,
  UpdateWorkspaceMemberRequest,
  workspaceCapabilities,
  type CreateWorkspaceRequest,
  type HumanSuggestion,
  type InvitationSummary,
  type InviteWorkspaceMemberRequest,
  type SessionResponse,
  type UpdateWorkspaceRequest,
  type Workspace,
  type WorkspaceCapability,
  type WorkspaceInvitation,
  type WorkspaceInvitationPreview,
  type WorkspaceMember,
} from "@orrery/contract";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { DbTransaction } from "../../platform/db.ts";
import { errorNameAndCode, uniqueConstraintName } from "../../platform/errors.ts";
import type { Logger } from "../../platform/log.ts";
import { lockRows, sortedLockIds } from "../../platform/locks.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { toSessionResponse, type SessionAccount } from "../accounts/index.ts";
import { canResendInvitation, supersedeTargetForPending } from "../invitations/index.ts";
import { renderEmail, type OutgoingMail } from "../settings/index.ts";
import {
  agentApiKeyProjects,
  agentApiKeyRequests,
  agentApiKeys,
  agentKeyEvents,
  agents,
  attachments,
  dispatchTokens,
  humans,
  invitations,
  issueComments,
  issueDependencies,
  issueLinks,
  issues,
  knowledgeEntries,
  notifications,
  projectAccessEvents,
  projectAccessGrants,
  projectActivity,
  projectTransferAuthorizations,
  projects,
  questions,
  reviewAttemptTerminations,
  reviewCheckReports,
  reviewReports,
  runnerCommands,
  runnerDispatches,
  runnerHosts,
  runners,
  runs,
  storedObjects,
  webhookDeliveries,
  webhooks,
  workSessionActivities,
  workSessions,
  workspaceEvents,
  workspaceInvitationGrants,
  workspaceInvitations,
  workspaceMemberships,
  workspaceOwnershipGuards,
  workspaces,
  type WorkspaceEventType,
} from "../../db/schema.ts";

const INVITATION_TTL_SECONDS = 7 * 24 * 60 * 60;

export const UNKNOWN_DELIVERY_GRACE_SECONDS = 10 * 60;

export type WorkspacesErrorKind =
  | "not_signed_in"
  | "workspace_not_found"
  | "not_workspace_owner"
  | "inviter_unverified"
  | "inviter_not_authorized"
  | "invitation_invalid"
  | "invitation_recipient_mismatch"
  | "email_unverified"
  | "invitation_pending"
  | "invitation_not_found"
  | "invitation_not_pending"
  | "invitation_scope_invalid"
  | "already_member"
  | "account_exists"
  | "member_not_found"
  | "last_owner"
  | "workspace_owner_capability"
  | "account_deactivated"
  | "ownerless_workspace"
  | "personal_workspace_cannot_be_renamed"
  | "workspace_has_active_work";

const messages = {
  not_signed_in: "Not signed in.",
  workspace_not_found: "This workspace does not exist.",
  not_workspace_owner: "Only a workspace owner or an authorized delegate can do that.",
  inviter_unverified: "Verify your own email before inviting someone to a workspace.",
  inviter_not_authorized:
    "The person who sent this invitation can no longer invite to this workspace.",
  invitation_invalid: "This workspace invitation is invalid, expired, or already used.",
  invitation_recipient_mismatch: "This invitation was sent to a different email address.",
  email_unverified: "Verify this account's email before accepting the invitation.",
  invitation_pending: "An invitation for this email is already pending in this workspace.",
  invitation_not_found: "This workspace invitation does not exist.",
  invitation_not_pending: "Only a pending or expired invitation can be changed.",
  invitation_scope_invalid:
    "This invitation offers a project that no longer belongs to this workspace.",
  already_member: "This person is already a member of the workspace.",
  account_exists: "This email already has an account. Sign in to accept the invitation.",
  member_not_found: "This person is not a member of the workspace.",
  last_owner: "A workspace must keep at least one owner.",
  workspace_owner_capability: "Workspace owners always hold every capability.",
  account_deactivated: "This account is deactivated and cannot join a workspace.",
  ownerless_workspace:
    "This workspace has no active owner. Ownership recovery must happen before it can accept members.",
  personal_workspace_cannot_be_renamed: "Personal workspaces cannot be renamed.",
  workspace_has_active_work:
    "Cannot delete a workspace while a work session or runner dispatch is active.",
} as const satisfies Record<WorkspacesErrorKind, string>;

export class WorkspacesError extends Error {
  readonly kind: WorkspacesErrorKind;

  constructor(kind: WorkspacesErrorKind) {
    super(messages[kind]);
    this.name = "WorkspacesError";
    this.kind = kind;
  }
}

export type MemberRevocationOptions = { locksHeld?: boolean | undefined };

const openReviewStates = ["pending", "active", "uncertain"] as const;

/**
 * Remove a member only after locking every row their cascade can touch, once,
 * in canonical table order: agent keys -> membership -> project grants ->
 * issues -> runners -> runner hosts -> dispatches -> commands -> tokens -> work
 * sessions. The child helpers then mutate under these locks (`locksHeld`).
 */
async function lockMemberRemovalRows(
  tx: DbTransaction,
  workspaceId: string,
  humanId: string,
): Promise<void> {
  const ownedAgents = tx.select({ id: agents.id }).from(agents).where(eq(agents.humanId, humanId));

  const keys = await tx
    .select({ id: agentApiKeys.id })
    .from(agentApiKeys)
    .where(
      and(
        eq(agentApiKeys.workspaceId, workspaceId),
        isNull(agentApiKeys.revokedAt),
        inArray(agentApiKeys.agentId, ownedAgents),
      ),
    );
  const keyIds = sortedLockIds(keys.map((row) => row.id));
  if (keyIds.length > 0) {
    await lockRows(
      tx,
      tx.select({ id: agentApiKeys.id }).from(agentApiKeys).where(inArray(agentApiKeys.id, keyIds)),
      agentApiKeys,
      { strength: "update" },
    );
  }

  const memberships = await tx
    .select({ id: workspaceMemberships.id })
    .from(workspaceMemberships)
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.humanId, humanId),
      ),
    );
  const membershipIds = sortedLockIds(memberships.map((row) => row.id));
  if (membershipIds.length > 0) {
    await lockRows(
      tx,
      tx
        .select({ id: workspaceMemberships.id })
        .from(workspaceMemberships)
        .where(inArray(workspaceMemberships.id, membershipIds)),
      workspaceMemberships,
      { strength: "update" },
    );
  }

  const grants = await tx
    .select({ id: projectAccessGrants.id, projectId: projectAccessGrants.projectId })
    .from(projectAccessGrants)
    .innerJoin(projects, eq(projects.id, projectAccessGrants.projectId))
    .where(and(eq(projects.workspaceId, workspaceId), eq(projectAccessGrants.humanId, humanId)))
    .orderBy(asc(projectAccessGrants.id));
  const grantIds = sortedLockIds(grants.map((row) => row.id));
  if (grantIds.length > 0) {
    await lockRows(
      tx,
      tx
        .select({ id: projectAccessGrants.id })
        .from(projectAccessGrants)
        .where(inArray(projectAccessGrants.id, grantIds)),
      projectAccessGrants,
      { strength: "update" },
    );
  }
  const grantedProjectIds = sortedLockIds(grants.map((row) => row.projectId));

  const projectReview =
    grantedProjectIds.length === 0
      ? []
      : await tx
          .select({
            id: runnerDispatches.id,
            issueId: runnerDispatches.issueId,
            runnerId: runnerDispatches.runnerId,
            workSessionId: runnerDispatches.workSessionId,
          })
          .from(runnerDispatches)
          .where(
            and(
              inArray(runnerDispatches.projectId, grantedProjectIds),
              eq(runnerDispatches.requestedByHumanId, humanId),
              eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
              inArray(runnerDispatches.state, [...openReviewStates]),
              isNull(runnerDispatches.endedAt),
            ),
          );

  const claims = await tx
    .select({ id: workSessions.id, issueId: workSessions.issueId })
    .from(workSessions)
    .where(
      and(
        eq(workSessions.status, "active"),
        eq(workSessions.workspaceId, workspaceId),
        inArray(workSessions.agentId, ownedAgents),
      ),
    );

  const memberHostDispatches = await tx
    .select({
      id: runnerDispatches.id,
      issueId: runnerDispatches.issueId,
      runnerId: runnerDispatches.runnerId,
      workSessionId: runnerDispatches.workSessionId,
      purpose: runnerDispatches.purpose,
      state: runnerDispatches.state,
    })
    .from(runnerDispatches)
    .innerJoin(runners, eq(runners.id, runnerDispatches.runnerId))
    .innerJoin(runnerHosts, eq(runnerHosts.id, runners.hostId))
    .where(
      and(
        eq(runnerHosts.humanId, humanId),
        eq(runners.workspaceId, workspaceId),
        or(
          inArray(runnerDispatches.state, [...openReviewStates]),
          eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
          sql`exists (select 1 from ${dispatchTokens} dt where dt.dispatch_id = ${runnerDispatches.id} and dt.revoked_at is null)`,
        ),
      ),
    );

  const memberHostTokenRows =
    memberHostDispatches.length === 0
      ? []
      : await tx
          .select({ id: dispatchTokens.id, issueId: dispatchTokens.issueId })
          .from(dispatchTokens)
          .innerJoin(runners, eq(runners.id, dispatchTokens.runnerId))
          .innerJoin(runnerHosts, eq(runnerHosts.id, runners.hostId))
          .where(
            and(
              eq(runnerHosts.humanId, humanId),
              eq(runners.workspaceId, workspaceId),
              isNull(dispatchTokens.revokedAt),
            ),
          );

  const activeRunnerRows = await tx
    .select({ id: runners.id })
    .from(runners)
    .innerJoin(runnerHosts, eq(runners.hostId, runnerHosts.id))
    .where(
      and(
        eq(runners.workspaceId, workspaceId),
        eq(runnerHosts.humanId, humanId),
        isNull(runners.revokedAt),
        isNull(runnerHosts.revokedAt),
      ),
    );
  const activeRunnerIds = sortedLockIds(activeRunnerRows.map((row) => row.id));

  const reviewClaims = claims.map((claim) => ({ ...claim, state: "active" }));
  const reviewSources =
    reviewClaims.length === 0
      ? []
      : await tx
          .select({
            id: runnerDispatches.id,
            issueId: runnerDispatches.issueId,
            runnerId: runnerDispatches.runnerId,
            workSessionId: runnerDispatches.workSessionId,
            state: runnerDispatches.state,
          })
          .from(runnerDispatches)
          .innerJoin(workSessions, eq(workSessions.id, runnerDispatches.workSessionId))
          .where(
            and(
              inArray(
                runnerDispatches.workSessionId,
                reviewClaims.map((claim) => claim.id),
              ),
              eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
            ),
          );

  const runnerRevocationDispatches =
    activeRunnerIds.length === 0
      ? []
      : await tx
          .select({
            id: runnerDispatches.id,
            issueId: runnerDispatches.issueId,
            runnerId: runnerDispatches.runnerId,
            workSessionId: runnerDispatches.workSessionId,
          })
          .from(runnerDispatches)
          .where(
            and(
              inArray(runnerDispatches.runnerId, activeRunnerIds),
              or(
                inArray(runnerDispatches.state, [...openReviewStates]),
                eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
                sql`exists (select 1 from ${dispatchTokens} dt where dt.dispatch_id = ${runnerDispatches.id} and dt.revoked_at is null)`,
              ),
            ),
          );

  const issueIds = sortedLockIds([
    ...projectReview.map((row) => row.issueId),
    ...claims.map((row) => row.issueId),
    ...memberHostDispatches.map((row) => row.issueId),
    ...memberHostTokenRows.map((row) => row.issueId),
    ...reviewSources.map((row) => row.issueId),
    ...runnerRevocationDispatches.map((row) => row.issueId),
  ]);
  if (issueIds.length > 0) {
    await lockRows(
      tx,
      tx.select({ id: issues.id }).from(issues).where(inArray(issues.id, issueIds)),
      issues,
      { strength: "update" },
    );
  }

  const runnerIds = sortedLockIds([
    ...projectReview.map((row) => row.runnerId),
    ...reviewSources.map((row) => row.runnerId),
    ...memberHostDispatches.map((row) => row.runnerId),
    ...activeRunnerIds,
    ...runnerRevocationDispatches.map((row) => row.runnerId),
  ]);
  if (runnerIds.length > 0) {
    await lockRows(
      tx,
      tx.select({ id: runners.id }).from(runners).where(inArray(runners.id, runnerIds)),
      runners,
      { strength: "update" },
    );
  }

  const hostIds = sortedLockIds([
    ...new Set(
      activeRunnerIds.length === 0
        ? []
        : (
            await tx
              .select({ hostId: runners.hostId })
              .from(runners)
              .where(inArray(runners.id, activeRunnerIds))
          ).map((row) => row.hostId),
    ),
  ]);
  if (hostIds.length > 0) {
    await lockRows(
      tx,
      tx.select({ id: runnerHosts.id }).from(runnerHosts).where(inArray(runnerHosts.id, hostIds)),
      runnerHosts,
      { strength: "update" },
    );
  }

  const dispatchIds = sortedLockIds([
    ...projectReview.map((row) => row.id),
    ...reviewSources.map((row) => row.id),
    ...memberHostDispatches.map((row) => row.id),
    ...runnerRevocationDispatches.map((row) => row.id),
  ]);
  if (dispatchIds.length > 0) {
    await lockRows(
      tx,
      tx
        .select({ id: runnerDispatches.id })
        .from(runnerDispatches)
        .where(inArray(runnerDispatches.id, dispatchIds)),
      runnerDispatches,
      { strength: "update" },
    );
  }

  const commands =
    dispatchIds.length === 0
      ? []
      : await tx
          .select({ id: runnerCommands.id })
          .from(runnerCommands)
          .where(inArray(runnerCommands.dispatchId, dispatchIds));
  const commandIds = sortedLockIds(commands.map((row) => row.id));
  if (commandIds.length > 0) {
    await lockRows(
      tx,
      tx
        .select({ id: runnerCommands.id })
        .from(runnerCommands)
        .where(inArray(runnerCommands.id, commandIds)),
      runnerCommands,
      { strength: "update" },
    );
  }

  const tokenRows =
    (dispatchIds.length === 0 && activeRunnerIds.length === 0 && memberHostTokenRows.length === 0
      ? []
      : await tx
          .select({ id: dispatchTokens.id })
          .from(dispatchTokens)
          .where(
            or(
              ...(dispatchIds.length > 0 ? [inArray(dispatchTokens.dispatchId, dispatchIds)] : []),
              ...(activeRunnerIds.length > 0
                ? [inArray(dispatchTokens.runnerId, activeRunnerIds)]
                : []),
              ...(memberHostTokenRows.length > 0
                ? [
                    inArray(
                      dispatchTokens.id,
                      memberHostTokenRows.map((row) => row.id),
                    ),
                  ]
                : []),
            ),
          )) ?? [];
  const tokenIds = sortedLockIds(tokenRows.map((row) => row.id));
  if (tokenIds.length > 0) {
    await lockRows(
      tx,
      tx
        .select({ id: dispatchTokens.id })
        .from(dispatchTokens)
        .where(inArray(dispatchTokens.id, tokenIds)),
      dispatchTokens,
      { strength: "update" },
    );
  }

  const sessionIds = sortedLockIds([
    ...claims.map((row) => row.id),
    ...projectReview.flatMap((row) => (row.workSessionId === null ? [] : [row.workSessionId])),
    ...reviewSources.flatMap((row) => (row.workSessionId === null ? [] : [row.workSessionId])),
    ...runnerRevocationDispatches.flatMap((row) =>
      row.workSessionId === null ? [] : [row.workSessionId],
    ),
  ]);
  if (sessionIds.length > 0) {
    await lockRows(
      tx,
      tx
        .select({ id: workSessions.id })
        .from(workSessions)
        .where(inArray(workSessions.id, sessionIds)),
      workSessions,
      { strength: "update" },
    );
  }
}

function invitationMail(
  workspaceName: string,
  email: string,
  token: string,
  publicUrl: string,
): OutgoingMail {
  const url = `${publicUrl}/workspace-invitation?token=${token}`;
  return {
    to: email,
    subject: "Your Orrery workspace invitation",
    text: [
      `You have been invited to join the workspace "${workspaceName}" on Orrery as ${email}.`,
      "",
      "Follow the link to see the invitation:",
      "",
      url,
      "",
      "If you already have an Orrery account, sign in with this address and accept.",
      "If you are new, choose a password there to create your account, personal workspace, and membership.",
      "",
      "The link is valid for seven days. Opening it changes nothing.",
      "",
      "If you did not expect this invitation, ignore it.",
    ].join("\n"),
    html: renderEmail({
      preheader: `Join "${workspaceName}" on Orrery as ${email}.`,
      heading: `Join "${workspaceName}" on Orrery`,
      paragraphs: [
        `You have been invited to join the "${workspaceName}" workspace as ${email}.`,
        "If you already have an Orrery account, sign in to accept. If you're new, you can create your account from the invitation page.",
      ],
      action: { label: "View invitation", url },
      footnote:
        "This link is valid for 7 days. Opening it changes nothing until you accept. If you did not expect this invitation, ignore this email.",
    }),
  };
}

function requireAccount(account: SessionAccount | null): SessionAccount {
  if (account === null) throw new WorkspacesError("not_signed_in");
  return account;
}

async function recordEvent(
  tx: DbTransaction,
  type: WorkspaceEventType,
  workspaceId: string,
  actorHumanId: string,
  subjectHumanId: string,
) {
  await tx.insert(workspaceEvents).values({
    id: randomUUID(),
    workspaceId,
    type,
    actorHumanId,
    subjectHumanId,
  });
}

async function readSharedWorkspace(
  tx: DbTransaction,
  workspaceId: string,
  missingKind: "workspace_not_found" | "invitation_invalid" = "workspace_not_found",
) {
  const [workspace] = await tx
    .select({
      id: workspaces.id,
      kind: workspaces.kind,
      name: workspaces.name,
      defaultHarness: workspaces.defaultHarness,
      defaultEffort: workspaces.defaultEffort,
      questionDeadlineMinutes: workspaces.questionDeadlineMinutes,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (workspace === undefined || workspace.kind !== WorkspaceKind.enum.shared) {
    throw new WorkspacesError(missingKind);
  }
  return workspace;
}

async function lockOwnershipWrites(tx: DbTransaction) {
  await tx.execute(sql`select lock_workspace_ownership_writes()`);
}

async function lockWorkspaceForMutation(
  tx: DbTransaction,
  workspaceId: string,
  missingKind: "workspace_not_found" | "invitation_invalid" = "workspace_not_found",
) {
  await lockOwnershipWrites(tx);
  const workspace = await readSharedWorkspace(tx, workspaceId, missingKind);
  await tx
    .insert(workspaceOwnershipGuards)
    .values({ workspaceId, version: 0 })
    .onConflictDoUpdate({
      target: workspaceOwnershipGuards.workspaceId,
      set: { version: sql`${workspaceOwnershipGuards.version} + 1` },
    });
  return workspace;
}

interface WorkspaceMembershipRow {
  humanId: string;
  email: string;
  displayName: string | null;
  avatarObjectId: string | null;
  isOwner: boolean;
  canCreateProjects: boolean;
  canInviteMembers: boolean;
  canRemoveMembers: boolean;
  canManageMemberPermissions: boolean;
  emailVerifiedAt: Date | null;
}

async function readMembership(
  tx: DbTransaction,
  workspaceId: string,
  humanId: string,
  missingKind: "workspace_not_found" | "member_not_found" | "inviter_not_authorized",
): Promise<WorkspaceMembershipRow> {
  const [membership] = await tx
    .select({
      humanId: workspaceMemberships.humanId,
      email: humans.email,
      displayName: humans.displayName,
      avatarObjectId: humans.avatarObjectId,
      isOwner: workspaceMemberships.isOwner,
      canCreateProjects: workspaceMemberships.canCreateProjects,
      canInviteMembers: workspaceMemberships.canInviteMembers,
      canRemoveMembers: workspaceMemberships.canRemoveMembers,
      canManageMemberPermissions: workspaceMemberships.canManageMemberPermissions,
      emailVerifiedAt: humans.emailVerifiedAt,
    })
    .from(workspaceMemberships)
    .innerJoin(humans, eq(humans.id, workspaceMemberships.humanId))
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.humanId, humanId),

        isNull(workspaceMemberships.suspendedAt),
      ),
    )
    .limit(1);
  if (membership === undefined) throw new WorkspacesError(missingKind);
  return membership;
}

async function requireOwner(tx: DbTransaction, workspaceId: string, humanId: string) {
  const membership = await readMembership(tx, workspaceId, humanId, "workspace_not_found");
  if (!membership.isOwner) throw new WorkspacesError("not_workspace_owner");
}

async function requireInviter(tx: DbTransaction, workspaceId: string, humanId: string) {
  const inviter = await readMembership(tx, workspaceId, humanId, "workspace_not_found");
  if (!inviter.isOwner && !inviter.canInviteMembers) {
    throw new WorkspacesError("not_workspace_owner");
  }
  return inviter;
}

const capabilityEvents: Record<
  WorkspaceCapability,
  { granted: WorkspaceEventType; revoked: WorkspaceEventType }
> = {
  canCreateProjects: {
    granted: "create_projects_granted",
    revoked: "create_projects_revoked",
  },
  canInviteMembers: { granted: "invite_members_granted", revoked: "invite_members_revoked" },
  canRemoveMembers: { granted: "remove_members_granted", revoked: "remove_members_revoked" },
  canManageMemberPermissions: {
    granted: "manage_member_permissions_granted",
    revoked: "manage_member_permissions_revoked",
  },
};

async function requireProjectManageScope(
  tx: DbTransaction,
  workspaceId: string,
  actor: WorkspaceMembershipRow,
  offered: readonly { projectId: string }[],
  deniedKind: "not_workspace_owner" | "inviter_not_authorized",
) {
  if (actor.isOwner || offered.length === 0) return;
  const ids = [...new Set(offered.map((grant) => grant.projectId))];
  const rows = await tx
    .select({ projectId: projectAccessGrants.projectId })
    .from(projectAccessGrants)
    .innerJoin(projects, eq(projects.id, projectAccessGrants.projectId))
    .where(
      and(
        eq(projectAccessGrants.humanId, actor.humanId),
        eq(projectAccessGrants.level, ProjectAccessLevel.enum.manage),
        eq(projects.workspaceId, workspaceId),
        inArray(projectAccessGrants.projectId, ids),
      ),
    );
  const managed = new Set(rows.map((row) => row.projectId));
  if (ids.some((id) => !managed.has(id))) throw new WorkspacesError(deniedKind);
}

async function requireVerifiedInviter(tx: DbTransaction, humanId: string) {
  const [inviter] = await tx
    .select({ emailVerifiedAt: humans.emailVerifiedAt })
    .from(humans)
    .where(and(eq(humans.id, humanId), isNull(humans.deactivatedAt)))
    .limit(1);
  if (inviter?.emailVerifiedAt == null) {
    throw new WorkspacesError("inviter_unverified");
  }
}

async function requireInviterStillAuthorized(
  tx: DbTransaction,
  workspaceId: string,
  inviterHumanId: string,
  offered: readonly { projectId: string }[],
) {
  const inviter = await readMembership(tx, workspaceId, inviterHumanId, "inviter_not_authorized");
  if (inviter.emailVerifiedAt === null) throw new WorkspacesError("inviter_not_authorized");
  if (!inviter.isOwner && !inviter.canInviteMembers) {
    throw new WorkspacesError("inviter_not_authorized");
  }
  await requireProjectManageScope(tx, workspaceId, inviter, offered, "inviter_not_authorized");
}

async function loadManagedProjectIds(tx: DbTransaction, workspaceId: string, humanId: string) {
  const rows = await tx
    .select({ projectId: projectAccessGrants.projectId })
    .from(projectAccessGrants)
    .innerJoin(projects, eq(projects.id, projectAccessGrants.projectId))
    .where(
      and(
        eq(projectAccessGrants.humanId, humanId),
        eq(projectAccessGrants.level, ProjectAccessLevel.enum.manage),
        eq(projects.workspaceId, workspaceId),
      ),
    );
  return new Set(rows.map((row) => row.projectId));
}

async function inviterStillAuthorized(
  tx: DbTransaction,
  workspaceId: string,
  inviterHumanId: string,
  offered: readonly { projectId: string }[],
) {
  const [inviter] = await tx
    .select({
      isOwner: workspaceMemberships.isOwner,
      canInviteMembers: workspaceMemberships.canInviteMembers,
      emailVerifiedAt: humans.emailVerifiedAt,
    })
    .from(workspaceMemberships)
    .innerJoin(humans, eq(humans.id, workspaceMemberships.humanId))
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(workspaceMemberships.humanId, inviterHumanId),
        isNull(workspaceMemberships.suspendedAt),
      ),
    )
    .limit(1);
  if (
    inviter === undefined ||
    inviter.emailVerifiedAt === null ||
    (!inviter.isOwner && !inviter.canInviteMembers)
  ) {
    return false;
  }

  if (!(await offeredProjectsInWorkspace(tx, workspaceId, offered))) return false;
  if (inviter.isOwner) return true;
  const managed = await loadManagedProjectIds(tx, workspaceId, inviterHumanId);
  return offered.every((grant) => managed.has(grant.projectId));
}

interface WorkspaceSummaryCounts {
  projectCount: number;
  memberCount: number;
  activeAgentCount: number;
}

const zeroWorkspaceSummaryCounts: WorkspaceSummaryCounts = {
  projectCount: 0,
  memberCount: 0,
  activeAgentCount: 0,
};

function visibleProjectFilter(humanId: string) {
  return sql`(
    (${workspaces.kind} = ${WorkspaceKind.enum.personal} and ${workspaces.personalOwnerHumanId} = ${humanId})
    or (${workspaces.kind} = ${WorkspaceKind.enum.shared} and ${workspaceMemberships.isOwner} = true)
    or (${workspaces.kind} = ${WorkspaceKind.enum.shared}
      and ${workspaceMemberships.id} is not null
      and exists (
        select 1 from project_access_grants pag
        where pag.project_id = ${projects.id} and pag.human_id = ${humanId}
      ))
  )`;
}

async function loadWorkspaceSummaryCounts(
  db: PostgresJsDatabase | DbTransaction,
  humanId: string,
  workspaceRows: readonly { id: string; kind: Workspace["kind"] }[],
): Promise<Map<string, WorkspaceSummaryCounts>> {
  const counts = new Map<string, WorkspaceSummaryCounts>();
  const ids = [...new Set(workspaceRows.map((row) => row.id))];
  if (ids.length === 0) return counts;
  for (const row of workspaceRows) {
    counts.set(row.id, {
      ...zeroWorkspaceSummaryCounts,
      memberCount: row.kind === WorkspaceKind.enum.personal ? 1 : 0,
    });
  }

  const sharedIds = workspaceRows
    .filter((row) => row.kind === WorkspaceKind.enum.shared)
    .map((row) => row.id);
  if (sharedIds.length > 0) {
    const memberRows = await db
      .select({
        workspaceId: workspaceMemberships.workspaceId,
        count: sql<number>`count(*)::int`,
      })
      .from(workspaceMemberships)
      .innerJoin(humans, eq(humans.id, workspaceMemberships.humanId))
      .where(
        and(
          inArray(workspaceMemberships.workspaceId, sharedIds),
          isNull(workspaceMemberships.suspendedAt),
          isNull(humans.deactivatedAt),
        ),
      )
      .groupBy(workspaceMemberships.workspaceId);
    for (const row of memberRows) {
      const entry = counts.get(row.workspaceId);
      if (entry !== undefined) entry.memberCount = row.count;
    }
  }

  const projectRows = await db
    .select({
      workspaceId: projects.workspaceId,
      count: sql<number>`count(*)::int`,
    })
    .from(projects)
    .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .leftJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, workspaces.id),
        eq(workspaceMemberships.humanId, humanId),
        isNull(workspaceMemberships.suspendedAt),
      ),
    )
    .where(
      and(
        inArray(projects.workspaceId, ids),
        isNull(projects.deletedAt),
        visibleProjectFilter(humanId),
      ),
    )
    .groupBy(projects.workspaceId);
  for (const row of projectRows) {
    const entry = counts.get(row.workspaceId);
    if (entry !== undefined) entry.projectCount = row.count;
  }

  const sessionRows = await db
    .select({
      workspaceId: projects.workspaceId,
      count: sql<number>`count(*)::int`,
    })
    .from(workSessions)
    .innerJoin(issues, eq(issues.id, workSessions.issueId))
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .innerJoin(workspaces, eq(workspaces.id, projects.workspaceId))
    .leftJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, workspaces.id),
        eq(workspaceMemberships.humanId, humanId),
        isNull(workspaceMemberships.suspendedAt),
      ),
    )
    .where(
      and(
        inArray(projects.workspaceId, ids),
        isNull(projects.deletedAt),
        isNull(issues.deletedAt),
        eq(workSessions.status, "active"),
        gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
        visibleProjectFilter(humanId),
      ),
    )
    .groupBy(projects.workspaceId);
  for (const row of sessionRows) {
    const entry = counts.get(row.workspaceId);
    if (entry !== undefined) entry.activeAgentCount = row.count;
  }

  return counts;
}

async function loadPreviewWorkspaceCounts(
  db: PostgresJsDatabase,
  workspaceId: string,
): Promise<WorkspaceSummaryCounts> {
  const [row] = await db
    .select({
      projectCount: sql<number>`(
        select count(*)::int
        from projects p
        where p.workspace_id = ${workspaceId} and p.deleted_at is null
      )`,
      memberCount: sql<number>`(
        select count(*)::int
        from workspace_memberships wm
        join humans h on h.id = wm.human_id
        where wm.workspace_id = ${workspaceId}
          and wm.suspended_at is null
          and h.deactivated_at is null
      )`,
      activeAgentCount: sql<number>`(
        select count(*)::int
        from work_sessions ws
        join issues i on i.id = ws.issue_id
        join projects p on p.id = i.project_id
        where p.workspace_id = ${workspaceId}
          and p.deleted_at is null
          and i.deleted_at is null
          and ws.status = 'active'
          and ws.lease_expires_at > statement_timestamp()
      )`,
    })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (row === undefined) return zeroWorkspaceSummaryCounts;
  return {
    projectCount: row.projectCount,
    memberCount: row.memberCount,
    activeAgentCount: row.activeAgentCount,
  };
}

function toWorkspace(
  row: {
    id: string;
    kind: Workspace["kind"];
    name: string;
    defaultHarness: string | null;
    defaultEffort: string | null;
    questionDeadlineMinutes: number;
    membershipIsOwner: boolean | null;
    membershipCanCreateProjects: boolean | null;
    membershipCanInviteMembers: boolean | null;
    membershipCanRemoveMembers: boolean | null;
    membershipCanManageMemberPermissions: boolean | null;
  },
  counts: WorkspaceSummaryCounts,
): Workspace {
  const isOwner = row.kind === WorkspaceKind.enum.personal || row.membershipIsOwner === true;
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    isOwner,
    canCreateProjects: isOwner || row.membershipCanCreateProjects === true,
    canInviteMembers: isOwner || row.membershipCanInviteMembers === true,
    canRemoveMembers: isOwner || row.membershipCanRemoveMembers === true,
    canManageMemberPermissions: isOwner || row.membershipCanManageMemberPermissions === true,
    defaultHarness: row.defaultHarness,
    defaultEffort: row.defaultEffort,
    questionDeadlineMinutes: row.questionDeadlineMinutes,
    projectCount: counts.projectCount,
    memberCount: counts.memberCount,
    activeAgentCount: counts.activeAgentCount,
  };
}

function toMember(row: WorkspaceMembershipRow): WorkspaceMember {
  return {
    humanId: row.humanId,
    email: row.email,
    displayName: row.displayName,
    avatarUrl: row.avatarObjectId === null ? null : avatarUrlFor(row.humanId, row.avatarObjectId),
    isOwner: row.isOwner,
    canCreateProjects: row.isOwner || row.canCreateProjects,
    canInviteMembers: row.isOwner || row.canInviteMembers,
    canRemoveMembers: row.isOwner || row.canRemoveMembers,
    canManageMemberPermissions: row.isOwner || row.canManageMemberPermissions,
  };
}

interface OfferedProjectGrant {
  projectId: string;
  projectName: string | null;
  level: ProjectAccessLevel;
}

const summarySelection = {
  id: workspaceInvitations.id,
  workspaceId: workspaceInvitations.workspaceId,
  workspaceName: workspaces.name,
  email: workspaceInvitations.email,
  status: workspaceInvitations.status,
  invitedByHumanId: workspaceInvitations.invitedByHumanId,
  invitedByEmail: humans.email,
  createdAt: workspaceInvitations.createdAt,
  expiresAt: workspaceInvitations.expiresAt,
  acceptedAt: workspaceInvitations.acceptedAt,
  declinedAt: workspaceInvitations.declinedAt,
  expiredAt: workspaceInvitations.expiredAt,
  revokedAt: workspaceInvitations.revokedAt,
  deliveryStatus: workspaceInvitations.deliveryStatus,
  deliveryAttemptedAt: workspaceInvitations.deliveryAttemptedAt,
} as const;

interface WorkspaceSummaryRow {
  id: string;
  workspaceId: string;
  workspaceName: string;
  email: string;
  status: InvitationStatus;
  invitedByHumanId: string;
  invitedByEmail: string;
  createdAt: Date;
  expiresAt: Date;
  acceptedAt: Date | null;
  declinedAt: Date | null;
  expiredAt: Date | null;
  revokedAt: Date | null;
  deliveryStatus: InvitationDelivery | null;
  deliveryAttemptedAt: Date | null;
}

async function loadOfferedProjectGrants(
  db: PostgresJsDatabase | DbTransaction,
  workspaceId: string,
  invitationIds: readonly string[],
): Promise<Map<string, OfferedProjectGrant[]>> {
  const byInvitation = new Map<string, OfferedProjectGrant[]>();
  if (invitationIds.length === 0) return byInvitation;
  const rows = await db
    .select({
      invitationId: workspaceInvitationGrants.invitationId,
      projectId: workspaceInvitationGrants.projectId,
      projectName: projects.name,
      level: workspaceInvitationGrants.level,
    })
    .from(workspaceInvitationGrants)
    .leftJoin(
      projects,
      and(
        eq(projects.id, workspaceInvitationGrants.projectId),
        eq(projects.workspaceId, workspaceId),
      ),
    )
    .where(
      and(
        inArray(workspaceInvitationGrants.invitationId, [...invitationIds]),
        isNull(projects.deletedAt),
      ),
    );
  for (const row of rows) {
    const grants = byInvitation.get(row.invitationId) ?? [];
    grants.push({
      projectId: row.projectId,
      projectName: row.projectName,
      level: ProjectAccessLevel.parse(row.level),
    });
    byInvitation.set(row.invitationId, grants);
  }
  return byInvitation;
}

function toWorkspaceSummary(
  row: WorkspaceSummaryRow,
  projectGrants: readonly OfferedProjectGrant[],
): InvitationSummary {
  return {
    id: row.id,
    email: row.email,
    status: row.status,
    target: { kind: "workspace", id: row.workspaceId, name: row.workspaceName },
    grants: [
      {
        kind: "workspace_membership",
        workspaceId: row.workspaceId,
        role: "member",
      },
      ...projectGrants.map((grant) => ({
        kind: "project_access" as const,
        projectId: grant.projectId,
        projectName: grant.projectName,
        level: grant.level,
      })),
    ],
    invitedBy: { humanId: row.invitedByHumanId, email: row.invitedByEmail },
    delivery: {
      status: row.deliveryStatus,
      attemptedAt: row.deliveryAttemptedAt?.toISOString() ?? null,
    },
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    acceptedAt: row.acceptedAt?.toISOString() ?? null,
    declinedAt: row.declinedAt?.toISOString() ?? null,
    expiredAt: row.expiredAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

async function readWorkspaceInvitationSummary(
  db: PostgresJsDatabase,
  workspaceId: string,
  invitationId: string,
): Promise<InvitationSummary> {
  const [row] = await db
    .select(summarySelection)
    .from(workspaceInvitations)
    .innerJoin(workspaces, eq(workspaces.id, workspaceInvitations.workspaceId))
    .innerJoin(humans, eq(humans.id, workspaceInvitations.invitedByHumanId))
    .where(
      and(
        eq(workspaceInvitations.workspaceId, workspaceId),
        eq(workspaceInvitations.id, invitationId),
      ),
    )
    .limit(1);
  if (row === undefined) throw new WorkspacesError("invitation_not_found");
  const grants = await loadOfferedProjectGrants(db, workspaceId, [invitationId]);
  return toWorkspaceSummary(row, grants.get(invitationId) ?? []);
}

async function offeredProjectsInWorkspace(
  tx: DbTransaction,
  workspaceId: string,
  offered: readonly { projectId: string }[],
): Promise<boolean> {
  const ids = [...new Set(offered.map((grant) => grant.projectId))];
  if (ids.length === 0) return true;
  const rows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.workspaceId, workspaceId),
        inArray(projects.id, ids),
        isNull(projects.deletedAt),
      ),
    );
  return rows.length === ids.length;
}

async function requireOfferedProjectsInWorkspace(
  tx: DbTransaction,
  workspaceId: string,
  offered: readonly { projectId: string }[],
) {
  if (!(await offeredProjectsInWorkspace(tx, workspaceId, offered))) {
    throw new WorkspacesError("invitation_scope_invalid");
  }
}

export interface WorkspacesDeps {
  db: PostgresJsDatabase;

  publicUrl: string;

  createInvitedHuman: (
    input: { email: string; password: string },
    tx: DbTransaction,
  ) => Promise<{ humanId: string; handle: string }>;
  markEmailVerified: (humanId: string, tx: DbTransaction) => Promise<void>;

  deliver: (mail: OutgoingMail) => Promise<void>;

  revokeMemberProjectAccess: (
    tx: DbTransaction,
    workspaceId: string,
    humanId: string,
    actorHumanId: string,
    options?: MemberRevocationOptions,
  ) => Promise<void>;

  revokeMemberWorkspaceKeys: (
    tx: DbTransaction,
    workspaceId: string,
    humanId: string,
    actorHumanId: string,
    options?: MemberRevocationOptions,
  ) => Promise<void>;

  releaseMemberWorkSessions: (
    tx: DbTransaction,
    workspaceId: string,
    humanId: string,
    options?: MemberRevocationOptions,
  ) => Promise<void>;

  /** Revoke only the member's workspace-bound runners; never their host. */
  revokeMemberWorkspaceRunners?: (
    tx: DbTransaction,
    workspaceId: string,
    humanId: string,
    options?: MemberRevocationOptions,
  ) => Promise<number>;

  applyInvitationGrants: (
    tx: DbTransaction,
    workspaceId: string,
    humanId: string,
    grantedByHumanId: string,
    offered: readonly { projectId: string; level: ProjectAccessLevel }[],
  ) => Promise<string[]>;
  log?: Logger;
}

export interface WorkspacesService {
  list(account: SessionAccount | null): Promise<Workspace[]>;
  get(account: SessionAccount | null, workspaceId: string): Promise<Workspace>;
  members(account: SessionAccount | null, workspaceId: string): Promise<WorkspaceMember[]>;
  suggestHumans(
    account: SessionAccount | null,
    workspaceId: string,
    query: string,
  ): Promise<HumanSuggestion[]>;
  create(account: SessionAccount | null, input: CreateWorkspaceRequest): Promise<Workspace>;
  update(
    account: SessionAccount | null,
    workspaceId: string,
    input: UpdateWorkspaceRequest,
  ): Promise<Workspace>;
  invite(
    account: SessionAccount | null,
    workspaceId: string,
    input: InviteWorkspaceMemberRequest,
  ): Promise<WorkspaceInvitation>;
  invitations(account: SessionAccount | null, workspaceId: string): Promise<InvitationSummary[]>;
  resendInvitation(
    account: SessionAccount | null,
    workspaceId: string,
    invitationId: string,
  ): Promise<InvitationSummary>;
  revokeInvitation(
    account: SessionAccount | null,
    workspaceId: string,
    invitationId: string,
  ): Promise<InvitationSummary>;
  declineInvitation(input: { token: string }): Promise<void>;
  previewInvitation(token: string): Promise<WorkspaceInvitationPreview>;
  acceptInvitation(account: SessionAccount | null, token: string): Promise<Workspace>;
  registerThroughInvitation(input: { token: string; password: string }): Promise<SessionResponse>;
  appointOwner(
    account: SessionAccount | null,
    workspaceId: string,
    humanId: string,
  ): Promise<WorkspaceMember>;
  updateMemberCapability(
    account: SessionAccount | null,
    workspaceId: string,
    humanId: string,
    input: UpdateWorkspaceMemberRequest,
  ): Promise<WorkspaceMember>;
  removeMember(account: SessionAccount | null, workspaceId: string, humanId: string): Promise<void>;

  leaveWorkspace(account: SessionAccount | null, workspaceId: string): Promise<void>;

  deleteWorkspace(account: SessionAccount | null, workspaceId: string): Promise<void>;
}

async function recordDelivery(db: PostgresJsDatabase, id: string, delivery: InvitationDelivery) {
  // Delivery is itself a one-shot lifecycle (unknown -> sent | failed): only
  // the first recording may stamp it, never sent -> failed or failed -> sent.
  await db
    .update(workspaceInvitations)
    .set({ deliveryStatus: delivery, deliveryAttemptedAt: sql`statement_timestamp()` })
    .where(
      and(
        eq(workspaceInvitations.id, id),
        eq(workspaceInvitations.status, InvitationStatus.enum.pending),
        isNull(workspaceInvitations.deliveryStatus),
      ),
    );
}

async function deliverWorkspaceInvitation(
  db: PostgresJsDatabase,
  deliver: (mail: OutgoingMail) => Promise<void>,
  log: Logger | undefined,
  input: {
    id: string;
    workspaceName: string;
    email: string;
    token: string;
    publicUrl: string;
  },
) {
  try {
    await deliver(invitationMail(input.workspaceName, input.email, input.token, input.publicUrl));
  } catch (error) {
    try {
      await recordDelivery(db, input.id, InvitationDelivery.enum.failed);
    } catch (recordingError) {
      log?.warn(
        "failed workspace invitation delivery recording failed",
        errorNameAndCode(recordingError),
      );
    }
    throw error;
  }
  await recordDelivery(db, input.id, InvitationDelivery.enum.sent);
}

async function redeemWorkspaceInvitation(tx: DbTransaction, token: string) {
  const [located] = await tx
    .select({ workspaceId: workspaceInvitations.workspaceId })
    .from(workspaceInvitations)
    .where(eq(workspaceInvitations.tokenHash, tokenHash(token)))
    .limit(1);
  if (located === undefined) throw new WorkspacesError("invitation_invalid");

  const workspace = await lockWorkspaceForMutation(tx, located.workspaceId, "invitation_invalid");

  const [locked] = await lockRows(
    tx,
    tx
      .select({ id: workspaceInvitations.id })
      .from(workspaceInvitations)
      .where(
        and(
          eq(workspaceInvitations.tokenHash, tokenHash(token)),
          eq(workspaceInvitations.workspaceId, located.workspaceId),
        ),
      ),
    workspaceInvitations,
    { strength: "update" },
  );
  if (locked === undefined) throw new WorkspacesError("invitation_invalid");

  const [invitation] = await tx
    .update(workspaceInvitations)
    .set({ status: InvitationStatus.enum.accepted, acceptedAt: sql`statement_timestamp()` })
    .where(
      and(
        eq(workspaceInvitations.tokenHash, tokenHash(token)),
        eq(workspaceInvitations.workspaceId, located.workspaceId),
        eq(workspaceInvitations.status, InvitationStatus.enum.pending),
        gt(workspaceInvitations.expiresAt, sql`statement_timestamp()`),
        sql`${workspaceInvitations.deliveryStatus} is distinct from ${InvitationDelivery.enum.failed}`,
      ),
    )
    .returning({
      id: workspaceInvitations.id,
      workspaceId: workspaceInvitations.workspaceId,
      email: workspaceInvitations.email,
      invitedByHumanId: workspaceInvitations.invitedByHumanId,
    });
  if (invitation === undefined) throw new WorkspacesError("invitation_invalid");

  const offered = await tx
    .select({
      projectId: workspaceInvitationGrants.projectId,
      level: workspaceInvitationGrants.level,
    })
    .from(workspaceInvitationGrants)
    .where(eq(workspaceInvitationGrants.invitationId, invitation.id));
  await requireInviterStillAuthorized(
    tx,
    invitation.workspaceId,
    invitation.invitedByHumanId,
    offered,
  );
  return {
    ...invitation,
    workspace,
    offered: offered.map((grant) => ({
      projectId: grant.projectId,
      level: ProjectAccessLevel.parse(grant.level),
    })),
  };
}

async function requireRecipientNotMember(tx: DbTransaction, workspaceId: string, email: string) {
  const [member] = await tx
    .select({ id: workspaceMemberships.id })
    .from(workspaceMemberships)
    .innerJoin(humans, eq(humans.id, workspaceMemberships.humanId))
    .where(
      and(
        eq(workspaceMemberships.workspaceId, workspaceId),
        eq(humans.email, email),

        isNull(workspaceMemberships.suspendedAt),
      ),
    )
    .limit(1);
  if (member !== undefined) throw new WorkspacesError("already_member");
}

async function requireWorkspaceMember(tx: DbTransaction, workspaceId: string, humanId: string) {
  return readMembership(tx, workspaceId, humanId, "member_not_found");
}

async function releaseWorkspaceStoredObjects(
  tx: DbTransaction,
  streamObjectIds: readonly string[],
  attachmentObjectIds: readonly string[],
): Promise<number> {
  let releasedStreamObjectIds: string[] = [];
  if (streamObjectIds.length > 0) {
    const stillReferenced = await tx
      .selectDistinct({ id: workSessions.streamObjectId })
      .from(workSessions)
      .where(inArray(workSessions.streamObjectId, streamObjectIds));
    const retainedIds = new Set(
      stillReferenced.flatMap((row) => (row.id === null ? [] : [row.id])),
    );
    releasedStreamObjectIds = streamObjectIds.filter((id) => !retainedIds.has(id));
  }
  let releasedAttachmentObjectIds: string[] = [];
  if (attachmentObjectIds.length > 0) {
    const stillReferenced = await tx
      .selectDistinct({ id: attachments.objectId })
      .from(attachments)
      .where(inArray(attachments.objectId, attachmentObjectIds));
    const retainedIds = new Set(stillReferenced.map((row) => row.id));
    releasedAttachmentObjectIds = attachmentObjectIds.filter((id) => !retainedIds.has(id));
  }
  const releasedObjectIds = [
    ...new Set([...releasedStreamObjectIds, ...releasedAttachmentObjectIds]),
  ].toSorted();
  if (releasedObjectIds.length === 0) return 0;

  await lockRows(
    tx,
    tx
      .select({ id: storedObjects.id })
      .from(storedObjects)
      .where(inArray(storedObjects.id, releasedObjectIds)),
    storedObjects,
    { strength: "update" },
  );
  await tx
    .update(storedObjects)
    .set({ status: "deleted", deletedAt: sql`statement_timestamp()` })
    .where(and(inArray(storedObjects.id, releasedObjectIds), eq(storedObjects.status, "active")));
  return releasedObjectIds.length;
}

export function createWorkspacesService({
  db,
  publicUrl,
  createInvitedHuman,
  markEmailVerified,
  deliver,
  revokeMemberProjectAccess,
  revokeMemberWorkspaceKeys,
  releaseMemberWorkSessions,
  revokeMemberWorkspaceRunners,
  applyInvitationGrants,
  log,
}: WorkspacesDeps): WorkspacesService {
  async function endMembership(
    tx: DbTransaction,
    workspaceId: string,
    humanId: string,
    actorHumanId: string,
    event: WorkspaceEventType,
  ) {
    // Lock the complete sorted union of rows every child action will touch
    // (keys -> membership -> grants -> issues -> runners -> dispatches ->
    // commands -> tokens -> sessions) before deleting or updating anything.
    await lockMemberRemovalRows(tx, workspaceId, humanId);
    await tx
      .delete(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, workspaceId),
          eq(workspaceMemberships.humanId, humanId),
        ),
      );

    const locksHeld = { locksHeld: true };
    await revokeMemberProjectAccess(tx, workspaceId, humanId, actorHumanId, locksHeld);
    await revokeMemberWorkspaceKeys(tx, workspaceId, humanId, actorHumanId, locksHeld);
    await releaseMemberWorkSessions(tx, workspaceId, humanId, locksHeld);
    await revokeMemberWorkspaceRunners?.(tx, workspaceId, humanId, locksHeld);
    await recordEvent(tx, event, workspaceId, actorHumanId, humanId);
  }

  return {
    async list(account) {
      if (account === null) throw new WorkspacesError("not_signed_in");
      const rows = await db
        .select({
          id: workspaces.id,
          kind: workspaces.kind,
          name: workspaces.name,
          defaultHarness: workspaces.defaultHarness,
          defaultEffort: workspaces.defaultEffort,
          questionDeadlineMinutes: workspaces.questionDeadlineMinutes,
          membershipIsOwner: workspaceMemberships.isOwner,
          membershipCanCreateProjects: workspaceMemberships.canCreateProjects,
          membershipCanInviteMembers: workspaceMemberships.canInviteMembers,
          membershipCanRemoveMembers: workspaceMemberships.canRemoveMembers,
          membershipCanManageMemberPermissions: workspaceMemberships.canManageMemberPermissions,
        })
        .from(workspaces)
        .leftJoin(
          workspaceMemberships,
          and(
            eq(workspaceMemberships.workspaceId, workspaces.id),
            eq(workspaceMemberships.humanId, account.humanId),
            isNull(workspaceMemberships.suspendedAt),
          ),
        )
        .where(
          or(
            eq(workspaces.personalOwnerHumanId, account.humanId),
            and(
              eq(workspaceMemberships.humanId, account.humanId),
              isNull(workspaceMemberships.suspendedAt),
            ),
          ),
        )
        .orderBy(workspaces.createdAt, workspaces.id);
      const counts = await loadWorkspaceSummaryCounts(db, account.humanId, rows);
      return rows.map((row) => toWorkspace(row, counts.get(row.id) ?? zeroWorkspaceSummaryCounts));
    },

    async get(account, workspaceId) {
      if (account === null) throw new WorkspacesError("not_signed_in");
      const [row] = await db
        .select({
          id: workspaces.id,
          kind: workspaces.kind,
          name: workspaces.name,
          defaultHarness: workspaces.defaultHarness,
          defaultEffort: workspaces.defaultEffort,
          questionDeadlineMinutes: workspaces.questionDeadlineMinutes,
          membershipIsOwner: workspaceMemberships.isOwner,
          membershipCanCreateProjects: workspaceMemberships.canCreateProjects,
          membershipCanInviteMembers: workspaceMemberships.canInviteMembers,
          membershipCanRemoveMembers: workspaceMemberships.canRemoveMembers,
          membershipCanManageMemberPermissions: workspaceMemberships.canManageMemberPermissions,
        })
        .from(workspaces)
        .leftJoin(
          workspaceMemberships,
          and(
            eq(workspaceMemberships.workspaceId, workspaces.id),
            eq(workspaceMemberships.humanId, account.humanId),
            isNull(workspaceMemberships.suspendedAt),
          ),
        )
        .where(
          and(
            eq(workspaces.id, workspaceId),
            or(
              eq(workspaces.personalOwnerHumanId, account.humanId),
              and(
                eq(workspaceMemberships.humanId, account.humanId),
                isNull(workspaceMemberships.suspendedAt),
              ),
            ),
          ),
        )
        .limit(1);
      if (row === undefined) throw new WorkspacesError("workspace_not_found");
      const counts = await loadWorkspaceSummaryCounts(db, account.humanId, [row]);
      return toWorkspace(row, counts.get(row.id) ?? zeroWorkspaceSummaryCounts);
    },

    async members(account, workspaceId) {
      const actor = requireAccount(account);
      return db.transaction(
        async (tx) => {
          await readSharedWorkspace(tx, workspaceId);
          const membership = await readMembership(
            tx,
            workspaceId,
            actor.humanId,
            "workspace_not_found",
          );
          if (
            !membership.isOwner &&
            !membership.canManageMemberPermissions &&
            !membership.canRemoveMembers
          ) {
            throw new WorkspacesError("not_workspace_owner");
          }
          const rows = await tx
            .select({
              humanId: workspaceMemberships.humanId,
              email: humans.email,
              displayName: humans.displayName,
              avatarObjectId: humans.avatarObjectId,
              isOwner: workspaceMemberships.isOwner,
              canCreateProjects: workspaceMemberships.canCreateProjects,
              canInviteMembers: workspaceMemberships.canInviteMembers,
              canRemoveMembers: workspaceMemberships.canRemoveMembers,
              canManageMemberPermissions: workspaceMemberships.canManageMemberPermissions,
              emailVerifiedAt: humans.emailVerifiedAt,
            })
            .from(workspaceMemberships)
            .innerJoin(humans, eq(humans.id, workspaceMemberships.humanId))
            .where(
              and(
                eq(workspaceMemberships.workspaceId, workspaceId),

                isNull(workspaceMemberships.suspendedAt),
              ),
            )
            .orderBy(workspaceMemberships.createdAt, workspaceMemberships.humanId);
          return rows.map(toMember);
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },

    async suggestHumans(account, workspaceId, query) {
      const actor = requireAccount(account);
      return db.transaction(
        async (tx) => {
          await readSharedWorkspace(tx, workspaceId);
          const membership = await readMembership(
            tx,
            workspaceId,
            actor.humanId,
            "workspace_not_found",
          );
          // The same authority required to POST an invitation: an owner or a
          // delegated inviter. Permission management alone is not enough.
          if (!membership.isOwner && !membership.canInviteMembers) {
            throw new WorkspacesError("not_workspace_owner");
          }

          // Escape LIKE metacharacters so punctuation in an address searches literally.
          const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
          const matches = or(
            ilike(humans.email, sql`${pattern} escape '\\'`),
            ilike(humans.displayName, sql`${pattern} escape '\\'`),
          );
          const currentMembers = tx
            .select({ humanId: workspaceMemberships.humanId })
            .from(workspaceMemberships)
            .where(eq(workspaceMemberships.workspaceId, workspaceId));
          const conditions = [
            isNull(humans.deactivatedAt),
            ne(humans.id, actor.humanId),
            notInArray(humans.id, currentMembers),
            matches,
          ];
          if (!account?.isSystemAdministrator) {
            // A non-administrator may only discover Humans already met in another
            // shared workspace. Strangers on the installation stay invisible.
            const actorWorkspaces = tx
              .select({ workspaceId: workspaceMemberships.workspaceId })
              .from(workspaceMemberships)
              .where(
                and(
                  eq(workspaceMemberships.humanId, actor.humanId),
                  isNull(workspaceMemberships.suspendedAt),
                ),
              );
            const coWorkspaceHumans = tx
              .select({ humanId: workspaceMemberships.humanId })
              .from(workspaceMemberships)
              .where(
                and(
                  isNull(workspaceMemberships.suspendedAt),
                  inArray(workspaceMemberships.workspaceId, actorWorkspaces),
                ),
              );
            conditions.push(inArray(humans.id, coWorkspaceHumans));
          }

          const rows = await tx
            .select({
              humanId: humans.id,
              email: humans.email,
              displayName: humans.displayName,
              avatarObjectId: humans.avatarObjectId,
            })
            .from(humans)
            .where(and(...conditions))
            .orderBy(humans.email)
            .limit(20);
          return rows.map((row) => ({
            humanId: row.humanId,
            email: row.email,
            displayName: row.displayName,
            avatarUrl:
              row.avatarObjectId === null ? null : avatarUrlFor(row.humanId, row.avatarObjectId),
          }));
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },

    async create(account, input) {
      const actor = requireAccount(account);
      const id = randomUUID();
      const defaultHarness = input.defaultHarness ?? null;
      const defaultEffort = input.defaultEffort ?? null;
      const questionDeadlineMinutes = input.questionDeadlineMinutes ?? 60;
      await db.transaction(async (tx) => {
        await lockOwnershipWrites(tx);
        const [activeActor] = await tx
          .select({ id: humans.id })
          .from(humans)
          .where(and(eq(humans.id, actor.humanId), isNull(humans.deactivatedAt)))
          .limit(1);
        if (activeActor === undefined) throw new WorkspacesError("not_signed_in");
        await tx.insert(workspaces).values({
          id,
          kind: WorkspaceKind.enum.shared,
          name: input.name,
          defaultHarness,
          defaultEffort,
          questionDeadlineMinutes,
        });
        await tx.insert(workspaceMemberships).values({
          id: randomUUID(),
          workspaceId: id,
          humanId: actor.humanId,
          isOwner: true,
        });
        await recordEvent(tx, "workspace_created", id, actor.humanId, actor.humanId);
      });
      return {
        id,
        kind: WorkspaceKind.enum.shared,
        name: input.name,
        isOwner: true,
        canCreateProjects: true,
        canInviteMembers: true,
        canRemoveMembers: true,
        canManageMemberPermissions: true,
        defaultHarness,
        defaultEffort,
        questionDeadlineMinutes,
        projectCount: 0,
        memberCount: 1,
        activeAgentCount: 0,
      };
    },

    async update(account, workspaceId, input) {
      const actor = requireAccount(account);
      return db.transaction(async (tx) => {
        await lockOwnershipWrites(tx);
        const [activeActor] = await tx
          .select({ id: humans.id })
          .from(humans)
          .where(and(eq(humans.id, actor.humanId), isNull(humans.deactivatedAt)))
          .limit(1);
        if (activeActor === undefined) throw new WorkspacesError("not_signed_in");

        const [workspace] = await lockRows(
          tx,
          tx
            .select({
              id: workspaces.id,
              kind: workspaces.kind,
              name: workspaces.name,
              personalOwnerHumanId: workspaces.personalOwnerHumanId,
              defaultHarness: workspaces.defaultHarness,
              defaultEffort: workspaces.defaultEffort,
              questionDeadlineMinutes: workspaces.questionDeadlineMinutes,
            })
            .from(workspaces)
            .where(eq(workspaces.id, workspaceId))
            .limit(1),
          workspaces,
          { strength: "update" },
        );
        if (workspace === undefined) throw new WorkspacesError("workspace_not_found");
        if (workspace.kind === WorkspaceKind.enum.personal) {
          if (workspace.personalOwnerHumanId !== actor.humanId) {
            throw new WorkspacesError("workspace_not_found");
          }
          if (input.name !== undefined && input.name !== workspace.name) {
            throw new WorkspacesError("personal_workspace_cannot_be_renamed");
          }
        } else {
          await requireOwner(tx, workspaceId, actor.humanId);
        }

        const next = {
          name: input.name ?? workspace.name,
          defaultHarness:
            input.defaultHarness !== undefined ? input.defaultHarness : workspace.defaultHarness,
          defaultEffort:
            input.defaultEffort !== undefined ? input.defaultEffort : workspace.defaultEffort,
          questionDeadlineMinutes:
            input.questionDeadlineMinutes ?? workspace.questionDeadlineMinutes,
        };
        const updates: Partial<typeof workspaces.$inferInsert> = {};
        if (next.name !== workspace.name) updates.name = next.name;
        if (next.defaultHarness !== workspace.defaultHarness) {
          updates.defaultHarness = next.defaultHarness;
        }
        if (next.defaultEffort !== workspace.defaultEffort) {
          updates.defaultEffort = next.defaultEffort;
        }
        if (next.questionDeadlineMinutes !== workspace.questionDeadlineMinutes) {
          updates.questionDeadlineMinutes = next.questionDeadlineMinutes;
        }
        if (Object.keys(updates).length > 0) {
          await tx.update(workspaces).set(updates).where(eq(workspaces.id, workspaceId));
        }
        if (updates.name !== undefined) {
          await recordEvent(tx, "workspace_renamed", workspaceId, actor.humanId, actor.humanId);
        }
        const counts = await loadWorkspaceSummaryCounts(tx, actor.humanId, [workspace]);

        return {
          id: workspace.id,
          kind: workspace.kind,
          name: next.name,
          isOwner: true,
          canCreateProjects: true,
          canInviteMembers: true,
          canRemoveMembers: true,
          canManageMemberPermissions: true,
          defaultHarness: next.defaultHarness,
          defaultEffort: next.defaultEffort,
          questionDeadlineMinutes: next.questionDeadlineMinutes,
          projectCount: counts.get(workspace.id)?.projectCount ?? 0,
          memberCount: counts.get(workspace.id)?.memberCount ?? 0,
          activeAgentCount: counts.get(workspace.id)?.activeAgentCount ?? 0,
        };
      });
    },

    async invite(account, workspaceId, input) {
      const actor = requireAccount(account);
      const token = randomBytes(32).toString("base64url");
      const id = randomUUID();
      let workspaceName: string;
      try {
        workspaceName = await db.transaction(async (tx) => {
          const workspace = await lockWorkspaceForMutation(tx, workspaceId);
          const inviter = await requireInviter(tx, workspaceId, actor.humanId);
          await requireVerifiedInviter(tx, actor.humanId);
          await requireOfferedProjectsInWorkspace(tx, workspaceId, input.projectGrants);
          await requireProjectManageScope(
            tx,
            workspaceId,
            inviter,
            input.projectGrants,
            "not_workspace_owner",
          );

          await requireRecipientNotMember(tx, workspaceId, input.email);

          const [blocking] = await tx
            .select({
              id: workspaceInvitations.id,
              invitedByHumanId: workspaceInvitations.invitedByHumanId,
            })
            .from(workspaceInvitations)
            .where(
              and(
                eq(workspaceInvitations.workspaceId, workspaceId),
                eq(workspaceInvitations.email, input.email),
                eq(workspaceInvitations.status, InvitationStatus.enum.pending),
                gt(workspaceInvitations.expiresAt, sql`statement_timestamp()`),
                or(
                  eq(workspaceInvitations.deliveryStatus, InvitationDelivery.enum.sent),
                  and(
                    isNull(workspaceInvitations.deliveryStatus),
                    gte(
                      workspaceInvitations.createdAt,
                      sql`statement_timestamp() - make_interval(secs => ${UNKNOWN_DELIVERY_GRACE_SECONDS})`,
                    ),
                  ),
                ),
              ),
            )
            .limit(1);
          if (blocking !== undefined) {
            const deadOffered = await tx
              .select({ projectId: workspaceInvitationGrants.projectId })
              .from(workspaceInvitationGrants)
              .where(eq(workspaceInvitationGrants.invitationId, blocking.id));
            if (
              await inviterStillAuthorized(tx, workspaceId, blocking.invitedByHumanId, deadOffered)
            ) {
              throw new WorkspacesError("invitation_pending");
            }
            // Re-assert the live-pending shape at write time: decline takes
            // no lock, so the row may have been declined (or its deadline
            // crossed) since the blocking read. Terminal states are absorbing
            // and must never be overwritten to revoked. Zero rows here is
            // fine: the sweeps below expire a crossed deadline, and a declined
            // row no longer blocks the fresh insert.
            await tx
              .update(workspaceInvitations)
              .set({ status: InvitationStatus.enum.revoked, revokedAt: sql`statement_timestamp()` })
              .where(
                and(
                  eq(workspaceInvitations.id, blocking.id),
                  eq(workspaceInvitations.status, InvitationStatus.enum.pending),
                  gt(workspaceInvitations.expiresAt, sql`statement_timestamp()`),
                ),
              );
          }

          await tx
            .update(workspaceInvitations)
            .set({
              status: InvitationStatus.enum.expired,
              expiredAt: workspaceInvitations.expiresAt,
            })
            .where(
              and(
                eq(workspaceInvitations.workspaceId, workspaceId),
                eq(workspaceInvitations.email, input.email),
                eq(workspaceInvitations.status, InvitationStatus.enum.pending),
                lte(workspaceInvitations.expiresAt, sql`statement_timestamp()`),
              ),
            );

          await tx
            .update(workspaceInvitations)
            .set({ status: InvitationStatus.enum.revoked, revokedAt: sql`statement_timestamp()` })
            .where(
              and(
                eq(workspaceInvitations.workspaceId, workspaceId),
                eq(workspaceInvitations.email, input.email),
                eq(workspaceInvitations.status, InvitationStatus.enum.pending),
                gt(workspaceInvitations.expiresAt, sql`statement_timestamp()`),
                or(
                  eq(workspaceInvitations.deliveryStatus, InvitationDelivery.enum.failed),
                  and(
                    isNull(workspaceInvitations.deliveryStatus),
                    lt(
                      workspaceInvitations.createdAt,
                      sql`statement_timestamp() - make_interval(secs => ${UNKNOWN_DELIVERY_GRACE_SECONDS})`,
                    ),
                  ),
                ),
              ),
            );

          await tx.insert(workspaceInvitations).values({
            id,
            workspaceId,
            email: input.email,
            status: InvitationStatus.enum.pending,
            tokenHash: tokenHash(token),
            invitedByHumanId: actor.humanId,
            createdAt: sql`statement_timestamp()`,
            expiresAt: sql`statement_timestamp() + make_interval(secs => ${INVITATION_TTL_SECONDS})`,
          });
          if (input.projectGrants.length > 0) {
            await tx.insert(workspaceInvitationGrants).values(
              input.projectGrants.map((grant) => ({
                id: randomUUID(),
                invitationId: id,
                projectId: grant.projectId,
                level: grant.level,
              })),
            );
          }

          return workspace.name;
        });
      } catch (error) {
        if (uniqueConstraintName(error) === "one_pending_workspace_invitation_per_email") {
          throw new WorkspacesError("invitation_pending");
        }
        throw error;
      }

      try {
        await deliver(invitationMail(workspaceName, input.email, token, publicUrl));
      } catch (error) {
        try {
          await recordDelivery(db, id, InvitationDelivery.enum.failed);
        } catch (recordingError) {
          log?.warn(
            "failed workspace invitation delivery recording failed",
            errorNameAndCode(recordingError),
          );
        }
        throw error;
      }
      await recordDelivery(db, id, InvitationDelivery.enum.sent);
      return { workspaceId, email: input.email, status: InvitationStatus.enum.pending };
    },

    async invitations(account, workspaceId) {
      const actor = requireAccount(account);
      return db.transaction(async (tx) => {
        await readSharedWorkspace(tx, workspaceId);
        const inviter = await requireInviter(tx, workspaceId, actor.humanId);
        await tx
          .update(workspaceInvitations)
          .set({
            status: InvitationStatus.enum.expired,
            expiredAt: workspaceInvitations.expiresAt,
          })
          .where(
            and(
              eq(workspaceInvitations.workspaceId, workspaceId),
              eq(workspaceInvitations.status, InvitationStatus.enum.pending),
              lte(workspaceInvitations.expiresAt, sql`statement_timestamp()`),
            ),
          );
        const rows = await tx
          .select(summarySelection)
          .from(workspaceInvitations)
          .innerJoin(workspaces, eq(workspaces.id, workspaceInvitations.workspaceId))
          .innerJoin(humans, eq(humans.id, workspaceInvitations.invitedByHumanId))
          .where(eq(workspaceInvitations.workspaceId, workspaceId))
          .orderBy(desc(workspaceInvitations.createdAt), desc(workspaceInvitations.id));
        const grantsByInvitation = await loadOfferedProjectGrants(
          tx,
          workspaceId,
          rows.map((row) => row.id),
        );

        const managed = inviter.isOwner
          ? new Set<string>()
          : await loadManagedProjectIds(tx, workspaceId, actor.humanId);
        return rows
          .filter((row) => {
            if (inviter.isOwner) return true;
            const offered = grantsByInvitation.get(row.id) ?? [];
            return offered.every((grant) => managed.has(grant.projectId));
          })
          .map((row) => toWorkspaceSummary(row, grantsByInvitation.get(row.id) ?? []));
      });
    },

    async resendInvitation(account, workspaceId, invitationId) {
      const actor = requireAccount(account);
      const token = randomBytes(32).toString("base64url");
      const id = randomUUID();
      let invitation: { email: string; workspaceName: string };
      try {
        invitation = await db.transaction(async (tx) => {
          const workspace = await lockWorkspaceForMutation(tx, workspaceId);
          const inviter = await requireInviter(tx, workspaceId, actor.humanId);

          await requireVerifiedInviter(tx, actor.humanId);

          const [row] = await lockRows(
            tx,
            tx
              .select({
                id: workspaceInvitations.id,
                email: workspaceInvitations.email,
                status: workspaceInvitations.status,
                live: sql<boolean>`${workspaceInvitations.expiresAt} > statement_timestamp()`,
              })
              .from(workspaceInvitations)
              .where(
                and(
                  eq(workspaceInvitations.workspaceId, workspaceId),
                  eq(workspaceInvitations.id, invitationId),
                ),
              ),
            workspaceInvitations,
            { strength: "update" },
          );
          if (row === undefined) throw new WorkspacesError("invitation_not_found");
          if (!canResendInvitation(row.status)) {
            throw new WorkspacesError("invitation_not_pending");
          }

          const offered = await tx
            .select({
              projectId: workspaceInvitationGrants.projectId,
              level: workspaceInvitationGrants.level,
            })
            .from(workspaceInvitationGrants)
            .where(eq(workspaceInvitationGrants.invitationId, invitationId));

          await requireRecipientNotMember(tx, workspaceId, row.email);
          await requireOfferedProjectsInWorkspace(tx, workspaceId, offered);
          await requireProjectManageScope(tx, workspaceId, inviter, offered, "not_workspace_owner");

          if (row.status === InvitationStatus.enum.pending) {
            const superseded = supersedeTargetForPending(row.live);
            // The deadline is DB time and can cross between the locked read
            // above and this write. Guard the write on the same predicate so
            // an effectively-expired row is stamped expired, never revoked
            // after its deadline; the row lock makes status itself stable.
            const supersededRows = await tx
              .update(workspaceInvitations)
              .set(
                superseded === "revoked"
                  ? {
                      status: InvitationStatus.enum.revoked,
                      revokedAt: sql`statement_timestamp()`,
                    }
                  : {
                      status: InvitationStatus.enum.expired,
                      expiredAt: workspaceInvitations.expiresAt,
                    },
              )
              .where(
                and(
                  eq(workspaceInvitations.id, invitationId),
                  eq(workspaceInvitations.status, InvitationStatus.enum.pending),
                  superseded === "revoked"
                    ? gt(workspaceInvitations.expiresAt, sql`statement_timestamp()`)
                    : lte(workspaceInvitations.expiresAt, sql`statement_timestamp()`),
                ),
              )
              .returning({ id: workspaceInvitations.id });
            if (supersededRows.length === 0 && superseded === "revoked") {
              await tx
                .update(workspaceInvitations)
                .set({
                  status: InvitationStatus.enum.expired,
                  expiredAt: workspaceInvitations.expiresAt,
                })
                .where(
                  and(
                    eq(workspaceInvitations.id, invitationId),
                    eq(workspaceInvitations.status, InvitationStatus.enum.pending),
                    lte(workspaceInvitations.expiresAt, sql`statement_timestamp()`),
                  ),
                );
            }
          }

          await tx.insert(workspaceInvitations).values({
            id,
            workspaceId,
            email: row.email,
            status: InvitationStatus.enum.pending,
            tokenHash: tokenHash(token),
            invitedByHumanId: actor.humanId,
            createdAt: sql`statement_timestamp()`,
            expiresAt: sql`statement_timestamp() + make_interval(secs => ${INVITATION_TTL_SECONDS})`,
          });
          if (offered.length > 0) {
            await tx.insert(workspaceInvitationGrants).values(
              offered.map((grant) => ({
                id: randomUUID(),
                invitationId: id,
                projectId: grant.projectId,
                level: ProjectAccessLevel.parse(grant.level),
              })),
            );
          }
          return { email: row.email, workspaceName: workspace.name };
        });
      } catch (error) {
        if (uniqueConstraintName(error) === "one_pending_workspace_invitation_per_email") {
          throw new WorkspacesError("invitation_pending");
        }
        throw error;
      }

      await deliverWorkspaceInvitation(db, deliver, log, {
        id,
        workspaceName: invitation.workspaceName,
        email: invitation.email,
        token,
        publicUrl,
      });
      return readWorkspaceInvitationSummary(db, workspaceId, id);
    },

    async revokeInvitation(account, workspaceId, invitationId) {
      const actor = requireAccount(account);
      const didRevoke = await db.transaction(async (tx) => {
        await lockWorkspaceForMutation(tx, workspaceId);
        const inviter = await requireInviter(tx, workspaceId, actor.humanId);

        const [row] = await lockRows(
          tx,
          tx
            .select({
              id: workspaceInvitations.id,
              status: workspaceInvitations.status,
              invitedByHumanId: workspaceInvitations.invitedByHumanId,
            })
            .from(workspaceInvitations)
            .where(
              and(
                eq(workspaceInvitations.workspaceId, workspaceId),
                eq(workspaceInvitations.id, invitationId),
              ),
            ),
          workspaceInvitations,
          { strength: "update" },
        );
        if (row === undefined) throw new WorkspacesError("invitation_not_found");
        if (row.status !== InvitationStatus.enum.pending) {
          throw new WorkspacesError("invitation_not_pending");
        }
        const offered = await tx
          .select({ projectId: workspaceInvitationGrants.projectId })
          .from(workspaceInvitationGrants)
          .where(eq(workspaceInvitationGrants.invitationId, invitationId));
        if (row.invitedByHumanId !== actor.humanId) {
          await requireProjectManageScope(tx, workspaceId, inviter, offered, "not_workspace_owner");
        }
        const revoked = await tx
          .update(workspaceInvitations)
          .set({
            status: InvitationStatus.enum.revoked,
            revokedAt: sql`statement_timestamp()`,
          })
          .where(
            and(
              eq(workspaceInvitations.workspaceId, workspaceId),
              eq(workspaceInvitations.id, invitationId),
              eq(workspaceInvitations.status, InvitationStatus.enum.pending),
              gt(workspaceInvitations.expiresAt, sql`statement_timestamp()`),
            ),
          )
          .returning({ id: workspaceInvitations.id });
        if (revoked.length > 0) return true;

        await tx
          .update(workspaceInvitations)
          .set({
            status: InvitationStatus.enum.expired,
            expiredAt: workspaceInvitations.expiresAt,
          })
          .where(
            and(
              eq(workspaceInvitations.workspaceId, workspaceId),
              eq(workspaceInvitations.id, invitationId),
              eq(workspaceInvitations.status, InvitationStatus.enum.pending),
              lte(workspaceInvitations.expiresAt, sql`statement_timestamp()`),
            ),
          );
        return false;
      });
      if (!didRevoke) throw new WorkspacesError("invitation_not_pending");
      return readWorkspaceInvitationSummary(db, workspaceId, invitationId);
    },

    async declineInvitation(input) {
      const declined = await db
        .update(workspaceInvitations)
        .set({
          status: InvitationStatus.enum.declined,
          declinedAt: sql`statement_timestamp()`,
        })
        .where(
          and(
            eq(workspaceInvitations.tokenHash, tokenHash(input.token)),
            eq(workspaceInvitations.status, InvitationStatus.enum.pending),
            gt(workspaceInvitations.expiresAt, sql`statement_timestamp()`),
            sql`${workspaceInvitations.deliveryStatus} is distinct from ${InvitationDelivery.enum.failed}`,
          ),
        )
        .returning({ id: workspaceInvitations.id });
      if (declined.length === 0) throw new WorkspacesError("invitation_invalid");
    },

    async previewInvitation(token) {
      const [row] = await db
        .select({
          id: workspaceInvitations.id,
          workspaceId: workspaceInvitations.workspaceId,
          workspaceName: workspaces.name,
          email: workspaceInvitations.email,
          invitedByEmail: humans.email,
          expiresAt: workspaceInvitations.expiresAt,
        })
        .from(workspaceInvitations)
        .innerJoin(workspaces, eq(workspaces.id, workspaceInvitations.workspaceId))
        .innerJoin(humans, eq(humans.id, workspaceInvitations.invitedByHumanId))
        .where(
          and(
            eq(workspaceInvitations.tokenHash, tokenHash(token)),
            eq(workspaceInvitations.status, InvitationStatus.enum.pending),
            gt(workspaceInvitations.expiresAt, sql`statement_timestamp()`),
            sql`${workspaceInvitations.deliveryStatus} is distinct from ${InvitationDelivery.enum.failed}`,
          ),
        )
        .limit(1);
      if (row === undefined) throw new WorkspacesError("invitation_invalid");
      const grants = await loadOfferedProjectGrants(db, row.workspaceId, [row.id]);
      const offered = grants.get(row.id) ?? [];
      if (offered.some((grant) => grant.projectName === null)) {
        throw new WorkspacesError("invitation_scope_invalid");
      }
      const [existingAccount] = await db
        .select({ id: humans.id })
        .from(humans)
        .where(eq(humans.email, row.email))
        .limit(1);
      const counts = await loadPreviewWorkspaceCounts(db, row.workspaceId);
      return {
        workspaceId: row.workspaceId,
        workspaceName: row.workspaceName,
        email: row.email,
        invitedByEmail: row.invitedByEmail,
        accountExists: existingAccount !== undefined,
        grants: [
          {
            kind: "workspace_membership" as const,
            workspaceId: row.workspaceId,
            role: "member" as const,
          },
          ...offered.map((grant) => ({
            kind: "project_access" as const,
            projectId: grant.projectId,
            projectName: grant.projectName,
            level: grant.level,
          })),
        ],
        expiresAt: row.expiresAt.toISOString(),
        projectCount: counts.projectCount,
        memberCount: counts.memberCount,
        activeAgentCount: counts.activeAgentCount,
      };
    },

    async acceptInvitation(account, token) {
      const actor = requireAccount(account);
      const workspace = await db.transaction(async (tx) => {
        const invitation = await redeemWorkspaceInvitation(tx, token);

        const [human] = await tx
          .select({
            email: humans.email,
            emailVerifiedAt: humans.emailVerifiedAt,
            deactivatedAt: humans.deactivatedAt,
          })
          .from(humans)
          .where(eq(humans.id, actor.humanId))
          .limit(1);
        if (human === undefined) throw new WorkspacesError("not_signed_in");

        if (human.deactivatedAt !== null) throw new WorkspacesError("account_deactivated");
        if (human.email !== invitation.email) {
          throw new WorkspacesError("invitation_recipient_mismatch");
        }
        if (human.emailVerifiedAt === null) throw new WorkspacesError("email_unverified");

        const [suspendedMembership] = await tx
          .select({ isFormerOwner: workspaceMemberships.isFormerOwner })
          .from(workspaceMemberships)
          .where(
            and(
              eq(workspaceMemberships.workspaceId, invitation.workspaceId),
              eq(workspaceMemberships.humanId, actor.humanId),
              isNotNull(workspaceMemberships.suspendedAt),
            ),
          )
          .limit(1);
        if (suspendedMembership?.isFormerOwner === true) {
          const [activeOwners] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(workspaceMemberships)
            .where(
              and(
                eq(workspaceMemberships.workspaceId, invitation.workspaceId),
                eq(workspaceMemberships.isOwner, true),
                isNull(workspaceMemberships.suspendedAt),
              ),
            );
          if ((activeOwners?.count ?? 0) === 0) {
            throw new WorkspacesError("ownerless_workspace");
          }
        }

        const inserted = await tx
          .insert(workspaceMemberships)
          .values({
            id: randomUUID(),
            workspaceId: invitation.workspaceId,
            humanId: actor.humanId,
            isOwner: false,
          })
          .onConflictDoUpdate({
            target: [workspaceMemberships.workspaceId, workspaceMemberships.humanId],
            set: {
              suspendedAt: null,
              isFormerOwner: false,
              isOwner: false,
              canCreateProjects: false,
              canInviteMembers: false,
              canRemoveMembers: false,
              canManageMemberPermissions: false,
            },
            setWhere: isNotNull(workspaceMemberships.suspendedAt),
          })
          .returning({ id: workspaceMemberships.id });
        if (inserted.length === 0) throw new WorkspacesError("already_member");

        await recordEvent(
          tx,
          "member_joined",
          invitation.workspaceId,
          actor.humanId,
          actor.humanId,
        );
        const missing = await applyInvitationGrants(
          tx,
          invitation.workspaceId,
          actor.humanId,
          invitation.invitedByHumanId,
          invitation.offered,
        );
        if (missing.length > 0) throw new WorkspacesError("invitation_scope_invalid");
        const counts = await loadWorkspaceSummaryCounts(tx, actor.humanId, [invitation.workspace]);
        return {
          workspace: invitation.workspace,
          counts: counts.get(invitation.workspace.id) ?? zeroWorkspaceSummaryCounts,
        };
      });
      return {
        ...workspace.workspace,
        ...workspace.counts,
        isOwner: false,
        canCreateProjects: false,
        canInviteMembers: false,
        canRemoveMembers: false,
        canManageMemberPermissions: false,
      };
    },

    async registerThroughInvitation(input) {
      const registered = await db.transaction(async (tx) => {
        const invitation = await redeemWorkspaceInvitation(tx, input.token);

        const [existing] = await tx
          .select({ id: humans.id })
          .from(humans)
          .where(eq(humans.email, invitation.email))
          .limit(1);
        if (existing !== undefined) throw new WorkspacesError("account_exists");

        let handle = "";
        let invitedHumanId = "";
        try {
          const created = await createInvitedHuman(
            { email: invitation.email, password: input.password },
            tx,
          );
          const { humanId } = created;
          invitedHumanId = humanId;
          handle = created.handle;
          await markEmailVerified(humanId, tx);
          // No pending installation invitation may remain once the email has
          // registered; createInvitedHuman already holds the per-email advisory lock.
          await tx
            .update(invitations)
            .set({ status: InvitationStatus.enum.expired, expiredAt: invitations.expiresAt })
            .where(
              and(
                eq(invitations.email, invitation.email),
                eq(invitations.status, InvitationStatus.enum.pending),
                lte(invitations.expiresAt, sql`statement_timestamp()`),
              ),
            );
          await tx
            .update(invitations)
            .set({ status: InvitationStatus.enum.revoked, revokedAt: sql`statement_timestamp()` })
            .where(
              and(
                eq(invitations.email, invitation.email),
                eq(invitations.status, InvitationStatus.enum.pending),
                gt(invitations.expiresAt, sql`statement_timestamp()`),
              ),
            );
          await tx.insert(workspaceMemberships).values({
            id: randomUUID(),
            workspaceId: invitation.workspaceId,
            humanId,
            isOwner: false,
          });
          await recordEvent(tx, "member_joined", invitation.workspaceId, humanId, humanId);
          const missing = await applyInvitationGrants(
            tx,
            invitation.workspaceId,
            humanId,
            invitation.invitedByHumanId,
            invitation.offered,
          );
          if (missing.length > 0) throw new WorkspacesError("invitation_scope_invalid");
        } catch (error) {
          if (uniqueConstraintName(error) === "humans_email_unique") {
            throw new WorkspacesError("account_exists");
          }
          throw error;
        }
        return { humanId: invitedHumanId, email: invitation.email, handle };
      });
      return toSessionResponse({
        humanId: registered.humanId,
        email: registered.email,
        handle: registered.handle,
        displayName: null,
        emailVerifiedAt: new Date(),
        avatarUrl: null,
      });
    },

    async appointOwner(account, workspaceId, humanId) {
      const actor = requireAccount(account);
      return db.transaction(async (tx) => {
        await lockWorkspaceForMutation(tx, workspaceId);
        await requireOwner(tx, workspaceId, actor.humanId);

        const member = await requireWorkspaceMember(tx, workspaceId, humanId);
        if (member.isOwner) return toMember(member);

        await tx
          .update(workspaceMemberships)
          .set({ isOwner: true })
          .where(
            and(
              eq(workspaceMemberships.workspaceId, workspaceId),
              eq(workspaceMemberships.humanId, humanId),
              isNull(workspaceMemberships.suspendedAt),
            ),
          );
        await recordEvent(tx, "owner_appointed", workspaceId, actor.humanId, humanId);
        return toMember({ ...member, isOwner: true });
      });
    },

    async updateMemberCapability(account, workspaceId, humanId, input) {
      const actor = requireAccount(account);
      return db.transaction(async (tx) => {
        await lockWorkspaceForMutation(tx, workspaceId);
        const actorMembership = await readMembership(
          tx,
          workspaceId,
          actor.humanId,
          "workspace_not_found",
        );

        const requested = UpdateWorkspaceMemberRequest.parse(input);

        const member = await requireWorkspaceMember(tx, workspaceId, humanId);

        if (member.isOwner) {
          if (!actorMembership.isOwner) throw new WorkspacesError("not_workspace_owner");

          if (Object.values(requested).some((value) => !value)) {
            throw new WorkspacesError("workspace_owner_capability");
          }
          return toMember(member);
        }

        if (!actorMembership.isOwner) {
          if (!actorMembership.canManageMemberPermissions) {
            throw new WorkspacesError("not_workspace_owner");
          }
          if (actorMembership.humanId === humanId) {
            throw new WorkspacesError("not_workspace_owner");
          }

          if (requested.canManageMemberPermissions !== undefined) {
            throw new WorkspacesError("not_workspace_owner");
          }

          for (const capability of workspaceCapabilities) {
            if (requested[capability] !== undefined && !actorMembership[capability]) {
              throw new WorkspacesError("not_workspace_owner");
            }
          }
        }

        const updates: Partial<typeof workspaceMemberships.$inferInsert> = {};
        const changed: { capability: WorkspaceCapability; granted: boolean }[] = [];
        for (const capability of workspaceCapabilities) {
          const value = requested[capability];
          if (value === undefined || member[capability] === value) continue;
          updates[capability] = value;
          changed.push({ capability, granted: value });
        }
        if (changed.length === 0) return toMember(member);

        await tx
          .update(workspaceMemberships)
          .set(updates)
          .where(
            and(
              eq(workspaceMemberships.workspaceId, workspaceId),
              eq(workspaceMemberships.humanId, humanId),
              isNull(workspaceMemberships.suspendedAt),
            ),
          );
        const next: WorkspaceMembershipRow = { ...member };
        for (const change of changed) {
          next[change.capability] = change.granted;
          const type = change.granted
            ? capabilityEvents[change.capability].granted
            : capabilityEvents[change.capability].revoked;
          await recordEvent(tx, type, workspaceId, actor.humanId, humanId);
        }
        return toMember(next);
      });
    },

    async removeMember(account, workspaceId, humanId) {
      const actor = requireAccount(account);
      await db.transaction(async (tx) => {
        await lockWorkspaceForMutation(tx, workspaceId);
        const actorMembership = await readMembership(
          tx,
          workspaceId,
          actor.humanId,
          "workspace_not_found",
        );
        const target = await requireWorkspaceMember(tx, workspaceId, humanId);
        if (!actorMembership.isOwner && !actorMembership.canRemoveMembers) {
          throw new WorkspacesError("not_workspace_owner");
        }
        if (!actorMembership.isOwner && (target.isOwner || target.canManageMemberPermissions)) {
          throw new WorkspacesError("not_workspace_owner");
        }

        if (target.isOwner) {
          const [owners] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(workspaceMemberships)
            .where(
              and(
                eq(workspaceMemberships.workspaceId, workspaceId),
                eq(workspaceMemberships.isOwner, true),

                isNull(workspaceMemberships.suspendedAt),
              ),
            );
          if ((owners?.count ?? 0) <= 1) throw new WorkspacesError("last_owner");
        }

        await endMembership(
          tx,
          workspaceId,
          humanId,
          actor.humanId,
          target.isOwner ? "owner_removed" : "member_removed",
        );
      });
    },

    async leaveWorkspace(account, workspaceId) {
      const actor = requireAccount(account);
      await db.transaction(async (tx) => {
        await lockWorkspaceForMutation(tx, workspaceId);
        const membership = await readMembership(
          tx,
          workspaceId,
          actor.humanId,
          "workspace_not_found",
        );
        if (membership.isOwner) {
          const [owners] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(workspaceMemberships)
            .where(
              and(
                eq(workspaceMemberships.workspaceId, workspaceId),
                eq(workspaceMemberships.isOwner, true),

                isNull(workspaceMemberships.suspendedAt),
              ),
            );
          if ((owners?.count ?? 0) <= 1) throw new WorkspacesError("last_owner");
        }

        await endMembership(
          tx,
          workspaceId,
          actor.humanId,
          actor.humanId,
          membership.isOwner ? "owner_left" : "member_left",
        );
      });
    },

    async deleteWorkspace(account, workspaceId) {
      const actor = requireAccount(account);
      const summary = await db.transaction(async (tx) => {
        // Global lock order: ownership writes -> workspaces -> ownership guard ->
        // workspace_memberships -> webhooks -> projects -> project_transfer_authorizations ->
        // issues (workspace + any external issues referenced by workspace sessions) ->
        // knowledge_entries -> runners -> runner_dispatches -> work_sessions ->
        // attachments -> stored_objects.
        await lockOwnershipWrites(tx);
        const [activeActor] = await tx
          .select({ id: humans.id })
          .from(humans)
          .where(and(eq(humans.id, actor.humanId), isNull(humans.deactivatedAt)))
          .limit(1);
        if (activeActor === undefined) throw new WorkspacesError("not_signed_in");

        const [workspace] = await lockRows(
          tx,
          tx
            .select({ id: workspaces.id, kind: workspaces.kind })
            .from(workspaces)
            .where(eq(workspaces.id, workspaceId))
            .limit(1),
          workspaces,
          { strength: "update" },
        );
        if (workspace === undefined || workspace.kind !== WorkspaceKind.enum.shared) {
          throw new WorkspacesError("workspace_not_found");
        }

        await tx
          .insert(workspaceOwnershipGuards)
          .values({ workspaceId, version: 0 })
          .onConflictDoUpdate({
            target: workspaceOwnershipGuards.workspaceId,
            set: { version: sql`${workspaceOwnershipGuards.version} + 1` },
          });

        // Lock workspace_memberships BEFORE projects/issues so DELETE cannot
        // AB-BA deadlock with claimWorkSession/renew/requestStop (which lock
        // workspace_memberships FOR KEY SHARE before projects/issues).
        await lockRows(
          tx,
          tx
            .select({ id: workspaceMemberships.id })
            .from(workspaceMemberships)
            .where(eq(workspaceMemberships.workspaceId, workspaceId)),
          workspaceMemberships,
          { strength: "update" },
        );

        await requireOwner(tx, workspaceId, actor.humanId);

        // Lock webhooks BEFORE projects so DELETE cannot AB-BA deadlock with
        // webhooks.update (which locks webhooks FOR UPDATE before inserting
        // webhook_projects and taking FOR KEY SHARE on projects).
        const workspaceWebhookRows = await lockRows(
          tx,
          tx
            .select({ id: webhooks.id })
            .from(webhooks)
            .where(eq(webhooks.workspaceId, workspaceId)),
          webhooks,
          { strength: "update" },
        );
        const workspaceWebhookIds = workspaceWebhookRows.map((row) => row.id);

        // Lock projects BEFORE project_transfer_authorizations so DELETE cannot
        // AB-BA deadlock with purgeExpiredTrash (which runs without
        // lock_workspace_ownership_writes and locks projects before deleting
        // project_transfer_authorizations). Concurrent transfers/deleteProject
        // are already serialized by lock_workspace_ownership_writes above.
        const workspaceProjects = await lockRows(
          tx,
          tx
            .select({ id: projects.id })
            .from(projects)
            .where(eq(projects.workspaceId, workspaceId)),
          projects,
          { strength: "update" },
        );
        const workspaceProjectIds = workspaceProjects.map((row) => row.id);

        const transferCondition = or(
          eq(projectTransferAuthorizations.sourceWorkspaceId, workspaceId),
          eq(projectTransferAuthorizations.destinationWorkspaceId, workspaceId),
        );
        await lockRows(
          tx,
          tx
            .select({ id: projectTransferAuthorizations.id })
            .from(projectTransferAuthorizations)
            .where(transferCondition),
          projectTransferAuthorizations,
          { strength: "update" },
        );

        const workspaceIssueRows =
          workspaceProjectIds.length === 0
            ? []
            : await tx
                .select({ id: issues.id })
                .from(issues)
                .where(inArray(issues.projectId, workspaceProjectIds));
        const workspaceIssueIds = workspaceIssueRows.map((row) => row.id);

        // Include any external issues from previously transferred projects that
        // still have historical work_sessions or questions in this workspace so
        // every issue row is locked in ascending id order BEFORE work_sessions.
        const externalSessionIssueRows = await tx
          .selectDistinct({ id: workSessions.issueId })
          .from(workSessions)
          .where(eq(workSessions.workspaceId, workspaceId));
        const allIssueIdsToLock = [
          ...new Set([...workspaceIssueIds, ...externalSessionIssueRows.map((row) => row.id)]),
        ].toSorted();
        if (allIssueIdsToLock.length > 0) {
          await lockRows(
            tx,
            tx.select({ id: issues.id }).from(issues).where(inArray(issues.id, allIssueIdsToLock)),
            issues,
            { strength: "update" },
          );
        }

        // Lock knowledge_entries BEFORE attachments so DELETE cannot AB-BA
        // deadlock with purgeExpiredTrash/updateKnowledge (which lock
        // knowledge_entries before attachments).
        if (workspaceProjectIds.length > 0) {
          await lockRows(
            tx,
            tx
              .select({ id: knowledgeEntries.id })
              .from(knowledgeEntries)
              .where(inArray(knowledgeEntries.projectId, workspaceProjectIds)),
            knowledgeEntries,
            { strength: "update" },
          );
        }

        const runnerCondition =
          workspaceProjectIds.length > 0
            ? or(
                eq(runners.workspaceId, workspaceId),
                inArray(runners.projectId, workspaceProjectIds),
              )
            : eq(runners.workspaceId, workspaceId);
        await lockRows(
          tx,
          tx.select({ id: runners.id }).from(runners).where(runnerCondition),
          runners,
          { strength: "update" },
        );

        const dispatchCondition =
          workspaceProjectIds.length > 0
            ? or(
                eq(runnerDispatches.workspaceId, workspaceId),
                inArray(runnerDispatches.projectId, workspaceProjectIds),
              )
            : eq(runnerDispatches.workspaceId, workspaceId);
        const lockedDispatches = await lockRows(
          tx,
          tx
            .select({
              id: runnerDispatches.id,
              state: runnerDispatches.state,
              endedAt: runnerDispatches.endedAt,
            })
            .from(runnerDispatches)
            .where(dispatchCondition),
          runnerDispatches,
          { strength: "update" },
        );

        const sessionCondition =
          workspaceIssueIds.length > 0
            ? or(
                eq(workSessions.workspaceId, workspaceId),
                inArray(workSessions.issueId, workspaceIssueIds),
              )
            : eq(workSessions.workspaceId, workspaceId);
        const lockedSessions = await lockRows(
          tx,
          tx
            .select({
              id: workSessions.id,
              streamObjectId: workSessions.streamObjectId,
              isLive: sql<boolean>`${workSessions.status} = 'active' and ${workSessions.leaseExpiresAt} > statement_timestamp()`,
            })
            .from(workSessions)
            .where(sessionCondition),
          workSessions,
          { strength: "update" },
        );

        const hasActiveDispatch = lockedDispatches.some(
          (row) =>
            (row.state === "pending" || row.state === "active" || row.state === "uncertain") &&
            row.endedAt === null,
        );
        const hasLiveSession = lockedSessions.some((row) => row.isLive);
        if (hasActiveDispatch || hasLiveSession) {
          throw new WorkspacesError("workspace_has_active_work");
        }

        const targetSessionIds = lockedSessions.map((row) => row.id);
        const streamObjectIds = [
          ...new Set(
            lockedSessions.flatMap((row) =>
              row.streamObjectId === null ? [] : [row.streamObjectId],
            ),
          ),
        ];

        const lockedAttachments =
          workspaceProjectIds.length === 0
            ? []
            : await lockRows(
                tx,
                tx
                  .select({ id: attachments.id, objectId: attachments.objectId })
                  .from(attachments)
                  .where(inArray(attachments.projectId, workspaceProjectIds)),
                attachments,
                { strength: "update" },
              );
        const attachmentObjectIds = [...new Set(lockedAttachments.map((row) => row.objectId))];

        const workspaceRunRows = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.workspaceId, workspaceId));
        const workspaceRunIds = workspaceRunRows.map((row) => row.id);

        const workspaceActivityRows =
          workspaceProjectIds.length === 0
            ? []
            : await tx
                .select({ id: projectActivity.id })
                .from(projectActivity)
                .where(inArray(projectActivity.projectId, workspaceProjectIds));
        const workspaceActivityIds = workspaceActivityRows.map((row) => row.id);

        // 1. Dispatches (cascades dispatch_tokens and dispatch-scoped runner_commands).
        const dispatchDeleteClauses = [dispatchCondition];
        if (targetSessionIds.length > 0) {
          dispatchDeleteClauses.push(inArray(runnerDispatches.workSessionId, targetSessionIds));
        }
        if (workspaceRunIds.length > 0) {
          dispatchDeleteClauses.push(inArray(runnerDispatches.runId, workspaceRunIds));
        }
        await tx.delete(runnerDispatches).where(or(...dispatchDeleteClauses));

        // 2. Runners (cascades probe runner_commands).
        await tx.delete(runners).where(runnerCondition);

        // 3. Questions (reconcile needs_input on any external issue from a transferred project).
        const questionDeleteClauses = [eq(questions.workspaceId, workspaceId)];
        if (workspaceProjectIds.length > 0) {
          questionDeleteClauses.push(inArray(questions.projectId, workspaceProjectIds));
        }
        if (targetSessionIds.length > 0) {
          questionDeleteClauses.push(inArray(questions.sessionId, targetSessionIds));
        }
        if (workspaceRunIds.length > 0) {
          questionDeleteClauses.push(inArray(questions.runId, workspaceRunIds));
        }
        const deletedQuestionIssues = await tx
          .delete(questions)
          .where(or(...questionDeleteClauses))
          .returning({ issueId: questions.issueId });
        const workspaceIssueIdSet = new Set(workspaceIssueIds);
        const externalQuestionIssueIds = [
          ...new Set(
            deletedQuestionIssues
              .map((row) => row.issueId)
              .filter((issueId) => !workspaceIssueIdSet.has(issueId)),
          ),
        ];
        if (externalQuestionIssueIds.length > 0) {
          const remainingOpen = await tx
            .selectDistinct({ issueId: questions.issueId })
            .from(questions)
            .where(
              and(
                inArray(questions.issueId, externalQuestionIssueIds),
                inArray(questions.status, ["open", "paused"]),
              ),
            );
          const stillNeedsInput = new Set(remainingOpen.map((row) => row.issueId));
          const toClear = externalQuestionIssueIds.filter(
            (issueId) => !stillNeedsInput.has(issueId),
          );
          if (toClear.length > 0) {
            await tx
              .update(issues)
              .set({ needsInput: false, updatedAt: sql`statement_timestamp()` })
              .where(and(inArray(issues.id, toClear), eq(issues.needsInput, true)));
          }
        }

        // 4. Review report retention rows, work session activities, work sessions
        // (cascades stream chunks), and runs (cascades run_model_changes and run_children).
        if (workspaceIssueIds.length > 0 || targetSessionIds.length > 0) {
          await tx
            .delete(reviewReports)
            .where(
              or(
                ...(workspaceIssueIds.length > 0
                  ? [inArray(reviewReports.issueId, workspaceIssueIds)]
                  : []),
                ...(targetSessionIds.length > 0
                  ? [inArray(reviewReports.workSessionId, targetSessionIds)]
                  : []),
              ),
            );
          await tx
            .delete(reviewCheckReports)
            .where(
              or(
                ...(workspaceIssueIds.length > 0
                  ? [inArray(reviewCheckReports.issueId, workspaceIssueIds)]
                  : []),
                ...(targetSessionIds.length > 0
                  ? [inArray(reviewCheckReports.workSessionId, targetSessionIds)]
                  : []),
              ),
            );
          await tx
            .delete(reviewAttemptTerminations)
            .where(
              or(
                ...(workspaceIssueIds.length > 0
                  ? [inArray(reviewAttemptTerminations.issueId, workspaceIssueIds)]
                  : []),
                ...(targetSessionIds.length > 0
                  ? [inArray(reviewAttemptTerminations.workSessionId, targetSessionIds)]
                  : []),
              ),
            );
        }
        if (targetSessionIds.length > 0 || workspaceRunIds.length > 0) {
          const activityClauses = [];
          if (targetSessionIds.length > 0) {
            activityClauses.push(inArray(workSessionActivities.workSessionId, targetSessionIds));
          }
          if (workspaceRunIds.length > 0) {
            activityClauses.push(inArray(workSessionActivities.runId, workspaceRunIds));
          }
          await tx.delete(workSessionActivities).where(or(...activityClauses));
        }
        if (targetSessionIds.length > 0) {
          await tx.delete(workSessions).where(inArray(workSessions.id, targetSessionIds));
        }
        if (workspaceRunIds.length > 0) {
          await tx.delete(runs).where(inArray(runs.id, workspaceRunIds));
        }

        // 5. Notifications, webhook deliveries (including deliveries in other workspaces
        // referencing activities of transferred projects), webhooks, and project activity.
        if (workspaceProjectIds.length > 0) {
          await tx
            .delete(notifications)
            .where(inArray(notifications.projectId, workspaceProjectIds));
        }
        if (workspaceWebhookIds.length > 0 || workspaceActivityIds.length > 0) {
          const deliveryClauses = [];
          if (workspaceWebhookIds.length > 0) {
            deliveryClauses.push(inArray(webhookDeliveries.webhookId, workspaceWebhookIds));
          }
          if (workspaceActivityIds.length > 0) {
            deliveryClauses.push(inArray(webhookDeliveries.activityId, workspaceActivityIds));
          }
          await tx.delete(webhookDeliveries).where(or(...deliveryClauses));
        }
        await tx.delete(webhooks).where(eq(webhooks.workspaceId, workspaceId));
        if (workspaceProjectIds.length > 0) {
          await tx
            .delete(projectActivity)
            .where(inArray(projectActivity.projectId, workspaceProjectIds));
        }

        // 6. Issue child tables, issues (clear parent_issue_id self-FK first), knowledge, attachments.
        if (workspaceIssueIds.length > 0) {
          await tx
            .delete(issueDependencies)
            .where(
              or(
                inArray(issueDependencies.issueId, workspaceIssueIds),
                inArray(issueDependencies.blockedByIssueId, workspaceIssueIds),
              ),
            );
          await tx.delete(issueComments).where(inArray(issueComments.issueId, workspaceIssueIds));
          await tx.delete(issueLinks).where(inArray(issueLinks.issueId, workspaceIssueIds));
          await tx
            .update(issues)
            .set({ parentIssueId: null })
            .where(inArray(issues.parentIssueId, workspaceIssueIds));
          await tx.delete(issues).where(inArray(issues.id, workspaceIssueIds));
        }
        if (workspaceProjectIds.length > 0) {
          await tx
            .delete(knowledgeEntries)
            .where(inArray(knowledgeEntries.projectId, workspaceProjectIds));
          await tx.delete(attachments).where(inArray(attachments.projectId, workspaceProjectIds));
        }

        // 7. Project access, workspace invitations, agent API keys, transfer authorizations.
        if (workspaceProjectIds.length > 0) {
          await tx
            .delete(projectAccessGrants)
            .where(inArray(projectAccessGrants.projectId, workspaceProjectIds));
        }
        const accessEventCondition =
          workspaceProjectIds.length > 0
            ? or(
                eq(projectAccessEvents.workspaceId, workspaceId),
                inArray(projectAccessEvents.projectId, workspaceProjectIds),
              )
            : eq(projectAccessEvents.workspaceId, workspaceId);
        await tx.delete(projectAccessEvents).where(accessEventCondition);

        if (workspaceProjectIds.length > 0) {
          await tx
            .delete(workspaceInvitationGrants)
            .where(inArray(workspaceInvitationGrants.projectId, workspaceProjectIds));
        }
        await tx
          .delete(workspaceInvitations)
          .where(eq(workspaceInvitations.workspaceId, workspaceId));

        if (workspaceProjectIds.length > 0) {
          await tx
            .delete(agentApiKeyProjects)
            .where(inArray(agentApiKeyProjects.projectId, workspaceProjectIds));
        }
        await tx.delete(agentKeyEvents).where(eq(agentKeyEvents.workspaceId, workspaceId));
        await tx
          .delete(agentApiKeyRequests)
          .where(eq(agentApiKeyRequests.workspaceId, workspaceId));
        await tx.delete(agentApiKeys).where(eq(agentApiKeys.workspaceId, workspaceId));

        const transferDeleteCondition =
          workspaceProjectIds.length > 0
            ? or(
                transferCondition,
                inArray(projectTransferAuthorizations.projectId, workspaceProjectIds),
              )
            : transferCondition;
        await tx.delete(projectTransferAuthorizations).where(transferDeleteCondition);

        // 8. Projects, workspace events, memberships, and the workspace itself.
        if (workspaceProjectIds.length > 0) {
          await tx.delete(projects).where(inArray(projects.id, workspaceProjectIds));
        }
        await tx.delete(workspaceEvents).where(eq(workspaceEvents.workspaceId, workspaceId));
        await tx
          .delete(workspaceMemberships)
          .where(eq(workspaceMemberships.workspaceId, workspaceId));
        await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));

        // 9. Mark released attachment and session-stream stored_objects as deleted
        // in ascending id order so the object-storage sweeper reclaims the blobs.
        const releasedObjectCount = await releaseWorkspaceStoredObjects(
          tx,
          streamObjectIds,
          attachmentObjectIds,
        );

        return {
          projectCount: workspaceProjectIds.length,
          releasedObjectCount,
        };
      });
      log?.info("workspace_deleted", {
        workspaceId,
        actorHumanId: actor.humanId,
        projectCount: summary.projectCount,
        releasedObjectCount: summary.releasedObjectCount,
      });
    },
  };
}
