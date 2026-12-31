import { z } from "zod";
import { DispatchId, RunnerHostId, RunnerId, UserCode } from "./runners.ts";
import { WorkspaceInvitationToken } from "./workspaces.ts";

/** A bounded opaque resource id carried in a REST path parameter. */
export const ResourceId = z.string().min(1).max(200);
export type ResourceId = z.infer<typeof ResourceId>;

export const WorkspaceParams = z.object({ workspaceId: ResourceId });
export type WorkspaceParams = z.infer<typeof WorkspaceParams>;

export const ProjectParams = z.object({ projectId: ResourceId });
export type ProjectParams = z.infer<typeof ProjectParams>;

export const IssueParams = z.object({ issueId: ResourceId });
export type IssueParams = z.infer<typeof IssueParams>;

export const AgentParams = z.object({ agentId: ResourceId });
export type AgentParams = z.infer<typeof AgentParams>;

export const AgentKeyParams = z.object({ keyId: ResourceId });
export type AgentKeyParams = z.infer<typeof AgentKeyParams>;

export const InvitationParams = z.object({ invitationId: ResourceId });
export type InvitationParams = z.infer<typeof InvitationParams>;

export const NotificationParams = z.object({ notificationId: ResourceId });
export type NotificationParams = z.infer<typeof NotificationParams>;

export const HumanParams = z.object({ humanId: ResourceId });
export type HumanParams = z.infer<typeof HumanParams>;

export const LabelParams = z.object({ labelId: ResourceId });
export type LabelParams = z.infer<typeof LabelParams>;

export const KnowledgeEntryParams = z.object({ entryId: ResourceId });
export type KnowledgeEntryParams = z.infer<typeof KnowledgeEntryParams>;

export const WorkspaceMemberParams = WorkspaceParams.extend({ humanId: ResourceId });
export type WorkspaceMemberParams = z.infer<typeof WorkspaceMemberParams>;

export const WorkspaceInvitationParams = WorkspaceParams.extend({ invitationId: ResourceId });
export type WorkspaceInvitationParams = z.infer<typeof WorkspaceInvitationParams>;

export const WorkspaceKeyParams = WorkspaceParams.extend({ keyId: ResourceId });
export type WorkspaceKeyParams = z.infer<typeof WorkspaceKeyParams>;

export const WebhookParams = WorkspaceParams.extend({ webhookId: ResourceId });
export type WebhookParams = z.infer<typeof WebhookParams>;

export const IssueDependencyParams = IssueParams.extend({ blockedByIssueId: ResourceId });
export type IssueDependencyParams = z.infer<typeof IssueDependencyParams>;

export const IssueLinkParams = IssueParams.extend({ linkId: ResourceId });
export type IssueLinkParams = z.infer<typeof IssueLinkParams>;

export const IssueLabelParams = IssueParams.extend({ labelId: ResourceId });
export type IssueLabelParams = z.infer<typeof IssueLabelParams>;

export const ProjectAccessParams = ProjectParams.extend({ humanId: ResourceId });
export type ProjectAccessParams = z.infer<typeof ProjectAccessParams>;

export const AttachmentParams = ProjectParams.extend({ attachmentId: ResourceId });
export type AttachmentParams = z.infer<typeof AttachmentParams>;

export const RunnerUserCodeParams = z.object({ userCode: UserCode });
export type RunnerUserCodeParams = z.infer<typeof RunnerUserCodeParams>;

export const RunnerHostParams = z.object({ hostId: RunnerHostId });
export type RunnerHostParams = z.infer<typeof RunnerHostParams>;

export const RunnerParams = z.object({ runnerId: RunnerId });
export type RunnerParams = z.infer<typeof RunnerParams>;

export const ReviewPreflightParams = IssueParams.extend({ preflightId: ResourceId });
export type ReviewPreflightParams = z.infer<typeof ReviewPreflightParams>;

export const RunnerReviewPreflightParams = RunnerParams.extend({ preflightId: ResourceId });
export type RunnerReviewPreflightParams = z.infer<typeof RunnerReviewPreflightParams>;

export const FixCommitPreflightParams = IssueParams.extend({ preflightId: ResourceId });
export type FixCommitPreflightParams = z.infer<typeof FixCommitPreflightParams>;

export const RunnerFixCommitPreflightParams = RunnerParams.extend({ preflightId: ResourceId });
export type RunnerFixCommitPreflightParams = z.infer<typeof RunnerFixCommitPreflightParams>;

export const DispatchAcceptParams = z.object({ runnerId: RunnerId, dispatchId: DispatchId });
export type DispatchAcceptParams = z.infer<typeof DispatchAcceptParams>;

export const DispatchParams = z.object({ dispatchId: DispatchId });
export type DispatchParams = z.infer<typeof DispatchParams>;

export const ListAgentKeysQuery = z.object({ workspaceId: z.string().min(1).optional() });
export type ListAgentKeysQuery = z.infer<typeof ListAgentKeysQuery>;

export const AvatarQuery = z.object({ v: z.string().optional() });
export type AvatarQuery = z.infer<typeof AvatarQuery>;

export const WorkspaceInvitationPreviewQuery = z.object({ token: WorkspaceInvitationToken });
export type WorkspaceInvitationPreviewQuery = z.infer<typeof WorkspaceInvitationPreviewQuery>;

export const AvatarHeaders = z.object({
  ETag: z.string(),
  "Cache-Control": z.string(),
  "X-Content-Type-Options": z.string(),
});
export type AvatarHeaders = z.infer<typeof AvatarHeaders>;

export const AttachmentDownloadHeaders = z.object({
  "Content-Type": z.string(),
  "Content-Disposition": z.string(),
  "Content-Length": z.string(),
  "Cache-Control": z.string(),
  "X-Content-Type-Options": z.string(),
});
export type AttachmentDownloadHeaders = z.infer<typeof AttachmentDownloadHeaders>;

export const RetryAfterHeaders = z.object({ "Retry-After": z.string() });
export type RetryAfterHeaders = z.infer<typeof RetryAfterHeaders>;
