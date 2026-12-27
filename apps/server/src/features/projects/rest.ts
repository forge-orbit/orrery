import { OpenAPIHono, createRoute } from "@hono/zod-openapi";
import type { Context } from "hono";
import {
  AcceptReviewQueueRequest,
  AcceptReviewQueueResponse,
  AddBlockedByRequest,
  CreateIssueCommentRequest,
  CreateIssueLinkRequest,
  CreateIssueRequest,
  CreateKnowledgeEntryRequest,
  CreateProjectLabelRequest,
  CreateProjectRequest,
  EmptyProjectTrashRequest,
  Issue,
  IssueComment,
  IssueCommentsResponse,
  IssueDependency,
  IssueDetail,
  IssueLink,
  IssueReviewContext,
  IssuesResponse,
  MentionCandidatesResponse,
  KnowledgeEntriesResponse,
  KnowledgeEntry,
  ListKnowledgeQuery,
  Project,
  ProjectAccessCandidatesResponse,
  ProjectAccessGrant,
  ProjectAccessGrantsResponse,
  ProjectAccessHumanIds,
  ProjectActivityResponse,
  ProjectLabel,
  ProjectLabelsResponse,
  ProjectsResponse,
  ProjectTelemetry,
  ProjectTelemetryQuery,
  PurgeResult,
  ReviewQueueResponse,
  SendBackIssueRequest,
  TrashedProjectsResponse,
  SetIssueFallbackPolicyRequest,
  SetProjectAccessRequest,
  SetProjectAgentIntakeStatusRequest,
  SetProjectFallbackPolicyRequest,
  UpdateIssueRequest,
  UpdateKnowledgeEntryRequest,
  UpdateProjectLabelRequest,
  UpdateProjectRequest,
  IssueDependencyParams,
  IssueLabelParams,
  IssueLinkParams,
  IssueParams,
  KnowledgeEntryParams,
  LabelParams,
  ProjectAccessParams,
  ProjectParams,
  WorkspaceParams,
} from "@orrery/contract";
import {
  problemContent as problem,
  problemResponse,
  validationHook,
} from "../../platform/problem.ts";
import type { SessionReader } from "../accounts/index.ts";
import {
  agentErrorStatus,
  AgentsError,
  isAgentError,
  type AgentAuthenticator,
} from "../agents/index.ts";
import { assertDispatchRestAllowed } from "../agents/index.ts";
import type { WorkActor } from "./service.ts";
import { ProjectsError, type ProjectsErrorKind, type ProjectsService } from "./service.ts";

const listReviewQueue = createRoute({
  method: "get",
  path: "/api/workspaces/{workspaceId}/review-queue",
  summary: "The workspace Review queue",
  description:
    "Human-only. Lists every non-trashed issue in `review` across non-trashed projects the caller can read, grouped into `waitingOnYou` (assigned to the caller) and `everyoneElse`, oldest first by `updatedAt`, with group counts and `totalCount`. Ungranted and trashed projects and issues are omitted, and each item includes its display fields, the nullable handing-off actor from the latest `issue_review_handoff` activity, the latest review attempt (queued, running, failed, cancelled, expired, uncertain or reported) separate from the compact current report recommendations derived with the issue review-status freshness rules, and whether current reviewers disagree. Full report bodies and findings are never included.",
  request: { params: WorkspaceParams },
  responses: {
    200: {
      description: "The workspace's grouped Review queue",
      content: { "application/json": { schema: ReviewQueueResponse } },
    },
    400: problem("The workspace id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Agents cannot use the Review queue"),
    404: problem("No workspace with this id is accessible to the caller"),
  },
});

const acceptReviewQueue = createRoute({
  method: "post",
  path: "/api/workspaces/{workspaceId}/review-queue/accept",
  summary: "Accept review issues in bulk",
  description:
    "Human Contribute or Manage only. Deduplicates the requested issue ids, locks them in canonical ascending id order, verifies every issue belongs to this workspace, is non-trashed with a non-trashed parent project, is in `review`, and has no unanswered `needsInput`, then transitions all of them to `done` with `closedAt` set and records project activity and webhooks. Any failure aborts the whole transaction so zero issues change; ungranted or foreign-workspace ids answer as missing. Open review attempts are cancelled atomically and returned as `cancelledReviews`: queued work is retired, active runners receive a cancel command, tokens are revoked and sessions ended, while each issue still ends in `done`. Pass `expectedReviews` with one entry per selected issue to fence the selection under lock; a stale visit, target, attempt or selection answers `409 review_conflict` with the current state before anything changes.",
  request: {
    params: WorkspaceParams,
    body: {
      required: true,
      content: { "application/json": { schema: AcceptReviewQueueRequest } },
    },
  },
  responses: {
    200: {
      description: "The accepted issue ids",
      content: { "application/json": { schema: AcceptReviewQueueResponse } },
    },
    400: problem("The request is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Agents cannot accept review issues, or the caller lacks Contribute access"),
    404: problem("No issue with one of these ids is accessible to the caller"),
    409: problem(
      "An issue is not in review, has an unanswered question, or the review selection changed (review_conflict)",
    ),
  },
});

const sendBackIssue = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/send-back",
  summary: "Send a review issue back for changes",
  description:
    "Human Contribute or Manage only. Atomically inserts the required trimmed feedback comment, transitions the issue from `review` to `todo`, clears `closedAt`, cancels any open review attempt (ending its session, revoking tokens, settling the dispatch and enqueueing cancellation for a live runner), records project activity and webhooks, notifies `@handle` mentions via `issue_mentioned`, and notifies the human assignee when set and distinct from the actor. Pass `expectedReview` to fence the action under lock; a mismatch answers `409 review_conflict`. Read-only members, non-review issues, trashed issues, and issues in trashed projects are rejected without partial writes.",
  request: {
    params: IssueParams,
    body: {
      required: true,
      content: { "application/json": { schema: SendBackIssueRequest } },
    },
  },
  responses: {
    200: {
      description: "The issue after sending back",
      content: { "application/json": { schema: Issue } },
    },
    400: problem("The request is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Agents cannot send issues back, or the caller lacks Contribute access"),
    404: problem("No issue with this id is accessible to the caller"),
    409: problem("The issue is not in review, or the review changed (review_conflict)"),
  },
});

const listProjects = createRoute({
  method: "get",
  path: "/api/workspaces/{workspaceId}/projects",
  summary: "The projects the caller can access in a workspace",
  description:
    "A personal workspace's owner sees its projects. A shared workspace's owner sees every project; an ordinary member sees only the projects explicitly granted to them. Membership alone never reveals a project. A workspace outside the caller's access answers exactly like a missing one. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: WorkspaceParams },
  responses: {
    200: {
      description: "The accessible projects in the workspace",
      content: { "application/json": { schema: ProjectsResponse } },
    },
    400: problem("The workspace id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No workspace with this id is accessible to the caller"),
  },
});

const createProject = createRoute({
  method: "post",
  path: "/api/workspaces/{workspaceId}/projects",
  summary: "Create a project in a workspace",
  description:
    "A personal workspace's owner or a shared workspace's owner can always create a project. A shared member needs the Create projects capability; the member who creates a project receives Manage on it. The project belongs to the workspace, its creator is recorded as authorship, and the creation is recorded in the project's activity. Supply an optional description and a workspace-unique uppercase key, or let the server derive a key from the name.",
  request: {
    params: WorkspaceParams,
    body: { required: true, content: { "application/json": { schema: CreateProjectRequest } } },
  },
  responses: {
    201: {
      description: "The project, created in the workspace",
      content: { "application/json": { schema: Project } },
    },
    400: problem("The request is invalid"),
    401: problem("Not signed in"),
    403: problem("The caller does not have Create projects in this workspace"),
    404: problem("No workspace with this id is accessible to the caller"),
    409: problem("Another project in this workspace already uses that key"),
  },
});

const updateProject = createRoute({
  method: "patch",
  path: "/api/projects/{projectId}",
  summary: "Configure a project",
  description:
    "Manage access may rename the project or update its description. A request that changes neither returns the project unchanged and records no event. A project's key is immutable and cannot be changed here.",
  request: {
    params: ProjectParams,
    body: { required: true, content: { "application/json": { schema: UpdateProjectRequest } } },
  },
  responses: {
    200: {
      description: "The project after the change",
      content: { "application/json": { schema: Project } },
    },
    400: problem("The request is invalid"),
    401: problem("Not signed in"),
    403: problem("Read or Contribute access cannot configure the project"),
    404: problem("No project with this id is accessible to the caller"),
    409: problem("A project's key cannot be changed after it is created"),
  },
});

const deleteProject = createRoute({
  method: "delete",
  path: "/api/projects/{projectId}",
  summary: "Move a project to Workspace Trash",
  description:
    "Only a human Workspace owner can move a project to Trash. Projects with a live Work session or a pending, active, or uncertain Dispatch cannot be trashed. Pending project transfers are revoked in the same transaction.",
  request: { params: ProjectParams },
  responses: {
    204: { description: "The project was moved to Trash" },
    400: problem("The project id is invalid"),
    401: problem("Not signed in as a human"),
    403: problem(
      "Only a Workspace owner can move a project to Trash; agents cannot delete projects",
    ),
    404: problem("No project with this id is accessible to the caller"),
    409: problem("The project has active work or a non-ended Dispatch"),
  },
});

const restoreProject = createRoute({
  method: "post",
  path: "/api/projects/{projectId}/restore",
  summary: "Restore a project from Workspace Trash",
  description:
    "Only a human Workspace owner can restore a project within 30 days of deletion. A trashed project past its recovery window cannot be restored, even before the purge sweep runs.",
  request: { params: ProjectParams },
  responses: {
    200: {
      description: "The restored project",
      content: { "application/json": { schema: Project } },
    },
    400: problem("The project id is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Only a Workspace owner can restore a project; agents cannot restore projects"),
    404: problem("No trashed project with this id is accessible to the caller"),
    410: problem("The project's 30-day Trash window has ended"),
  },
});

const listWorkspaceProjectTrash = createRoute({
  method: "get",
  path: "/api/workspaces/{workspaceId}/trash/projects",
  summary: "List restorable trashed projects in a workspace",
  description:
    "Only a human Workspace owner can view project Trash. The response includes projects deleted within the last 30 days that have not been purged.",
  request: { params: WorkspaceParams },
  responses: {
    200: {
      description: "The workspace's restorable trashed projects",
      content: { "application/json": { schema: TrashedProjectsResponse } },
    },
    400: problem("The workspace id is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Only a Workspace owner can view project Trash"),
    404: problem("No workspace with this id is accessible to the caller"),
  },
});

const purgeProject = createRoute({
  method: "post",
  path: "/api/projects/{projectId}/purge",
  summary: "Permanently purge a trashed project",
  description:
    "Only a human Workspace owner can permanently purge a project from Trash without waiting for the 30-day sweep. The project must be trashed and not already purged: a live project answers 404 and an already purged project answers 410. Scrubbing locks and removes descendants, attachments and released stored objects in the same canonical order as the sweep.",
  request: { params: ProjectParams },
  responses: {
    200: {
      description: "The purge result",
      content: { "application/json": { schema: PurgeResult } },
    },
    400: problem("The project id is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Only a Workspace owner can purge a project; agents cannot purge projects"),
    404: problem("No trashed project with this id is accessible to the caller"),
    410: problem("The project has already been purged"),
  },
});

const emptyWorkspaceProjectTrash = createRoute({
  method: "post",
  path: "/api/workspaces/{workspaceId}/trash/projects/empty",
  summary: "Permanently purge every trashed project in a workspace",
  description:
    "Only a human Workspace owner can empty workspace project Trash. Every trashed project in the workspace that has not already been purged is scrubbed in one transaction using the same lock order and attachment cleanup as the 30-day sweep.",
  request: { params: WorkspaceParams },
  responses: {
    200: {
      description: "The purge result",
      content: { "application/json": { schema: PurgeResult } },
    },
    400: problem("The workspace id is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Only a Workspace owner can empty project Trash; agents cannot purge projects"),
    404: problem("No workspace with this id is accessible to the caller"),
  },
});

const setProjectFallbackPolicy = createRoute({
  method: "patch",
  path: "/api/projects/{projectId}/fallback-policy",
  summary: "Set a project's fallback policy",
  description:
    "Human, Manage only. `require_human` (the default) pauses a question at its response deadline; `fallback_allowed` authorizes returning the agent's proposed fallback and lets work continue. No agent key is accepted: an agent cannot authorize its own fallback. A real change is recorded in the project's activity.",
  request: {
    params: ProjectParams,
    body: {
      required: true,
      content: { "application/json": { schema: SetProjectFallbackPolicyRequest } },
    },
  },
  responses: {
    200: {
      description: "The project with its new fallback policy",
      content: { "application/json": { schema: Project } },
    },
    400: problem("The request is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Manage access is required to set the project fallback policy"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const setProjectAgentIntakeStatus = createRoute({
  method: "patch",
  path: "/api/projects/{projectId}/agent-intake-status",
  summary: "Set a project's agent intake status",
  description:
    "Human, Manage only. `backlog` (the default for new projects) stages an issue an agent creates without an explicit status in Backlog for human triage; `todo` lets such issues default to ready work. Human-created issues default to `todo`, and any explicit status is respected regardless of this setting. No agent key is accepted: an agent cannot change its own intake default.",
  request: {
    params: ProjectParams,
    body: {
      required: true,
      content: { "application/json": { schema: SetProjectAgentIntakeStatusRequest } },
    },
  },
  responses: {
    200: {
      description: "The project with its new agent intake status",
      content: { "application/json": { schema: Project } },
    },
    400: problem("The request is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Manage access is required to set the project agent intake status"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const listProjectAccess = createRoute({
  method: "get",
  path: "/api/projects/{projectId}/access",
  summary: "The explicit access grants on a project",
  description:
    "Manage only. Workspace owners have implicit Manage and are not listed; a personal project has no collaborators and answers with an empty list.",
  request: { params: ProjectParams },
  responses: {
    200: {
      description: "The project's explicit grants",
      content: { "application/json": { schema: ProjectAccessGrantsResponse } },
    },
    400: problem("The project id is invalid"),
    401: problem("Not signed in"),
    403: problem("Read or Contribute access cannot manage project access"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const projectAccessHumanIds = createRoute({
  method: "get",
  path: "/api/projects/{projectId}/access/humans",
  summary: "The Humans who currently hold project access",
  description:
    "Contribute access is enough: only someone who can assign issues needs the warning that a workspace Member without a grant will not see the issue in My Work. Workspace owners have implicit access and are not listed. A Reader is refused with insufficient_project_access; an outsider and a missing project both get 404.",
  request: { params: ProjectParams },
  responses: {
    200: {
      description: "The human ids with an active grant",
      content: { "application/json": { schema: ProjectAccessHumanIds } },
    },
    400: problem("The project id is invalid"),
    401: problem("Not signed in"),
    403: problem("Read access is not enough to assign issues"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const listProjectAccessCandidates = createRoute({
  method: "get",
  path: "/api/projects/{projectId}/access/candidates",
  summary: "Workspace members who can still be granted project access",
  description:
    "Manage only. Lists active members of the project's shared workspace who are not workspace owners and do not already hold a grant, so a Project manager can search for a person without reading the full member directory. Suspended and deactivated people are never suggested, and a personal project has no collaborators.",
  request: { params: ProjectParams },
  responses: {
    200: {
      description: "The members who can still receive a grant",
      content: { "application/json": { schema: ProjectAccessCandidatesResponse } },
    },
    400: problem("The project id is invalid"),
    401: problem("Not signed in"),
    403: problem("Read or Contribute access cannot manage project access"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const setProjectAccess = createRoute({
  method: "patch",
  path: "/api/projects/{projectId}/access",
  summary: "Grant or change a member's project access",
  description:
    "Manage only. The target must be a current member of the project's shared workspace. The level is one of Read, Contribute, or Manage; a real change records an attributed access event in the same transaction.",
  request: {
    params: ProjectParams,
    body: { required: true, content: { "application/json": { schema: SetProjectAccessRequest } } },
  },
  responses: {
    200: {
      description: "The grant after the change",
      content: { "application/json": { schema: ProjectAccessGrant } },
    },
    400: problem("The request is invalid"),
    401: problem("Not signed in"),
    403: problem(
      "Read or Contribute access cannot manage project access, or the project is personal",
    ),
    404: problem("No accessible project or workspace member"),
    409: problem("Workspace owners already have Manage access to every project"),
  },
});

const removeProjectAccess = createRoute({
  method: "delete",
  path: "/api/projects/{projectId}/access/{humanId}",
  summary: "Revoke a member's project access",
  description:
    "Manage only. Revoking is idempotent: a person with no grant is already in the desired state. A real revocation records an attributed access event.",
  request: { params: ProjectAccessParams },
  responses: {
    204: { description: "The grant was removed" },
    400: problem("The project or member id is invalid"),
    401: problem("Not signed in"),
    403: problem(
      "Read or Contribute access cannot manage project access, or the project is personal",
    ),
    404: problem("No project with this id is accessible to the caller"),
    409: problem("Workspace owners already have Manage access to every project"),
  },
});

const getProject = createRoute({
  method: "get",
  path: "/api/projects/{projectId}",
  summary: "One project the caller can access",
  description:
    "A project's own view. A project outside the caller's access answers exactly like a missing one, so ids cannot be enumerated. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: ProjectParams },
  responses: {
    200: {
      description: "The project",
      content: { "application/json": { schema: Project } },
    },
    400: problem("The project id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const listIssues = createRoute({
  method: "get",
  path: "/api/projects/{projectId}/issues",
  summary: "The issues in a project",
  description:
    "Every issue in the project, oldest number first, with its author and last editor.A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: ProjectParams },
  responses: {
    200: {
      description: "The project's issues",
      content: { "application/json": { schema: IssuesResponse } },
    },
    400: problem("The project id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const listMentionCandidates = createRoute({
  method: "get",
  path: "/api/projects/{projectId}/mention-candidates",
  summary: "Humans and agents that can be @mentioned in a project",
  description:
    "Read access. Returns project-accessible Humans with their handle and display name, plus workspace Agents whose live API key grants project access. Used by the editor's @ autocomplete.",
  request: { params: ProjectParams },
  responses: {
    200: {
      description: "The actors that may be mentioned",
      content: { "application/json": { schema: MentionCandidatesResponse } },
    },
    400: problem("The project id is invalid"),
    401: problem("Not signed in, or the agent key is unusable"),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const createIssue = createRoute({
  method: "post",
  path: "/api/projects/{projectId}/issues",
  summary: "Create an issue in a project",
  description:
    "Contribute or Manage. The issue gets the project's next local number and records its creator. Omitted `status` defaults to the project's agent intake setting for an agent actor (`backlog` or `todo`) and to `todo` for a human actor; an explicit status is always respected. Optional `assigneeHumanId` (an active human with access to the project's workspace) and `labelIds` (labels in the project) are validated and applied in the same transaction as the issue, so an invalid value creates nothing. An optional `parentIssueId` creates a one-level subtask in the same project; it cannot be self, cross-project, or a second nesting level. The creation is recorded in the project's activity. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: {
    params: ProjectParams,
    body: { required: true, content: { "application/json": { schema: CreateIssueRequest } } },
  },
  responses: {
    201: {
      description: "The issue, open",
      content: { "application/json": { schema: Issue } },
    },
    400: problem("The request is invalid, or the parent is itself or in another project"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot create an issue"),
    404: problem(
      "No project, parent issue, assignee, or label with this id is accessible to the caller",
    ),
    409: problem("The parent already has a parent, or has subtasks of its own"),
  },
});

const getIssue = createRoute({
  method: "get",
  path: "/api/issues/{issueId}",
  summary: "One issue the caller can access",
  description:
    "The issue's title, Markdown body, status, authorship, and structured links (each with its kind). A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access. Review visits and requirements history are read from `/api/issues/{issueId}/review-context`.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The issue with its links",
      content: { "application/json": { schema: IssueDetail } },
    },
    400: problem("The issue id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No issue with this id is accessible to the caller"),
  },
});

const getIssueReviewContext = createRoute({
  method: "get",
  path: "/api/issues/{issueId}/review-context",
  summary: "The issue's Review visits and requirements revisions",
  description:
    "Read access. Returns the current requirements revision plus the newest 50 visits to Review, newest first, with `visitCount` reporting the full history. Each visit freezes the requirements revision and the discussion boundary it began with: `commentsBeforeBoundary` counts comments included in its context and `newerComments` counts those that arrived later, while `requirementsChanged` is true when the title or body changed after the visit started. Each visit also carries its nullable `handoff` comparison (captured base/head, awaiting human commit, or manual selection with its reason) linked to the source dispatch and runner. `interruption` is the current open review attempt warning (queued, running or uncertain), or null when none is open. Trash hides this context with the issue; purge deletes it.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The issue's requirements history and visits to Review",
      content: { "application/json": { schema: IssueReviewContext } },
    },
    400: problem("The issue id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No issue with this id is accessible to the caller"),
  },
});

const deleteIssue = createRoute({
  method: "delete",
  path: "/api/issues/{issueId}",
  summary: "Move an issue to the project's trash",
  description:
    "Human Contribute or Manage only. Agents cannot delete issues. A soft-deleted issue leaves the board, ready work and blocker checks immediately and can be restored by a Project manager within 30 days. An issue with a live work session cannot be trashed; a lapsed lease is expired first. Trashing records issue_deleted in the project activity in the same transaction.",
  request: { params: IssueParams },
  responses: {
    204: { description: "The issue was moved to trash" },
    400: problem("The issue id is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Read access cannot delete issues, and agents cannot delete issues"),
    404: problem("No active issue with this id is accessible to the caller"),
    409: problem("The issue has an active work session"),
  },
});

const restoreIssue = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/restore",
  summary: "Restore a trashed issue",
  description:
    "Human Manage (Project manager) only. Restores an issue from trash within 30 days, clearing its deletion metadata and recording issue_restored in the project activity in the same transaction. An already purged tombstone, or one past the 30-day boundary in database time, answers 409. Agents and members below Manage answer 403; non-members answer 404.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The restored issue",
      content: { "application/json": { schema: Issue } },
    },
    400: problem("The issue id is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Only a Project manager can restore a trashed issue"),
    404: problem("No issue with this id is accessible to the caller"),
    409: problem("The issue has already been purged"),
  },
});

const purgeIssue = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/purge",
  summary: "Permanently purge a trashed issue",
  description:
    "Human Manage (Project manager) only. Permanently scrubs a trashed issue, its comments, links, labels, dependencies and attachments without waiting for the 30-day sweep. A live issue answers 404 and an already purged issue answers 409; agents and members below Manage answer 403, and non-members answer 404.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The purge result",
      content: { "application/json": { schema: PurgeResult } },
    },
    400: problem("The issue id is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Only a Project manager can purge a trashed issue"),
    404: problem("No trashed issue with this id is accessible to the caller"),
    409: problem("The issue has already been purged"),
  },
});

const listTrash = createRoute({
  method: "get",
  path: "/api/projects/{projectId}/trash",
  summary: "The project's recoverable trashed issues",
  description:
    "Manage only. Lists soft-deleted issues that have not been purged, so a Project manager can decide what to restore. Purged tombstones never appear here. An agent key is rejected exactly like a human without Manage.",
  request: { params: ProjectParams },
  responses: {
    200: {
      description: "The recoverable trashed issues",
      content: { "application/json": { schema: IssuesResponse } },
    },
    400: problem("The project id is invalid"),
    401: problem("Not signed in"),
    403: problem("Only a Project manager can read the trash"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const emptyProjectTrash = createRoute({
  method: "post",
  path: "/api/projects/{projectId}/trash/empty",
  summary: "Permanently purge trashed issues and knowledge entries in a project",
  description:
    "Human Manage (Project manager) only. Permanently scrubs every trashed, unpurged issue and/or knowledge entry in the project without waiting for the 30-day sweep. The optional scope selects `all` (the default), `issues`, or `knowledge`. Live and already purged rows are left untouched.",
  request: {
    params: ProjectParams,
    body: {
      required: false,
      content: { "application/json": { schema: EmptyProjectTrashRequest } },
    },
  },
  responses: {
    200: {
      description: "The purge result",
      content: { "application/json": { schema: PurgeResult } },
    },
    400: problem("The project id or request body is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Only a Project manager can empty project Trash"),
    404: problem("No project with this id is accessible to the caller"),
    409: problem("A trashed issue still has an unresolved uncertain dispatch"),
  },
});

const updateIssue = createRoute({
  method: "patch",
  path: "/api/issues/{issueId}",
  summary: "Edit, close, or reopen an issue",
  description:
    "Contribute or Manage. Every field is optional. A title, body, assignee or priority change records an edit; a status change records a close or a reopen; `parentIssueId` sets or clears a one-level parent in the same project. Set `assigneeHumanId` to a human id or null to clear it; the identity must be an active human with access to the project's workspace. Reassigning an in-progress issue never stops its active work session. Leaving Review or reassigning a Review issue to an ineligible human cancels any open review attempt atomically (session ended, tokens revoked, dispatch settled, cancellation queued for an active runner). Pass `expectedReview` to fence the write under lock; a mismatch answers `409 review_conflict` with the current state. A request that changes nothing returns the issue unchanged and records no event. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: {
    params: IssueParams,
    body: { required: true, content: { "application/json": { schema: UpdateIssueRequest } } },
  },
  responses: {
    200: {
      description: "The issue after the change",
      content: { "application/json": { schema: Issue } },
    },
    400: problem("The request is invalid, or the parent is itself or in another project"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot change the issue"),
    404: problem(
      "No issue with this id is accessible to the caller, or the assignee is unknown or inactive in the workspace",
    ),
    409: problem(
      "The parent already has a parent or has subtasks of its own, the agent holds no live work session for this issue, an unanswered question blocks moving the issue to review or closing it, or the review changed (review_conflict)",
    ),
  },
});

const listLabels = createRoute({
  method: "get",
  path: "/api/projects/{projectId}/labels",
  summary: "The project's labels",
  description:
    "Read access is enough. Lists the project-scoped labels with their names, hex colors and creators. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route.",
  request: { params: ProjectParams },
  responses: {
    200: {
      description: "The project's labels",
      content: { "application/json": { schema: ProjectLabelsResponse } },
    },
    400: problem("The project id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const createLabel = createRoute({
  method: "post",
  path: "/api/projects/{projectId}/labels",
  summary: "Create a project-scoped label",
  description:
    "Contribute or Manage. A name is unique per project ignoring case, and a color is a six-digit hex value. The creation is recorded in the project's activity. A workspace-scoped agent API key is accepted on this project-work route.",
  request: {
    params: ProjectParams,
    body: {
      required: true,
      content: { "application/json": { schema: CreateProjectLabelRequest } },
    },
  },
  responses: {
    201: {
      description: "The label, created",
      content: { "application/json": { schema: ProjectLabel } },
    },
    400: problem("The request is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot create a label"),
    404: problem("No project with this id is accessible to the caller"),
    409: problem("A label with that name already exists in this project"),
  },
});

const updateLabel = createRoute({
  method: "patch",
  path: "/api/labels/{labelId}",
  summary: "Rename or recolor a project label",
  description:
    "Contribute or Manage. Both fields are optional; a request that changes nothing records no event. A new name must stay unique in the project ignoring case. A workspace-scoped agent API key is accepted on this project-work route.",
  request: {
    params: LabelParams,
    body: {
      required: true,
      content: { "application/json": { schema: UpdateProjectLabelRequest } },
    },
  },
  responses: {
    200: {
      description: "The label after the change",
      content: { "application/json": { schema: ProjectLabel } },
    },
    400: problem("The request is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot change a label"),
    404: problem("No label with this id is accessible to the caller"),
    409: problem("A label with that name already exists in this project"),
  },
});

const deleteLabel = createRoute({
  method: "delete",
  path: "/api/labels/{labelId}",
  summary: "Delete a project label",
  description:
    "Contribute or Manage. Deleting detaches the label from every issue. A workspace-scoped agent API key is accepted on this project-work route.",
  request: { params: LabelParams },
  responses: {
    204: { description: "The label is gone" },
    400: problem("The label id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot delete a label"),
    404: problem("No label with this id is accessible to the caller"),
  },
});

const attachIssueLabel = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/labels/{labelId}",
  summary: "Attach a label to an issue",
  description:
    "Contribute or Manage. The label must belong to the issue's project. Attaching a label that is already attached is a no-op. Answers with the issue and its labels. A workspace-scoped agent API key is accepted on this project-work route.",
  request: { params: IssueLabelParams },
  responses: {
    201: {
      description: "The issue with its labels",
      content: { "application/json": { schema: Issue } },
    },
    400: problem("The issue or label id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot change an issue's labels"),
    404: problem("No issue or label with this id is accessible to the caller"),
  },
});

const detachIssueLabel = createRoute({
  method: "delete",
  path: "/api/issues/{issueId}/labels/{labelId}",
  summary: "Detach a label from an issue",
  description:
    "Contribute or Manage. Detaching a label that is not attached is a no-op. Answers with the issue and its labels. A workspace-scoped agent API key is accepted on this project-work route.",
  request: { params: IssueLabelParams },
  responses: {
    200: {
      description: "The issue with its labels",
      content: { "application/json": { schema: Issue } },
    },
    400: problem("The issue or label id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot change an issue's labels"),
    404: problem("No issue or label with this id is accessible to the caller"),
  },
});

const setIssueFallbackPolicyOverride = createRoute({
  method: "patch",
  path: "/api/issues/{issueId}/fallback-policy",
  summary: "Set or clear an issue's fallback policy override",
  description:
    "Human, Contribute or Manage. `require_human` tightens an issue below a fallback_allowed project and needs only Contribute. Loosening — an explicit `fallback_allowed` override, or clearing a `require_human` override under a fallback_allowed project — needs Manage. `null` clears the override so the issue uses its project's policy. No agent key is accepted, and the fallback never grants project access: fenced writes still check the current access ceiling.",
  request: {
    params: IssueParams,
    body: {
      required: true,
      content: { "application/json": { schema: SetIssueFallbackPolicyRequest } },
    },
  },
  responses: {
    200: {
      description: "The issue with its override and effective fallback policy",
      content: { "application/json": { schema: Issue } },
    },
    400: problem("The request is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Contribute access, or Manage to loosen, is required"),
    404: problem("No issue with this id is accessible to the caller"),
  },
});

const addBlockedBy = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/blocked-by",
  summary: "Record that an issue is blocked by another issue in the same project",
  description:
    "Contribute or Manage. The edge is added in one transaction with an activity event; a self-link, a cross-project link, and a cycle are refused. Re-adding an existing edge is a no-op. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: {
    params: IssueParams,
    body: { required: true, content: { "application/json": { schema: AddBlockedByRequest } } },
  },
  responses: {
    201: {
      description: "The dependency edge, written",
      content: { "application/json": { schema: IssueDependency } },
    },
    400: problem(
      "The request is invalid, the issue blocks itself, or the two issues are in different projects",
    ),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot change dependencies"),
    404: problem("No issue with either id is accessible to the caller"),
    409: problem("That dependency would create a cycle"),
  },
});

const removeBlockedBy = createRoute({
  method: "delete",
  path: "/api/issues/{issueId}/blocked-by/{blockedByIssueId}",
  summary: "Remove a blocked_by relation from an issue",
  description:
    "Contribute or Manage. Removing an edge that is not there is a no-op. A real removal is recorded in the project's activity. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: IssueDependencyParams },
  responses: {
    204: { description: "The relation is no longer in place" },
    400: problem("The issue ids are invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot change dependencies"),
    404: problem("No issue with this id is accessible to the caller"),
  },
});

const listBlockedBy = createRoute({
  method: "get",
  path: "/api/issues/{issueId}/blocked-by",
  summary: "The issues that block an issue",
  description:
    "Read access is enough. Lists the issue's prerequisites, open or closed, in issue-number order. An issue with any blocker that is not closed is omitted from ready work. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The issues that block this one",
      content: { "application/json": { schema: IssuesResponse } },
    },
    400: problem("The issue id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No issue with this id is accessible to the caller"),
  },
});

const listBlocking = createRoute({
  method: "get",
  path: "/api/issues/{issueId}/blocking",
  summary: "The issues that an issue blocks",
  description:
    "Read access is enough. Lists the issue's dependants, open or closed, in issue-number order. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The issues this one blocks",
      content: { "application/json": { schema: IssuesResponse } },
    },
    400: problem("The issue id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No issue with this id is accessible to the caller"),
  },
});

const listComments = createRoute({
  method: "get",
  path: "/api/issues/{issueId}/comments",
  summary: "The comments on an issue",
  description:
    "The issue's comments in the order they were written, each with its author.A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The issue's comments",
      content: { "application/json": { schema: IssueCommentsResponse } },
    },
    400: problem("The issue id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No issue with this id is accessible to the caller"),
  },
});

const listIssueActivity = createRoute({
  method: "get",
  path: "/api/issues/{issueId}/activity",
  summary: "An issue's lifecycle activity",
  description:
    "Read access is enough. Lists this issue's structured lifecycle events in the order they happened, each with its actor and, for events recorded after #178, structured detail. Historical rows without detail keep their summary. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: IssueParams },
  responses: {
    200: {
      description: "The issue's activity",
      content: { "application/json": { schema: ProjectActivityResponse } },
    },
    400: problem("The issue id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No issue with this id is accessible to the caller"),
  },
});

const createComment = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/comments",
  summary: "Comment on an issue",
  description:
    "Contribute or Manage. A comment needs no work session (#20), only project access. It records its author and appears in the project's activity. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: {
    params: IssueParams,
    body: {
      required: true,
      content: { "application/json": { schema: CreateIssueCommentRequest } },
    },
  },
  responses: {
    201: {
      description: "The comment, written",
      content: { "application/json": { schema: IssueComment } },
    },
    400: problem("The request is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot comment"),
    404: problem("No issue with this id is accessible to the caller"),
  },
});

const createIssueLink = createRoute({
  method: "post",
  path: "/api/issues/{issueId}/links",
  summary: "Attach a structured link to an issue",
  description:
    "Contribute or Manage. Attaches an http or https URL classified as a PR, commit, doc, or general link. The same URL cannot be attached twice to one issue. Like a comment, a link needs no work session, and it is recorded in the project's activity. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: {
    params: IssueParams,
    body: {
      required: true,
      content: { "application/json": { schema: CreateIssueLinkRequest } },
    },
  },
  responses: {
    201: {
      description: "The link, attached",
      content: { "application/json": { schema: IssueLink } },
    },
    400: problem("The request is invalid, or the URL scheme is not http or https"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot attach a link"),
    404: problem("No issue with this id is accessible to the caller"),
    409: problem("This URL is already attached to the issue"),
  },
});

const removeIssueLink = createRoute({
  method: "delete",
  path: "/api/issues/{issueId}/links/{linkId}",
  summary: "Remove a structured link from an issue",
  description:
    "Contribute or Manage. Removes one link by id from an issue and records the removal in the project's activity. Removing a link that is not attached is a 404, not a silent no-op. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: IssueLinkParams },
  responses: {
    204: { description: "The link was removed" },
    400: problem("The issue or link id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot remove a link"),
    404: problem("No issue or link with this id is accessible to the caller"),
  },
});

const listActivity = createRoute({
  method: "get",
  path: "/api/projects/{projectId}/activity",
  summary: "A project's activity",
  description:
    "Project creation, issue creation, edits, comments, closes, reopens, and knowledge creation and edits, in the order they happened, each with the human who caused it. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: ProjectParams },
  responses: {
    200: {
      description: "The project's activity",
      content: { "application/json": { schema: ProjectActivityResponse } },
    },
    400: problem("The project id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const getProjectTelemetry = createRoute({
  method: "get",
  path: "/api/projects/{projectId}/telemetry",
  summary: "A project's telemetry and rework rollup",
  description:
    "Read access. Aggregates reported work-session telemetry on non-trashed project issues in one database-time window: `inputTokens`, `outputTokens`, and `costUsdMicros` sums stay null when no session reported that field, never zero. Reports coverage as `reportedSessionsCount` (sessions reporting at least one telemetry field) and `totalSessionsCount`, counts send-backs from `issue_edited` activity moving `review` to `todo`, and counts work-session retries as attempts beyond the first per issue within the window. `window` is `7d`, `30d` (the default), or `all`. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: ProjectParams, query: ProjectTelemetryQuery },
  responses: {
    200: {
      description: "The project's telemetry rollup",
      content: { "application/json": { schema: ProjectTelemetry } },
    },
    400: problem("The project id or window is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const listKnowledge = createRoute({
  method: "get",
  path: "/api/projects/{projectId}/knowledge",
  summary: "The basic Markdown knowledge entries in a project",
  description:
    "A title and a Markdown body per entry, with who created and last edited it. Optional `q` ranks entries by Postgres full-text relevance across title (weight A) and body (weight B), ignoring blank or whitespace-only queries. Optional repeatable `tag` parameters keep only entries carrying every requested tag (AND containment). Trashed entries are always excluded. This is the basic entry from #26, not the full vault editor (#6). A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: ProjectParams, query: ListKnowledgeQuery },
  responses: {
    200: {
      description: "The project's knowledge entries",
      content: { "application/json": { schema: KnowledgeEntriesResponse } },
    },
    400: problem("The project id or query is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const createKnowledge = createRoute({
  method: "post",
  path: "/api/projects/{projectId}/knowledge",
  summary: "Create a basic Markdown knowledge entry",
  description:
    "Contribute or Manage. Stores the title, Markdown body and optional normalized free-form tags as written, records the creator, and adds a creation event to the project's activity. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: {
    params: ProjectParams,
    body: {
      required: true,
      content: { "application/json": { schema: CreateKnowledgeEntryRequest } },
    },
  },
  responses: {
    201: {
      description: "The knowledge entry",
      content: { "application/json": { schema: KnowledgeEntry } },
    },
    400: problem("The request is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot create knowledge"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

const getKnowledge = createRoute({
  method: "get",
  path: "/api/knowledge/{entryId}",
  summary: "One knowledge entry the caller can access",
  description:
    "The entry's title, Markdown body, and authorship.A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: { params: KnowledgeEntryParams },
  responses: {
    200: {
      description: "The knowledge entry",
      content: { "application/json": { schema: KnowledgeEntry } },
    },
    400: problem("The entry id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("The credential is not permitted for this operation"),
    404: problem("No knowledge entry with this id is accessible to the caller"),
  },
});

const updateKnowledge = createRoute({
  method: "patch",
  path: "/api/knowledge/{entryId}",
  summary: "Edit a basic Markdown knowledge entry",
  description:
    "Contribute or Manage. Every field is optional. A real change records the editor and adds an edit event; a no-op returns the entry unchanged. A workspace-scoped agent API key sent as `Authorization: Bearer <key>` is accepted on this project-work route and acts as the agent the key identifies, with the key's effective project access.",
  request: {
    params: KnowledgeEntryParams,
    body: {
      required: true,
      content: { "application/json": { schema: UpdateKnowledgeEntryRequest } },
    },
  },
  responses: {
    200: {
      description: "The knowledge entry after the change",
      content: { "application/json": { schema: KnowledgeEntry } },
    },
    400: problem("The request is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot edit knowledge"),
    404: problem("No knowledge entry with this id is accessible to the caller"),
  },
});

const deleteKnowledge = createRoute({
  method: "delete",
  path: "/api/knowledge/{entryId}",
  summary: "Move a knowledge entry to the project's trash",
  description:
    "Human Contribute or Manage only; agents cannot delete knowledge. A soft-deleted entry leaves the project's knowledge list and the MCP tools immediately, keeps its attachment references, and a Project manager can restore it within 30 days. Trashing records knowledge_deleted in the project activity in the same transaction.",
  request: { params: KnowledgeEntryParams },
  responses: {
    204: { description: "The knowledge entry was moved to trash" },
    400: problem("The entry id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Read access cannot delete knowledge, and agents cannot delete knowledge"),
    404: problem("No active knowledge entry with this id is accessible to the caller"),
  },
});

const restoreKnowledge = createRoute({
  method: "post",
  path: "/api/knowledge/{entryId}/restore",
  summary: "Restore a trashed knowledge entry",
  description:
    "Human Manage (Project manager) only. Restores an entry from trash within 30 days, clearing its deletion metadata and recording knowledge_restored in the project activity in the same transaction. An already purged entry, or one past the 30-day boundary in database time, answers 409. Agents and members below Manage answer 403; non-members answer 404.",
  request: { params: KnowledgeEntryParams },
  responses: {
    200: {
      description: "The restored knowledge entry",
      content: { "application/json": { schema: KnowledgeEntry } },
    },
    400: problem("The entry id is invalid"),
    401: problem(
      "Not signed in, or the agent key is invalid, revoked, expired, or unusable in its workspace",
    ),
    403: problem("Only a Project manager can restore a trashed knowledge entry"),
    404: problem("No knowledge entry with this id is accessible to the caller"),
    409: problem("The knowledge entry has already been purged"),
  },
});

const purgeKnowledge = createRoute({
  method: "post",
  path: "/api/knowledge/{entryId}/purge",
  summary: "Permanently purge a trashed knowledge entry",
  description:
    "Human Manage (Project manager) only. Permanently scrubs a trashed knowledge entry and releases its attachment references without waiting for the 30-day sweep. A live entry answers 404 and an already purged entry answers 409; agents and members below Manage answer 403, and non-members answer 404.",
  request: { params: KnowledgeEntryParams },
  responses: {
    200: {
      description: "The purge result",
      content: { "application/json": { schema: PurgeResult } },
    },
    400: problem("The entry id is invalid"),
    401: problem("Not signed in as a human"),
    403: problem("Only a Project manager can purge a trashed knowledge entry"),
    404: problem("No trashed knowledge entry with this id is accessible to the caller"),
    409: problem("The knowledge entry has already been purged"),
  },
});

const listKnowledgeTrash = createRoute({
  method: "get",
  path: "/api/projects/{projectId}/knowledge/trash",
  summary: "The project's recoverable trashed knowledge entries",
  description:
    "Manage only. Lists soft-deleted knowledge entries that have not been purged, so a Project manager can decide what to restore. Purged tombstones never appear here.",
  request: { params: ProjectParams },
  responses: {
    200: {
      description: "The recoverable trashed knowledge entries",
      content: { "application/json": { schema: KnowledgeEntriesResponse } },
    },
    400: problem("The project id is invalid"),
    401: problem("Not signed in"),
    403: problem("Only a Project manager can read the knowledge trash"),
    404: problem("No project with this id is accessible to the caller"),
  },
});

export const routes = [
  listReviewQueue,
  acceptReviewQueue,
  sendBackIssue,
  listProjects,
  createProject,
  getProject,
  updateProject,
  deleteProject,
  restoreProject,
  purgeProject,
  listWorkspaceProjectTrash,
  emptyWorkspaceProjectTrash,
  setProjectFallbackPolicy,
  setProjectAgentIntakeStatus,
  listProjectAccess,
  listProjectAccessCandidates,
  projectAccessHumanIds,
  setProjectAccess,
  removeProjectAccess,
  listIssues,
  listMentionCandidates,
  createIssue,
  getIssue,
  getIssueReviewContext,
  deleteIssue,
  restoreIssue,
  purgeIssue,
  listTrash,
  emptyProjectTrash,
  updateIssue,
  listLabels,
  createLabel,
  updateLabel,
  deleteLabel,
  attachIssueLabel,
  detachIssueLabel,
  setIssueFallbackPolicyOverride,
  addBlockedBy,
  removeBlockedBy,
  listBlockedBy,
  listBlocking,
  listComments,
  listIssueActivity,
  createComment,
  createIssueLink,
  removeIssueLink,
  listActivity,
  getProjectTelemetry,
  listKnowledge,
  createKnowledge,
  getKnowledge,
  updateKnowledge,
  deleteKnowledge,
  restoreKnowledge,
  purgeKnowledge,
  listKnowledgeTrash,
];

const statusFor = {
  not_signed_in: 401,
  workspace_not_found: 404,
  project_not_found: 404,
  issue_not_found: 404,
  issue_link_not_found: 404,
  issue_link_exists: 409,
  knowledge_entry_not_found: 404,
  project_creation_not_allowed: 403,
  insufficient_project_access: 403,
  member_not_found: 404,
  personal_project_access: 403,
  workspace_owner_access: 409,
  session_required: 409,
  self_dependency: 400,
  cross_project_dependency: 400,
  dependency_cycle: 409,
  assignee_not_found: 404,
  project_key_taken: 409,
  project_key_immutable: 409,
  label_not_found: 404,
  label_exists: 409,
  self_parent: 400,
  cross_project_parent: 400,
  subtask_depth_exceeded: 409,
  agents_cannot_delete_issues: 403,
  agents_cannot_delete_knowledge: 403,
  agents_cannot_use_review_queue: 403,
  issue_active_session_exists: 409,
  issue_needs_input: 409,
  issue_not_in_review: 409,
  issue_purged: 409,
  knowledge_entry_purged: 409,
  agents_cannot_delete_projects: 403,
  workspace_owner_required: 403,
  project_active_work_exists: 409,
  project_purged: 410,
  review_conflict: 409,
} as const satisfies Record<ProjectsErrorKind, number>;

function isKind<K extends readonly ProjectsErrorKind[]>(
  error: ProjectsError,
  kinds: K,
): error is ProjectsError & { kind: K[number] } {
  return kinds.some((kind) => kind === error.kind);
}

const workspaceListKinds = ["not_signed_in", "workspace_not_found"] as const;
const reviewQueueKinds = [
  "not_signed_in",
  "agents_cannot_use_review_queue",
  "workspace_not_found",
] as const;
const acceptReviewKinds = [
  "not_signed_in",
  "agents_cannot_use_review_queue",
  "issue_not_found",
  "insufficient_project_access",
  "issue_not_in_review",
  "issue_needs_input",
  "review_conflict",
] as const;
const sendBackKinds = [
  "not_signed_in",
  "agents_cannot_use_review_queue",
  "issue_not_found",
  "insufficient_project_access",
  "issue_not_in_review",
  "review_conflict",
] as const;
const workspaceCreateKinds = [
  ...workspaceListKinds,
  "project_creation_not_allowed",
  "project_key_taken",
] as const;
const projectReadKinds = ["not_signed_in", "project_not_found"] as const;
const projectWriteKinds = [...projectReadKinds, "insufficient_project_access"] as const;

const projectUpdateKinds = [...projectWriteKinds, "project_key_immutable"] as const;
const projectDeleteKinds = [
  ...projectReadKinds,
  "agents_cannot_delete_projects",
  "workspace_owner_required",
  "project_active_work_exists",
] as const;
const projectRestoreKinds = [
  ...projectReadKinds,
  "agents_cannot_delete_projects",
  "workspace_owner_required",
  "project_purged",
] as const;
const workspaceProjectTrashKinds = [
  "not_signed_in",
  "workspace_not_found",
  "agents_cannot_delete_projects",
  "workspace_owner_required",
] as const;
const accessKinds = [
  ...projectWriteKinds,
  "member_not_found",
  "personal_project_access",
  "workspace_owner_access",
] as const;
const issueReadKinds = ["not_signed_in", "issue_not_found"] as const;
const issueWriteKinds = [
  ...issueReadKinds,
  "insufficient_project_access",
  "session_required",
  "issue_needs_input",
  "assignee_not_found",
  "self_parent",
  "cross_project_parent",
  "subtask_depth_exceeded",
  "review_conflict",
] as const;

const issueDeleteKinds = [
  ...issueReadKinds,
  "insufficient_project_access",
  "agents_cannot_delete_issues",
  "issue_active_session_exists",
] as const;
const issueRestoreKinds = [
  ...issueReadKinds,
  "insufficient_project_access",
  "issue_purged",
] as const;
const issuePurgeKinds = [...issueRestoreKinds, "issue_active_session_exists"] as const;
const trashListKinds = [
  "not_signed_in",
  "project_not_found",
  "insufficient_project_access",
] as const;
const emptyTrashKinds = [...trashListKinds, "issue_active_session_exists"] as const;

const issueCreateKinds = [
  ...projectWriteKinds,
  "issue_not_found",
  "assignee_not_found",
  "label_not_found",
  "self_parent",
  "cross_project_parent",
  "subtask_depth_exceeded",
] as const;
const labelReadKinds = ["not_signed_in", "project_not_found"] as const;
const labelWriteKinds = [...labelReadKinds, "insufficient_project_access", "label_exists"] as const;
const labelByIdWriteKinds = [
  "not_signed_in",
  "label_not_found",
  "insufficient_project_access",
  "label_exists",
] as const;
const labelByIdDeleteKinds = [
  "not_signed_in",
  "label_not_found",
  "insufficient_project_access",
] as const;
const issueLabelWriteKinds = [
  "not_signed_in",
  "issue_not_found",
  "label_not_found",
  "insufficient_project_access",
] as const;

const commentWriteKinds = [...issueReadKinds, "insufficient_project_access"] as const;

const dependencyWriteKinds = [
  ...issueReadKinds,
  "insufficient_project_access",
  "self_dependency",
  "cross_project_dependency",
  "dependency_cycle",
] as const;
const linkAddKinds = [...commentWriteKinds, "issue_link_exists"] as const;
const linkRemoveKinds = [...commentWriteKinds, "issue_link_not_found"] as const;
const knowledgeReadKinds = ["not_signed_in", "knowledge_entry_not_found"] as const;
const knowledgeWriteKinds = [...knowledgeReadKinds, "insufficient_project_access"] as const;
const knowledgeDeleteKinds = [
  ...knowledgeReadKinds,
  "insufficient_project_access",
  "agents_cannot_delete_knowledge",
] as const;
const knowledgeRestoreKinds = [
  ...knowledgeReadKinds,
  "insufficient_project_access",
  "knowledge_entry_purged",
] as const;
const knowledgeTrashKinds = [
  "not_signed_in",
  "project_not_found",
  "insufficient_project_access",
] as const;

function failure<K extends readonly ProjectsErrorKind[]>(c: Context, error: unknown, kinds: K) {
  if (isAgentError(error)) {
    return problemResponse(c, {
      status: agentErrorStatus(error.kind),
      code: error.kind,
      title: error.message,
    });
  }
  if (error instanceof ProjectsError && isKind(error, kinds)) {
    return problemResponse(c, {
      status: statusFor[error.kind],
      code: error.kind,
      title: error.message,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
      ...(error.errors === undefined ? {} : { errors: error.errors }),
      ...(error.review === undefined ? {} : { extensions: { review: error.review } }),
    });
  }
  throw error;
}

export function createProjectsRest(
  service: ProjectsService,
  sessionReader: SessionReader,
  agentAuthenticator: AgentAuthenticator,
) {
  const app = new OpenAPIHono({ defaultHook: validationHook });

  const workActor = async (c: Context): Promise<WorkActor | null> => {
    const identity = await agentAuthenticator(c.req.raw);
    if (identity !== null) {
      assertDispatchRestAllowed(identity, c.req.method, c.req.path);
      return { kind: "agent", identity };
    }
    const account = await sessionReader(c);
    return account === null ? null : { kind: "human", account };
  };

  const projectLifecycleActor = async (c: Context): Promise<WorkActor | null> => {
    const identity = await agentAuthenticator(c.req.raw);
    if (identity !== null) return { kind: "agent", identity };
    const account = await sessionReader(c);
    return account === null ? null : { kind: "human", account };
  };

  const fenceKnowledgeEntry = async (actor: WorkActor | null, entryId: string) => {
    if (actor?.kind !== "agent" || actor.identity.dispatchScope === undefined) return;
    const entryProjectId = await service.knowledgeProjectId(entryId);
    if (entryProjectId !== actor.identity.dispatchScope.projectId) {
      throw new AgentsError("dispatch_forbidden");
    }
  };

  app.openapi(listReviewQueue, async (c) => {
    try {
      const { workspaceId } = c.req.valid("param");
      return c.json(await service.listReviewQueue(await workActor(c), workspaceId), 200);
    } catch (error) {
      return failure(c, error, reviewQueueKinds);
    }
  });

  app.openapi(acceptReviewQueue, async (c) => {
    try {
      const { workspaceId } = c.req.valid("param");
      return c.json(
        await service.acceptReviewQueue(await workActor(c), workspaceId, c.req.valid("json")),
        200,
      );
    } catch (error) {
      return failure(c, error, acceptReviewKinds);
    }
  });

  app.openapi(sendBackIssue, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(
        await service.sendBackIssue(await workActor(c), issueId, c.req.valid("json")),
        200,
      );
    } catch (error) {
      return failure(c, error, sendBackKinds);
    }
  });

  app.openapi(listProjects, async (c) => {
    try {
      const { workspaceId } = c.req.valid("param");
      return c.json(await service.listProjects(await workActor(c), workspaceId), 200);
    } catch (error) {
      return failure(c, error, workspaceListKinds);
    }
  });

  app.openapi(createProject, async (c) => {
    try {
      const { workspaceId } = c.req.valid("param");
      return c.json(
        await service.createProject(await sessionReader(c), workspaceId, c.req.valid("json")),
        201,
      );
    } catch (error) {
      return failure(c, error, workspaceCreateKinds);
    }
  });

  app.openapi(getProject, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(await service.getProject(await workActor(c), projectId), 200);
    } catch (error) {
      return failure(c, error, projectReadKinds);
    }
  });

  app.openapi(updateProject, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(
        await service.updateProject(await sessionReader(c), projectId, c.req.valid("json")),
        200,
      );
    } catch (error) {
      return failure(c, error, projectUpdateKinds);
    }
  });

  app.openapi(deleteProject, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      await service.deleteProject(await projectLifecycleActor(c), projectId);
      return c.body(null, 204);
    } catch (error) {
      return failure(c, error, projectDeleteKinds);
    }
  });

  app.openapi(restoreProject, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(await service.restoreProject(await projectLifecycleActor(c), projectId), 200);
    } catch (error) {
      return failure(c, error, projectRestoreKinds);
    }
  });

  app.openapi(purgeProject, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(await service.purgeProject(await projectLifecycleActor(c), projectId), 200);
    } catch (error) {
      return failure(c, error, projectRestoreKinds);
    }
  });

  app.openapi(listWorkspaceProjectTrash, async (c) => {
    try {
      const { workspaceId } = c.req.valid("param");
      return c.json(
        await service.listWorkspaceProjectTrash(await projectLifecycleActor(c), workspaceId),
        200,
      );
    } catch (error) {
      return failure(c, error, workspaceProjectTrashKinds);
    }
  });

  app.openapi(emptyWorkspaceProjectTrash, async (c) => {
    try {
      const { workspaceId } = c.req.valid("param");
      return c.json(
        await service.emptyWorkspaceProjectTrash(await projectLifecycleActor(c), workspaceId),
        200,
      );
    } catch (error) {
      return failure(c, error, workspaceProjectTrashKinds);
    }
  });

  app.openapi(setProjectFallbackPolicy, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(
        await service.setProjectFallbackPolicy(
          await sessionReader(c),
          projectId,
          c.req.valid("json"),
        ),
        200,
      );
    } catch (error) {
      return failure(c, error, projectWriteKinds);
    }
  });

  app.openapi(setProjectAgentIntakeStatus, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(
        await service.setProjectAgentIntakeStatus(
          await sessionReader(c),
          projectId,
          c.req.valid("json"),
        ),
        200,
      );
    } catch (error) {
      return failure(c, error, projectWriteKinds);
    }
  });

  app.openapi(listProjectAccess, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(await service.listProjectAccess(await sessionReader(c), projectId), 200);
    } catch (error) {
      return failure(c, error, projectWriteKinds);
    }
  });

  app.openapi(listProjectAccessCandidates, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(
        await service.listProjectAccessCandidates(await sessionReader(c), projectId),
        200,
      );
    } catch (error) {
      return failure(c, error, projectWriteKinds);
    }
  });

  app.openapi(projectAccessHumanIds, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(await service.projectAccessHumanIds(await sessionReader(c), projectId), 200);
    } catch (error) {
      return failure(c, error, projectWriteKinds);
    }
  });

  app.openapi(setProjectAccess, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(
        await service.setProjectAccess(await sessionReader(c), projectId, c.req.valid("json")),
        200,
      );
    } catch (error) {
      return failure(c, error, accessKinds);
    }
  });

  app.openapi(removeProjectAccess, async (c) => {
    try {
      const { projectId, humanId } = c.req.valid("param");
      await service.removeProjectAccess(await sessionReader(c), projectId, humanId);
      return c.body(null, 204);
    } catch (error) {
      return failure(c, error, accessKinds);
    }
  });

  app.openapi(listIssues, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(await service.listIssues(await workActor(c), projectId), 200);
    } catch (error) {
      return failure(c, error, projectReadKinds);
    }
  });

  app.openapi(listMentionCandidates, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(await service.listMentionCandidates(await workActor(c), projectId), 200);
    } catch (error) {
      return failure(c, error, projectReadKinds);
    }
  });

  app.openapi(createIssue, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(
        await service.createIssue(await workActor(c), projectId, c.req.valid("json")),
        201,
      );
    } catch (error) {
      return failure(c, error, issueCreateKinds);
    }
  });

  app.openapi(getIssue, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(await service.getIssue(await workActor(c), issueId), 200);
    } catch (error) {
      return failure(c, error, issueReadKinds);
    }
  });

  app.openapi(getIssueReviewContext, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(await service.getIssueReviewContext(await workActor(c), issueId), 200);
    } catch (error) {
      return failure(c, error, issueReadKinds);
    }
  });

  app.openapi(deleteIssue, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      await service.deleteIssue(await workActor(c), issueId);
      return c.body(null, 204);
    } catch (error) {
      return failure(c, error, issueDeleteKinds);
    }
  });

  app.openapi(restoreIssue, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(await service.restoreIssue(await workActor(c), issueId), 200);
    } catch (error) {
      return failure(c, error, issueRestoreKinds);
    }
  });

  app.openapi(purgeIssue, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(await service.purgeIssue(await workActor(c), issueId), 200);
    } catch (error) {
      return failure(c, error, issuePurgeKinds);
    }
  });

  app.openapi(listTrash, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(await service.listTrash(await workActor(c), projectId), 200);
    } catch (error) {
      return failure(c, error, trashListKinds);
    }
  });

  app.openapi(emptyProjectTrash, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(
        await service.emptyProjectTrash(await workActor(c), projectId, c.req.valid("json")),
        200,
      );
    } catch (error) {
      return failure(c, error, emptyTrashKinds);
    }
  });

  app.openapi(updateIssue, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(
        await service.updateIssue(await workActor(c), issueId, c.req.valid("json")),
        200,
      );
    } catch (error) {
      return failure(c, error, issueWriteKinds);
    }
  });

  app.openapi(listLabels, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(await service.listLabels(await workActor(c), projectId), 200);
    } catch (error) {
      return failure(c, error, labelReadKinds);
    }
  });

  app.openapi(createLabel, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(
        await service.createLabel(await workActor(c), projectId, c.req.valid("json")),
        201,
      );
    } catch (error) {
      return failure(c, error, labelWriteKinds);
    }
  });

  app.openapi(updateLabel, async (c) => {
    try {
      const { labelId } = c.req.valid("param");
      return c.json(
        await service.updateLabel(await workActor(c), labelId, c.req.valid("json")),
        200,
      );
    } catch (error) {
      return failure(c, error, labelByIdWriteKinds);
    }
  });

  app.openapi(deleteLabel, async (c) => {
    try {
      const { labelId } = c.req.valid("param");
      await service.deleteLabel(await workActor(c), labelId);
      return c.body(null, 204);
    } catch (error) {
      return failure(c, error, labelByIdDeleteKinds);
    }
  });

  app.openapi(attachIssueLabel, async (c) => {
    try {
      const { issueId, labelId } = c.req.valid("param");
      return c.json(await service.attachLabel(await workActor(c), issueId, labelId), 201);
    } catch (error) {
      return failure(c, error, issueLabelWriteKinds);
    }
  });

  app.openapi(detachIssueLabel, async (c) => {
    try {
      const { issueId, labelId } = c.req.valid("param");
      return c.json(await service.detachLabel(await workActor(c), issueId, labelId), 200);
    } catch (error) {
      return failure(c, error, issueLabelWriteKinds);
    }
  });

  app.openapi(setIssueFallbackPolicyOverride, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(
        await service.setIssueFallbackPolicyOverride(
          await sessionReader(c),
          issueId,
          c.req.valid("json"),
        ),
        200,
      );
    } catch (error) {
      return failure(c, error, commentWriteKinds);
    }
  });

  app.openapi(addBlockedBy, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(
        await service.addBlockedBy(await workActor(c), issueId, c.req.valid("json")),
        201,
      );
    } catch (error) {
      return failure(c, error, dependencyWriteKinds);
    }
  });

  app.openapi(removeBlockedBy, async (c) => {
    try {
      const { issueId, blockedByIssueId } = c.req.valid("param");
      await service.removeBlockedBy(await workActor(c), issueId, blockedByIssueId);
      return c.body(null, 204);
    } catch (error) {
      return failure(c, error, commentWriteKinds);
    }
  });

  app.openapi(listBlockedBy, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(await service.listBlockedBy(await workActor(c), issueId), 200);
    } catch (error) {
      return failure(c, error, issueReadKinds);
    }
  });

  app.openapi(listBlocking, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(await service.listBlocking(await workActor(c), issueId), 200);
    } catch (error) {
      return failure(c, error, issueReadKinds);
    }
  });
  app.openapi(listComments, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(await service.listComments(await workActor(c), issueId), 200);
    } catch (error) {
      return failure(c, error, issueReadKinds);
    }
  });

  app.openapi(listIssueActivity, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(await service.listIssueActivity(await workActor(c), issueId), 200);
    } catch (error) {
      return failure(c, error, issueReadKinds);
    }
  });

  app.openapi(createComment, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(
        await service.createComment(await workActor(c), issueId, c.req.valid("json")),
        201,
      );
    } catch (error) {
      return failure(c, error, commentWriteKinds);
    }
  });

  app.openapi(createIssueLink, async (c) => {
    try {
      const { issueId } = c.req.valid("param");
      return c.json(
        await service.addIssueLink(await workActor(c), issueId, c.req.valid("json")),
        201,
      );
    } catch (error) {
      return failure(c, error, linkAddKinds);
    }
  });

  app.openapi(removeIssueLink, async (c) => {
    try {
      const { issueId, linkId } = c.req.valid("param");
      await service.removeIssueLink(await workActor(c), issueId, linkId);
      return c.body(null, 204);
    } catch (error) {
      return failure(c, error, linkRemoveKinds);
    }
  });

  app.openapi(listActivity, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(await service.listActivity(await workActor(c), projectId), 200);
    } catch (error) {
      return failure(c, error, projectReadKinds);
    }
  });

  app.openapi(getProjectTelemetry, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      const { window } = c.req.valid("query");
      return c.json(
        await service.getProjectTelemetry(await workActor(c), projectId, { window }),
        200,
      );
    } catch (error) {
      return failure(c, error, projectReadKinds);
    }
  });

  app.openapi(listKnowledge, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      const query = c.req.valid("query");
      return c.json(
        await service.listKnowledge(await workActor(c), projectId, {
          q: query.q,
          tags: query.tag,
        }),
        200,
      );
    } catch (error) {
      return failure(c, error, projectReadKinds);
    }
  });

  app.openapi(createKnowledge, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(
        await service.createKnowledge(await workActor(c), projectId, c.req.valid("json")),
        201,
      );
    } catch (error) {
      return failure(c, error, projectWriteKinds);
    }
  });

  app.openapi(getKnowledge, async (c) => {
    try {
      const { entryId } = c.req.valid("param");
      const actor = await workActor(c);
      await fenceKnowledgeEntry(actor, entryId);
      return c.json(await service.getKnowledge(actor, entryId), 200);
    } catch (error) {
      return failure(c, error, knowledgeReadKinds);
    }
  });

  app.openapi(updateKnowledge, async (c) => {
    try {
      const { entryId } = c.req.valid("param");
      const actor = await workActor(c);
      await fenceKnowledgeEntry(actor, entryId);
      return c.json(await service.updateKnowledge(actor, entryId, c.req.valid("json")), 200);
    } catch (error) {
      return failure(c, error, knowledgeWriteKinds);
    }
  });

  app.openapi(listKnowledgeTrash, async (c) => {
    try {
      const { projectId } = c.req.valid("param");
      return c.json(await service.listKnowledgeTrash(await workActor(c), projectId), 200);
    } catch (error) {
      return failure(c, error, knowledgeTrashKinds);
    }
  });

  app.openapi(deleteKnowledge, async (c) => {
    try {
      const { entryId } = c.req.valid("param");
      const actor = await workActor(c);
      await fenceKnowledgeEntry(actor, entryId);
      await service.deleteKnowledge(actor, entryId);
      return c.body(null, 204);
    } catch (error) {
      return failure(c, error, knowledgeDeleteKinds);
    }
  });

  app.openapi(restoreKnowledge, async (c) => {
    try {
      const { entryId } = c.req.valid("param");
      const actor = await workActor(c);
      await fenceKnowledgeEntry(actor, entryId);
      return c.json(await service.restoreKnowledge(actor, entryId), 200);
    } catch (error) {
      return failure(c, error, knowledgeRestoreKinds);
    }
  });

  app.openapi(purgeKnowledge, async (c) => {
    try {
      const { entryId } = c.req.valid("param");
      const actor = await workActor(c);
      await fenceKnowledgeEntry(actor, entryId);
      return c.json(await service.purgeKnowledge(actor, entryId), 200);
    } catch (error) {
      return failure(c, error, knowledgeRestoreKinds);
    }
  });

  return app;
}
