import {
  AcceptReviewQueueResponse,
  Issue,
  type AcceptReviewQueueRequest,
  type SendBackIssueRequest,
} from "@orrery/contract";
import { postJson } from "../../lib/api.ts";

export function acceptReviewQueueIssues(
  workspaceId: string,
  input: AcceptReviewQueueRequest,
): Promise<AcceptReviewQueueResponse> {
  return postJson(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/review-queue/accept`,
    input,
    (value) => AcceptReviewQueueResponse.parse(value),
  );
}

export function sendBackIssue(issueId: string, input: SendBackIssueRequest): Promise<Issue> {
  return postJson(`/api/issues/${encodeURIComponent(issueId)}/send-back`, input, (value) =>
    Issue.parse(value),
  );
}
