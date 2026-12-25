import { AcceptReviewQueueResponse, type AcceptReviewQueueRequest } from "@orrery/contract";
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
