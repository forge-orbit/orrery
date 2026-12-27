import { WorkSession, type ExpectedReview } from "@orrery/contract";
import { postJson } from "../../lib/api.ts";

export function requestStop(
  issueId: string,
  reason?: string,
  expectedReview?: ExpectedReview,
): Promise<WorkSession> {
  const input: {
    reason?: string;
    expectedReview?: ExpectedReview;
  } = {};
  if (reason !== undefined && reason.trim() !== "") input.reason = reason;
  if (expectedReview !== undefined) input.expectedReview = expectedReview;
  return postJson(
    `/api/issues/${encodeURIComponent(issueId)}/work-sessions/stop-request`,
    input,
    (value) => WorkSession.parse(value),
  );
}
