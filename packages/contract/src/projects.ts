import { z } from "zod";
import { AttachmentMetadata } from "./attachments.ts";
import { AvatarUrl } from "./auth.ts";
import { Email, Handle, Timestamp, WorkspaceKind } from "./common.ts";
import {
  ExpectedReview,
  IssueReviewExpectation,
  ReviewCancellation,
  ReviewInterruption,
} from "./review.ts";








export const ProjectAccessLevel = z
  .enum(["read", "contribute", "manage"])
  .meta({ id: "ProjectAccessLevel" });
export type ProjectAccessLevel = z.infer<typeof ProjectAccessLevel>;





export const IssueStatus = z
  .enum(["backlog", "todo", "in_progress", "review", "done", "cancelled"])
  .meta({ id: "IssueStatus" });
export type IssueStatus = z.infer<typeof IssueStatus>;


export const TERMINAL_ISSUE_STATUSES = ["done", "cancelled"] as const;
export function isTerminalIssueStatus(status: IssueStatus): boolean {
  return status === "done" || status === "cancelled";
}



export const IssuePriority = z.enum(["urgent", "high", "medium", "low", "none"]).meta({
  id: "IssuePriority",
});
export type IssuePriority = z.infer<typeof IssuePriority>;




export const IssueSortOrder = z.number().finite().meta({ id: "IssueSortOrder" });
export type IssueSortOrder = z.infer<typeof IssueSortOrder>;





/** An issue's accountable human. Execution is tracked separately by work sessions. */
export const AssigneeHumanId = z.string().trim().min(1).max(200).meta({ id: "AssigneeHumanId" });
export type AssigneeHumanId = z.infer<typeof AssigneeHumanId>;



export const ISSUE_SORT_STEP = 65535;






export const FallbackPolicy = z
  .enum(["require_human", "fallback_allowed"])
  .meta({ id: "FallbackPolicy" });
export type FallbackPolicy = z.infer<typeof FallbackPolicy>;

/** Default status for issues an agent creates without an explicit status. */
export const AgentIntakeStatus = z
  .enum(["backlog", "todo"])
  .meta({ id: "AgentIntakeStatus" });
export type AgentIntakeStatus = z.infer<typeof AgentIntakeStatus>;


export const FallbackPolicyOverride = FallbackPolicy.nullable().meta({
  id: "FallbackPolicyOverride",
});
export type FallbackPolicyOverride = z.infer<typeof FallbackPolicyOverride>;



export const ProjectActivityType = z
  .enum([
    "project_created",
    "project_renamed",
    "project_fallback_policy_changed",
    "project_deleted",
    "project_restored",
    "issue_created",
    "issue_edited",
    "issue_commented",
    
    
    
    "issue_review_handoff",
    "issue_review_report",
    "issue_review_failed",
    "issue_review_cancelled",
    "issue_review_expired",
    "issue_closed",
    "issue_reopened",
    "issue_dependency_added",
    "issue_dependency_removed",
    "issue_link_added",
    "issue_link_removed",
    "issue_question_asked",
    "issue_question_answered",
    "issue_question_paused",
    "issue_question_fallback_used",
    "issue_question_follow_up",
    "issue_fallback_policy_override_changed",
    "issue_stop_requested",
    "issue_session_expired",
    
    
    "project_label_created",
    "project_label_edited",
    "project_label_deleted",
    "issue_label_added",
    "issue_label_removed",
    "issue_parent_changed",
    
    
    "issue_deleted",
    "issue_restored",
    "knowledge_created",
    "knowledge_edited",
    "knowledge_deleted",
    "knowledge_restored",
  ])
  .meta({ id: "ProjectActivityType" });
export type ProjectActivityType = z.infer<typeof ProjectActivityType>;







export const Actor = z
  .object({
    humanId: z.string().nullable().optional(),
    email: Email.nullable().optional(),
    handle: Handle.nullable().optional(),
    agentId: z.string().nullable().optional(),
    agentName: z.string().nullable().optional(),
    /** Display name (email) of the human who owns this agent; omitted for human actors. */
    ownerDisplayName: z.string().nullable().optional(),
    displayName: z.string(),
    deactivated: z.boolean().optional(),
    agentDeleted: z.boolean().optional(),
    /** The human's current profile photo; null for agents and humans without one. */
    avatarUrl: AvatarUrl.nullable(),
  })
  .meta({ id: "Actor" });
export type Actor = z.infer<typeof Actor>;



/** Human-only assignee summary; agents are execution, never the assignee. */
export const IssueAssignee = z
  .object({
    humanId: z.string(),
    displayName: z.string(),
    /** The human's profile photo; null when none is uploaded. */
    avatarUrl: AvatarUrl.nullable(),
  })
  .nullable()
  .meta({ id: "IssueAssignee" });
export type IssueAssignee = z.infer<typeof IssueAssignee>;

/**
 * Assignee diffs in project activity keep their historical `Actor` shape:
 * agent-assigned issues from before the human-only model still render.
 */
export const IssueAssigneeChange = z
  .union([Actor, z.object({ humanId: z.string(), displayName: z.string() })])
  .nullable()
  .meta({ id: "IssueAssigneeChange" });
export type IssueAssigneeChange = z.infer<typeof IssueAssigneeChange>;



export const ProjectKey = z
  .string()
  .regex(/^[A-Z][A-Z0-9]{1,9}$/, "Use 2-10 uppercase letters or digits, starting with a letter.")
  .meta({ id: "ProjectKey" });
export type ProjectKey = z.infer<typeof ProjectKey>;

export const PROJECT_DESCRIPTION_MAX_LENGTH = 350;

export const ProjectDescription = z
  .string()
  .trim()
  .max(
    PROJECT_DESCRIPTION_MAX_LENGTH,
    `Keep the description under ${PROJECT_DESCRIPTION_MAX_LENGTH} characters.`,
  )
  .meta({ id: "ProjectDescription" });
export type ProjectDescription = z.infer<typeof ProjectDescription>;

export const Project = z
  .object({
    id: z.string(),
    workspaceId: z.string(),
    name: z.string(),
    description: z.string(),

    key: ProjectKey,
    createdAt: Timestamp,
    createdBy: Actor,


    workspaceKind: WorkspaceKind,


    accessLevel: ProjectAccessLevel,

    fallbackPolicy: FallbackPolicy,
    agentIntakeStatus: AgentIntakeStatus,

    openCount: z.int().nonnegative(),
    inReviewCount: z.int().nonnegative(),
    activeAgentCount: z.int().nonnegative(),
  })
  .meta({ id: "Project" });
export type Project = z.infer<typeof Project>;

export const ProjectsResponse = z.array(Project).meta({ id: "ProjectsResponse" });
export type ProjectsResponse = z.infer<typeof ProjectsResponse>;

export const TrashedProject = Project.extend({
  deletedAt: Timestamp,
  deletedByHumanId: z.string(),
}).meta({ id: "TrashedProject" });
export type TrashedProject = z.infer<typeof TrashedProject>;

export const TrashedProjectsResponse = z.array(TrashedProject).meta({
  id: "TrashedProjectsResponse",
});
export type TrashedProjectsResponse = z.infer<typeof TrashedProjectsResponse>;

/** Counts of records permanently scrubbed by a manual Trash purge. */
export const PurgeResult = z
  .object({
    purgedProjects: z.int().nonnegative(),
    purgedIssues: z.int().nonnegative(),
    purgedKnowledge: z.int().nonnegative(),
  })
  .meta({ id: "PurgeResult" });
export type PurgeResult = z.infer<typeof PurgeResult>;

export const TrashPurgeScope = z
  .enum(["all", "issues", "knowledge"])
  .meta({ id: "TrashPurgeScope" });
export type TrashPurgeScope = z.infer<typeof TrashPurgeScope>;

export const EmptyProjectTrashRequest = z
  .object({ scope: TrashPurgeScope.optional() })
  .meta({ id: "EmptyProjectTrashRequest" });
export type EmptyProjectTrashRequest = z.infer<typeof EmptyProjectTrashRequest>;

export const CreateProjectRequest = z
  .object({
    name: z.string().trim().min(1, "Name the project.").max(120),
    description: ProjectDescription.optional(),


    key: ProjectKey.optional(),
  })
  .meta({ id: "CreateProjectRequest" });
export type CreateProjectRequest = z.infer<typeof CreateProjectRequest>;





export const UpdateProjectRequest = z
  .object({
    name: z.string().trim().min(1, "Name the project.").max(120),
    description: ProjectDescription.optional(),
    key: ProjectKey.optional(),
  })
  .meta({ id: "UpdateProjectRequest" });
export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequest>;



export const SetProjectFallbackPolicyRequest = z
  .object({ fallbackPolicy: FallbackPolicy })
  .meta({ id: "SetProjectFallbackPolicyRequest" });
export type SetProjectFallbackPolicyRequest = z.infer<typeof SetProjectFallbackPolicyRequest>;

export const SetProjectAgentIntakeStatusRequest = z
  .object({ agentIntakeStatus: AgentIntakeStatus })
  .meta({ id: "SetProjectAgentIntakeStatusRequest" });
export type SetProjectAgentIntakeStatusRequest = z.infer<
  typeof SetProjectAgentIntakeStatusRequest
>;




export const ProjectAccessGrant = z
  .object({
    humanId: z.string(),
    email: Email,
    level: ProjectAccessLevel,
    grantedBy: Actor,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "ProjectAccessGrant" });
export type ProjectAccessGrant = z.infer<typeof ProjectAccessGrant>;

export const ProjectAccessGrantsResponse = z
  .array(ProjectAccessGrant)
  .meta({ id: "ProjectAccessGrantsResponse" });
export type ProjectAccessGrantsResponse = z.infer<typeof ProjectAccessGrantsResponse>;

export const ProjectAccessHumanIds = z
  .array(z.string())
  .meta({ id: "ProjectAccessHumanIds" });
export type ProjectAccessHumanIds = z.infer<typeof ProjectAccessHumanIds>;

/** A workspace member who could still be granted access to a project. */
export const ProjectAccessCandidate = z
  .object({
    humanId: z.string(),
    email: Email,
    displayName: z.string().nullable(),
    avatarUrl: AvatarUrl.nullable(),
  })
  .meta({ id: "ProjectAccessCandidate" });
export type ProjectAccessCandidate = z.infer<typeof ProjectAccessCandidate>;

export const ProjectAccessCandidatesResponse = z
  .array(ProjectAccessCandidate)
  .meta({ id: "ProjectAccessCandidatesResponse" });
export type ProjectAccessCandidatesResponse = z.infer<typeof ProjectAccessCandidatesResponse>;




export const SetProjectAccessRequest = z
  .object({
    email: Email,
    level: ProjectAccessLevel,
  })
  .meta({ id: "SetProjectAccessRequest" });
export type SetProjectAccessRequest = z.infer<typeof SetProjectAccessRequest>;




export const ProjectAccessEventType = z
  .enum(["project_access_granted", "project_access_level_changed", "project_access_revoked"])
  .meta({ id: "ProjectAccessEventType" });
export type ProjectAccessEventType = z.infer<typeof ProjectAccessEventType>;




export const LabelColor = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, "Use a six-digit hex color such as #ff0000.")
  .meta({ id: "LabelColor" });
export type LabelColor = z.infer<typeof LabelColor>;

export const ProjectLabel = z
  .object({
    id: z.string(),
    projectId: z.string(),
    name: z.string(),
    color: LabelColor,
    createdAt: Timestamp,
    updatedAt: Timestamp,
    createdBy: Actor,
  })
  .meta({ id: "ProjectLabel" });
export type ProjectLabel = z.infer<typeof ProjectLabel>;

export const ProjectLabelsResponse = z
  .array(ProjectLabel)
  .meta({ id: "ProjectLabelsResponse" });
export type ProjectLabelsResponse = z.infer<typeof ProjectLabelsResponse>;

export const CreateProjectLabelRequest = z
  .object({
    name: z.string().trim().min(1, "Name the label.").max(50),
    color: LabelColor,
  })
  .meta({ id: "CreateProjectLabelRequest" });
export type CreateProjectLabelRequest = z.infer<typeof CreateProjectLabelRequest>;



export const UpdateProjectLabelRequest = z
  .object({
    name: z.string().trim().min(1, "Name the label.").max(50).optional(),
    color: LabelColor.optional(),
  })
  .meta({ id: "UpdateProjectLabelRequest" });
export type UpdateProjectLabelRequest = z.infer<typeof UpdateProjectLabelRequest>;





export const Issue = z
  .object({
    id: z.string(),
    projectId: z.string(),
    number: z.int().positive(),
    identifier: z.string(),
    title: z.string(),
    body: z.string(),
    status: IssueStatus,
    priority: IssuePriority,
    sortOrder: IssueSortOrder,
    
    
    needsInput: z.boolean(),
    
    
    assignee: IssueAssignee,
    createdAt: Timestamp,
    updatedAt: Timestamp,
    closedAt: Timestamp.nullable(),
    createdBy: Actor,
    updatedBy: Actor,
    
    
    fallbackPolicyOverride: FallbackPolicyOverride,
    effectiveFallbackPolicy: FallbackPolicy,
    
    
    
    parentIssueId: z.string().nullable(),
    labels: z.array(ProjectLabel),
    /** Ids of issues that currently block this one. Loaded with the issue list. */
    blockedByIds: z.array(z.string()),
  })
  .meta({ id: "Issue" });
export type Issue = z.infer<typeof Issue>;

export const IssuesResponse = z.array(Issue).meta({ id: "IssuesResponse" });
export type IssuesResponse = z.infer<typeof IssuesResponse>;




export const IssueLinkKind = z.enum(["pr", "commit", "doc", "link"]).meta({ id: "IssueLinkKind" });
export type IssueLinkKind = z.infer<typeof IssueLinkKind>;




export const IssueLinkUrl = z
  .url()
  .max(2048)
  .refine(
    (value) => {
      const protocol = new URL(value).protocol;
      return protocol === "http:" || protocol === "https:";
    },
    { message: "Only http and https links are allowed." },
  )
  .meta({ id: "IssueLinkUrl" });
export type IssueLinkUrl = z.infer<typeof IssueLinkUrl>;

export const IssueLink = z
  .object({
    id: z.string(),
    issueId: z.string(),
    url: IssueLinkUrl,
    title: z.string(),
    kind: IssueLinkKind,
    createdAt: Timestamp,
    createdBy: Actor,
  })
  .meta({ id: "IssueLink" });
export type IssueLink = z.infer<typeof IssueLink>;

export const CreateIssueLinkRequest = z
  .object({
    url: IssueLinkUrl,
    title: z.string().trim().min(1, "Give the link a title.").max(200),
    kind: IssueLinkKind,
  })
  .meta({ id: "CreateIssueLinkRequest" });
export type CreateIssueLinkRequest = z.infer<typeof CreateIssueLinkRequest>;



export const IssueDetail = Issue.extend({
  links: z.array(IssueLink),
  attachments: z.array(AttachmentMetadata),
}).meta({ id: "IssueDetail" });
export type IssueDetail = z.infer<typeof IssueDetail>;



export const IssueBody = z.string().max(100_000).meta({ id: "IssueBody" });
export type IssueBody = z.infer<typeof IssueBody>;

export const CreateIssueRequest = z
  .object({
    title: z.string().trim().min(1, "Give the issue a title.").max(200),
    body: IssueBody.optional(),
    
    status: IssueStatus.optional(),
    priority: IssuePriority.optional(),
    sortOrder: IssueSortOrder.optional(),
    
    assigneeHumanId: AssigneeHumanId.nullable().optional(),
    labelIds: z.array(z.string().trim().min(1).max(200)).optional(),
    
    parentIssueId: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .meta({ id: "CreateIssueRequest" });
export type CreateIssueRequest = z.infer<typeof CreateIssueRequest>;




export const UpdateIssueRequest = z
  .object({
    title: z.string().trim().min(1, "Give the issue a title.").max(200).optional(),
    body: IssueBody.optional(),
    status: IssueStatus.optional(),
    priority: IssuePriority.optional(),
    sortOrder: IssueSortOrder.optional(),
    
    
    assigneeHumanId: AssigneeHumanId.nullable().optional(),
    
    parentIssueId: z.string().trim().min(1).max(200).nullable().optional(),
    /** Expected Review visit, target and attempt; mismatch is 409 `review_conflict`. */
    expectedReview: ExpectedReview.optional(),
  })
  .meta({ id: "UpdateIssueRequest" });
export type UpdateIssueRequest = z.infer<typeof UpdateIssueRequest>;





export const SetIssueFallbackPolicyRequest = z
  .object({ override: FallbackPolicyOverride })
  .meta({ id: "SetIssueFallbackPolicyRequest" });
export type SetIssueFallbackPolicyRequest = z.infer<typeof SetIssueFallbackPolicyRequest>;




export const IssueDependency = z
  .object({
    issueId: z.string(),
    blockedByIssueId: z.string(),
    createdAt: Timestamp,
    createdBy: Actor,
  })
  .meta({ id: "IssueDependency" });
export type IssueDependency = z.infer<typeof IssueDependency>;



export const AddBlockedByRequest = z
  .object({
    blockedByIssueId: z.string().trim().min(1, "Choose the blocking issue.").max(200),
  })
  .meta({ id: "AddBlockedByRequest" });
export type AddBlockedByRequest = z.infer<typeof AddBlockedByRequest>;

export const IssueComment = z
  .object({
    id: z.string(),
    issueId: z.string(),
    body: z.string(),
    createdAt: Timestamp,
    author: Actor,
    attachments: z.array(AttachmentMetadata),
  })
  .meta({ id: "IssueComment" });
export type IssueComment = z.infer<typeof IssueComment>;

export const IssueCommentsResponse = z
  .array(IssueComment)
  .meta({ id: "IssueCommentsResponse" });
export type IssueCommentsResponse = z.infer<typeof IssueCommentsResponse>;

export const CreateIssueCommentRequest = z
  .object({
    body: z.string().trim().min(1, "Write a comment.").max(20_000),
  })
  .meta({ id: "CreateIssueCommentRequest" });
export type CreateIssueCommentRequest = z.infer<typeof CreateIssueCommentRequest>;

export const REVIEW_QUEUE_ACCEPT_MAX = 200;

export const ReviewQueueItem = z
  .object({
    id: z.string(),
    identifier: z.string(),
    title: z.string(),
    projectId: z.string(),
    projectKey: z.string(),
    projectName: z.string(),
    priority: IssuePriority,
    labels: z.array(ProjectLabel),
    assignee: IssueAssignee,
    needsInput: z.boolean(),
    updatedAt: Timestamp,
    actor: Actor.nullable(),
    /** The open Review visit id, when the issue has one; lets bulk actions fence expectations (#409). */
    visitId: z.string().nullable().optional(),
    /** The open review attempt's queued/running warning, when one exists (#409). */
    interruption: ReviewInterruption.nullable(),
  })
  .meta({ id: "ReviewQueueItem" });
export type ReviewQueueItem = z.infer<typeof ReviewQueueItem>;

export const ReviewQueueResponse = z
  .object({
    waitingOnYou: z.array(ReviewQueueItem),
    everyoneElse: z.array(ReviewQueueItem),
    waitingOnYouCount: z.int().nonnegative(),
    everyoneElseCount: z.int().nonnegative(),
    totalCount: z.int().nonnegative(),
  })
  .meta({ id: "ReviewQueueResponse" });
export type ReviewQueueResponse = z.infer<typeof ReviewQueueResponse>;

export const AcceptReviewQueueRequest = z
  .object({
    issueIds: z
      .array(z.string().trim().min(1).max(200))
      .min(1, "Choose at least one issue.")
      .max(REVIEW_QUEUE_ACCEPT_MAX),
    /**
     * Full selection expectation map. When supplied it must name exactly the
     * selected issues; each expected visit, target and attempt is validated
     * under lock before any issue changes.
     */
    expectedReviews: z
      .array(IssueReviewExpectation)
      .max(REVIEW_QUEUE_ACCEPT_MAX)
      .refine((rows) => new Set(rows.map((row) => row.issueId)).size === rows.length, {
        message: "Include at most one expected review per issue.",
      })
      .optional(),
  })
  .meta({ id: "AcceptReviewQueueRequest" });
export type AcceptReviewQueueRequest = z.infer<typeof AcceptReviewQueueRequest>;

export const AcceptReviewQueueResponse = z
  .object({
    acceptedIds: z.array(z.string()),
    acceptedCount: z.int().nonnegative(),
    /** Open review attempts cancelled by this acceptance (#409). */
    cancelledReviews: z.array(ReviewCancellation),
  })
  .meta({ id: "AcceptReviewQueueResponse" });
export type AcceptReviewQueueResponse = z.infer<typeof AcceptReviewQueueResponse>;

export const SendBackIssueRequest = z
  .object({
    body: z
      .string()
      .trim()
      .min(1, "Write a comment explaining what should change.")
      .max(20_000),
    expectedReview: ExpectedReview.optional(),
  })
  .meta({ id: "SendBackIssueRequest" });
export type SendBackIssueRequest = z.infer<typeof SendBackIssueRequest>;

/**
 * An immutable snapshot of an issue's title and body. Editing either field
 * appends a revision; labels, priority, assignment and comments never do.
 */
export const IssueRequirementsRevision = z
  .object({
    id: z.string(),
    issueId: z.string(),
    revision: z.int().positive(),
    title: z.string(),
    body: z.string(),
    createdAt: Timestamp,
    /** Null for the migration backfill or when the author account was deleted. */
    createdBy: Actor.nullable(),
  })
  .meta({ id: "IssueRequirementsRevision" });
export type IssueRequirementsRevision = z.infer<typeof IssueRequirementsRevision>;

/** How an issue entered Review: a runner handoff, a human move, or the backfill. */
export const IssueReviewVisitSource = z
  .enum(["handoff", "manual", "backfill"])
  .meta({ id: "IssueReviewVisitSource" });
export type IssueReviewVisitSource = z.infer<typeof IssueReviewVisitSource>;

/** Why a visit ended. Trash hides retained context; purge deletes it. */
export const IssueReviewVisitExitReason = z
  .enum(["accepted", "sent_back", "moved"])
  .meta({ id: "IssueReviewVisitExitReason" });
export type IssueReviewVisitExitReason = z.infer<typeof IssueReviewVisitExitReason>;

/**
 * How the handoff comparison for a visit was captured (#405). `captured` is a
 * clean worktree with a final commit, `awaiting_commit` is a preserved dirty
 * worktree, and `manual` means a human must select revisions themselves.
 */
export const ReviewHandoffState = z
  .enum(["captured", "awaiting_commit", "manual"])
  .meta({ id: "ReviewHandoffState" });
export type ReviewHandoffState = z.infer<typeof ReviewHandoffState>;

/** Why a handoff has no usable comparison. `session_ended` is an early stop. */
export const ReviewHandoffReason = z
  .enum(["capture_failed", "no_commit", "session_ended"])
  .meta({ id: "ReviewHandoffReason" });
export type ReviewHandoffReason = z.infer<typeof ReviewHandoffReason>;

/** A full Git object ID: SHA-1 (40) or SHA-256 (64) lowercase hex. */
export const ReviewHandoffCommit = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
  .meta({ id: "ReviewHandoffCommit" });
export type ReviewHandoffCommit = z.infer<typeof ReviewHandoffCommit>;

/**
 * What an implementation runner reports before its worktree is torn down.
 * The runner never commits or pushes; a dirty worktree reports only its base
 * and stays awaiting a human commit.
 */
export const ReviewHandoffCapture = z
  .discriminatedUnion("state", [
    z.object({
      state: z.literal("captured"),
      baseCommit: ReviewHandoffCommit,
      headCommit: ReviewHandoffCommit,
      branchName: z.string().min(1).max(255).nullable(),
    }),
    z.object({
      state: z.literal("awaiting_commit"),
      baseCommit: ReviewHandoffCommit,
      branchName: z.string().min(1).max(255).nullable(),
    }),
    z.object({
      state: z.literal("manual"),
      reason: ReviewHandoffReason,
    }),
  ])
  .meta({ id: "ReviewHandoffCapture" });
export type ReviewHandoffCapture = z.infer<typeof ReviewHandoffCapture>;

/**
 * The stored handoff comparison linked to one Review visit and its source
 * Dispatch. `sourceRunnerOwner` receives the dirty-handoff instruction; the
 * server and reviewer gain no Git write permission.
 */
export const IssueReviewHandoff = z
  .object({
    id: z.string(),
    state: ReviewHandoffState,
    reason: ReviewHandoffReason.nullable(),
    baseCommit: ReviewHandoffCommit.nullable(),
    headCommit: ReviewHandoffCommit.nullable(),
    branchName: z.string().nullable(),
    sourceDispatchId: z.string().nullable(),
    sourceRunnerId: z.string().nullable(),
    sourceRunnerName: z.string().nullable(),
    sourceRunnerOwner: Actor.nullable(),
    /** The implementation attempt's surface when its source Dispatch is known (#411). */
    sourceAgentId: z.string().nullable().optional(),
    sourceAgentName: z.string().nullable().optional(),
    sourceHarness: z.string().nullable().optional(),
    sourceModel: z.string().nullable().optional(),
    capturedAt: Timestamp,
  })
  .meta({ id: "IssueReviewHandoff" });
export type IssueReviewHandoff = z.infer<typeof IssueReviewHandoff>;

/**
 * One continuous stay in Review. Every entry, including a human move, opens a
 * new visit that freezes the requirements revision and the discussion boundary
 * it was dispatched with.
 */
export const IssueReviewVisit = z
  .object({
    id: z.string(),
    issueId: z.string(),
    sequence: z.int().positive(),
    source: IssueReviewVisitSource,
    enteredAt: Timestamp,
    exitedAt: Timestamp.nullable(),
    exitReason: IssueReviewVisitExitReason.nullable(),
    requirements: IssueRequirementsRevision,
    /** Comments at or before this instant belong to the visit's discussion. */
    discussionBoundary: Timestamp,
    commentsBeforeBoundary: z.int().nonnegative(),
    newerComments: z.int().nonnegative(),
    /** Newest comment included before the visit's discussion boundary. */
    latestCommentAt: Timestamp.nullable(),
    /** True when the issue's title or body changed after this visit began. */
    requirementsChanged: z.boolean(),
    /** The captured handoff comparison for this visit, when one exists. */
    handoff: IssueReviewHandoff.nullable(),
  })
  .meta({ id: "IssueReviewVisit" });
export type IssueReviewVisit = z.infer<typeof IssueReviewVisit>;

/** Newest visits returned by the Review context; older history stays stored. */
export const REVIEW_VISIT_HISTORY_LIMIT = 50;

/** The issue's current requirements and its recent visits to Review, newest first. */
export const IssueReviewContext = z
  .object({
    issueId: z.string(),
    currentRequirements: IssueRequirementsRevision,
    visitCount: z.int().nonnegative(),
    visits: z.array(IssueReviewVisit),
    /** The current open review attempt warning, or null when none is open (#409). */
    interruption: ReviewInterruption.nullable(),
  })
  .meta({ id: "IssueReviewContext" });
export type IssueReviewContext = z.infer<typeof IssueReviewContext>;


export const KnowledgeTag = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,47}$/,
    "Use a lowercase slug tag: letters, digits or hyphens, starting with a letter or digit, up to 48 characters.",
  )
  .meta({ id: "KnowledgeTag" });
export type KnowledgeTag = z.infer<typeof KnowledgeTag>;

export const KnowledgeTags = z
  .array(KnowledgeTag)
  .max(10, "Attach at most 10 tags.")
  .refine((tags) => new Set(tags).size === tags.length, {
    message: "Tags must be distinct.",
  })
  .meta({ id: "KnowledgeTags" });
export type KnowledgeTags = z.infer<typeof KnowledgeTags>;

/** Requested tag filters; duplicates are harmless because containment AND dedupes. */
export const KnowledgeTagFilter = z
  .array(KnowledgeTag)
  .max(10, "Filter by at most 10 tags.")
  .meta({ id: "KnowledgeTagFilter" });
export type KnowledgeTagFilter = z.infer<typeof KnowledgeTagFilter>;

export const KnowledgeEntry = z
  .object({
    id: z.string(),
    projectId: z.string(),
    title: z.string(),
    body: z.string(),
    tags: KnowledgeTags,
    createdAt: Timestamp,
    updatedAt: Timestamp,
    createdBy: Actor,
    updatedBy: Actor,
    attachments: z.array(AttachmentMetadata),
  })
  .meta({ id: "KnowledgeEntry" });
export type KnowledgeEntry = z.infer<typeof KnowledgeEntry>;

export const KnowledgeEntriesResponse = z
  .array(KnowledgeEntry)
  .meta({ id: "KnowledgeEntriesResponse" });
export type KnowledgeEntriesResponse = z.infer<typeof KnowledgeEntriesResponse>;

export const KnowledgeBody = z.string().max(100_000).meta({ id: "KnowledgeBody" });
export type KnowledgeBody = z.infer<typeof KnowledgeBody>;

export const ListKnowledgeQuery = z
  .object({
    q: z.string().max(500).optional(),
    // Hono collapses a single repeated query value to a scalar, so accept both
    // `?tag=one` and `?tag=one&tag=two` for the same validated tag array.
    tag: z.preprocess(
      (value) => (typeof value === "string" ? [value] : value),
      KnowledgeTagFilter.optional(),
    ),
  })
  .meta({ id: "ListKnowledgeQuery" });
export type ListKnowledgeQuery = z.infer<typeof ListKnowledgeQuery>;

export const CreateKnowledgeEntryRequest = z
  .object({
    title: z.string().trim().min(1, "Give the entry a title.").max(200),
    body: KnowledgeBody.optional(),
    tags: KnowledgeTags.optional(),
  })
  .meta({ id: "CreateKnowledgeEntryRequest" });
export type CreateKnowledgeEntryRequest = z.infer<typeof CreateKnowledgeEntryRequest>;

export const UpdateKnowledgeEntryRequest = z
  .object({
    title: z.string().trim().min(1, "Give the entry a title.").max(200).optional(),
    body: KnowledgeBody.optional(),
    tags: KnowledgeTags.optional(),
  })
  .meta({ id: "UpdateKnowledgeEntryRequest" });
export type UpdateKnowledgeEntryRequest = z.infer<typeof UpdateKnowledgeEntryRequest>;



export const ActivityLabel = z
  .object({
    id: z.string(),
    name: z.string(),
    color: z.string(),
  })
  .meta({ id: "ActivityLabel" });
export type ActivityLabel = z.infer<typeof ActivityLabel>;

const ActivityChange = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("status"), from: IssueStatus, to: IssueStatus }),
  z.object({ kind: z.literal("priority"), from: IssuePriority, to: IssuePriority }),
  z.object({ kind: z.literal("assignee"), from: IssueAssigneeChange, to: IssueAssigneeChange }),
]);

const ActivityIssueReference = z.object({
  issueId: z.string(),
  blockedByIssueId: z.string(),
  title: z.string(),
});

const ActivityLinkReference = z.object({
  linkId: z.string(),
  url: z.string(),
  title: z.string(),
});

export const IssueActivityDetail = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("issue_edited"), changes: z.array(ActivityChange).min(1) }),
    z.object({ kind: z.literal("label_added"), label: ActivityLabel }),
    z.object({ kind: z.literal("label_removed"), label: ActivityLabel }),
    z.object({ kind: z.literal("issue_closed"), from: IssueStatus, to: IssueStatus }),
    z.object({ kind: z.literal("issue_reopened"), from: IssueStatus, to: IssueStatus }),
    z.object({
      kind: z.literal("parent_changed"),
      from: z.string().nullable(),
      to: z.string().nullable(),
    }),
    z.object({ kind: z.literal("issue_dependency_added"), ...ActivityIssueReference.shape }),
    z.object({ kind: z.literal("issue_dependency_removed"), ...ActivityIssueReference.shape }),
    z.object({ kind: z.literal("issue_link_added"), ...ActivityLinkReference.shape }),
    z.object({ kind: z.literal("issue_link_removed"), ...ActivityLinkReference.shape }),
  ])
  .meta({ id: "IssueActivityDetail" });
export type IssueActivityDetail = z.infer<typeof IssueActivityDetail>;

export const ProjectActivity = z
  .object({
    id: z.string(),
    projectId: z.string(),
    type: ProjectActivityType,
    summary: z.string(),
    issueId: z.string().nullable(),
    knowledgeEntryId: z.string().nullable(),
    createdAt: Timestamp,
    actor: Actor,
    /** Structured lifecycle details; null for activity recorded before #178. */
    detail: IssueActivityDetail.nullable(),
  })
  .meta({ id: "ProjectActivity" });
export type ProjectActivity = z.infer<typeof ProjectActivity>;

export const ProjectActivityResponse = z
  .array(ProjectActivity)
  .meta({ id: "ProjectActivityResponse" });
export type ProjectActivityResponse = z.infer<typeof ProjectActivityResponse>;

export const ProjectTelemetryWindow = z
  .enum(["7d", "30d", "all"])
  .meta({ id: "ProjectTelemetryWindow" });
export type ProjectTelemetryWindow = z.infer<typeof ProjectTelemetryWindow>;

export const ProjectTelemetryQuery = z
  .object({
    window: ProjectTelemetryWindow.default("30d"),
  })
  .meta({ id: "ProjectTelemetryQuery" });
export type ProjectTelemetryQuery = z.infer<typeof ProjectTelemetryQuery>;

export const ProjectTelemetry = z
  .object({
    projectId: z.string(),
    window: ProjectTelemetryWindow,
    /** Null when no session in the window reported input tokens. */
    inputTokensSum: z.int().nonnegative().nullable(),
    /** Null when no session in the window reported output tokens. */
    outputTokensSum: z.int().nonnegative().nullable(),
    /** Null when no session in the window reported a cost. */
    costUsdMicrosSum: z.int().nonnegative().nullable(),
    /** Sessions in the window with at least one non-null telemetry field. */
    reportedSessionsCount: z.int().nonnegative(),
    totalSessionsCount: z.int().nonnegative(),
    /** `issue_edited` activity rows moving an issue from `review` to `todo`. */
    sendBackCount: z.int().nonnegative(),
    /** Work sessions beyond the first per issue within the window. */
    retryCount: z.int().nonnegative(),
  })
  .meta({ id: "ProjectTelemetry" });
export type ProjectTelemetry = z.infer<typeof ProjectTelemetry>;
