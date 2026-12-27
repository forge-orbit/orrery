import { randomUUID } from "node:crypto";
import type {
  IssueReviewVisitExitReason,
  IssueReviewVisitSource,
  IssueStatus,
} from "@orrery/contract";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  issueRequirementsRevisions,
  issues,
  issueReviewVisits,
  reviewAttemptTerminations,
  reviewCheckReports,
  reviewReports,
} from "../../db/schema.ts";
import type { DbTransaction } from "../../platform/db.ts";

/**
 * Requirements history and Review visits (#404). These are store-level
 * operations shared by the projects service and the work-session handoff, so
 * every write that enters or leaves Review keeps the same invariants:
 *
 * - an issue always has a requirements revision matching its current text;
 * - at most one visit is open, and it exists exactly while the issue is in
 *   Review (Trash hides it, purge deletes it);
 * - a visit's requirements revision and discussion boundary never change.
 */

export type ReviewActor = {
  humanId: string | null;
  agentId: string | null;
};

type IssueSnapshot = {
  id: string;
  title: string;
  body: string;
  status: IssueStatus;
};

/**
 * Callers hold the issue's row lock for the transaction (create, update, or a
 * Work session handoff), so this read is serialized against every other writer
 * without taking a second raw lock that would bypass platform/locks.ts.
 */
async function readIssueSnapshot(tx: DbTransaction, issueId: string): Promise<IssueSnapshot> {
  const [row] = await tx
    .select({
      id: issues.id,
      title: issues.title,
      body: issues.body,
      status: issues.status,
    })
    .from(issues)
    .where(eq(issues.id, issueId))
    .limit(1);
  if (row === undefined) throw new Error(`issue ${issueId} is missing`);
  return row;
}

async function appendRequirementsRevision(
  tx: DbTransaction,
  issue: IssueSnapshot,
  actor: ReviewActor,
  nextRevision: number,
): Promise<{ id: string; revision: number }> {
  const [created] = await tx
    .insert(issueRequirementsRevisions)
    .values({
      id: randomUUID(),
      issueId: issue.id,
      revision: nextRevision,
      title: issue.title,
      body: issue.body,
      createdByHumanId: actor.humanId,
      createdByAgentId: actor.agentId,
      createdAt: sql`statement_timestamp()`,
    })
    .returning({
      id: issueRequirementsRevisions.id,
      revision: issueRequirementsRevisions.revision,
    });
  if (created === undefined) {
    throw new Error(`the requirements revision for ${issue.id} was not created`);
  }
  return created;
}

/** Append a revision only when the stored text no longer matches the issue. */
async function captureForSnapshot(
  tx: DbTransaction,
  issue: IssueSnapshot,
  actor: ReviewActor,
): Promise<{ id: string; revision: number }> {
  const [latest] = await tx
    .select({
      id: issueRequirementsRevisions.id,
      revision: issueRequirementsRevisions.revision,
      title: issueRequirementsRevisions.title,
      body: issueRequirementsRevisions.body,
    })
    .from(issueRequirementsRevisions)
    .where(eq(issueRequirementsRevisions.issueId, issue.id))
    .orderBy(desc(issueRequirementsRevisions.revision))
    .limit(1);
  if (latest !== undefined && latest.title === issue.title && latest.body === issue.body) {
    return { id: latest.id, revision: latest.revision };
  }
  return appendRequirementsRevision(tx, issue, actor, (latest?.revision ?? 0) + 1);
}

/**
 * Append a revision only when the stored text no longer matches the issue.
 * Title and body edits are what create history; labels, priority, assignment
 * and comments never reach this function. Callers hold the issue row lock, so
 * the latest revision cannot change between the read and the insert.
 */
export async function captureRequirementsRevision(
  tx: DbTransaction,
  issueId: string,
  actor: ReviewActor,
): Promise<{ id: string; revision: number }> {
  const issue = await readIssueSnapshot(tx, issueId);
  return captureForSnapshot(tx, issue, actor);
}

/**
 * Open the issue's next Review visit. A handoff and a human move both land
 * here; the visit freezes the current requirements revision and the discussion
 * boundary at this instant. Re-entering while a visit is already open is a
 * no-op, so a retried caller cannot split one stay into two visits.
 */
export async function recordReviewEntry(
  tx: DbTransaction,
  issueId: string,
  source: IssueReviewVisitSource,
  actor: ReviewActor,
): Promise<void> {
  const issue = await readIssueSnapshot(tx, issueId);
  if (issue.status !== "review") {
    throw new Error(`issue ${issueId} entered Review with status ${issue.status}`);
  }
  const [open] = await tx
    .select({ id: issueReviewVisits.id })
    .from(issueReviewVisits)
    .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt)))
    .limit(1);
  if (open !== undefined) return;

  // Capture only when a visit actually opens; an idempotent retry must not
  // append a revision just because the text changed since the first call.
  const revision = await captureForSnapshot(tx, issue, actor);
  const [latest] = await tx
    .select({ sequence: sql<number>`coalesce(max(${issueReviewVisits.sequence}), 0)::int` })
    .from(issueReviewVisits)
    .where(eq(issueReviewVisits.issueId, issueId));
  const nextSequence = (latest?.sequence ?? 0) + 1;

  await tx.insert(issueReviewVisits).values({
    id: randomUUID(),
    issueId,
    sequence: nextSequence,
    requirementsRevisionId: revision.id,
    source,
    enteredAt: sql`statement_timestamp()`,
    discussionBoundaryAt: sql`statement_timestamp()`,
  });
}

/** Close every open visit for these issues after one reviewed human decision. */
export async function closeReviewVisits(
  tx: DbTransaction,
  issueIds: readonly string[],
  exitReason: IssueReviewVisitExitReason,
): Promise<void> {
  if (issueIds.length === 0) return;
  await tx
    .update(issueReviewVisits)
    .set({ exitedAt: sql`statement_timestamp()`, exitReason })
    .where(
      and(inArray(issueReviewVisits.issueId, [...issueIds]), isNull(issueReviewVisits.exitedAt)),
    );
}

/** Close the open visit, if any. Leaving Review with no visit is still legal. */
export async function closeReviewVisit(
  tx: DbTransaction,
  issueId: string,
  exitReason: IssueReviewVisitExitReason,
): Promise<void> {
  await closeReviewVisits(tx, [issueId], exitReason);
}

/** The exit that a status move out of Review records. */
export function reviewExitReason(status: IssueStatus): IssueReviewVisitExitReason {
  if (status === "done") return "accepted";
  if (status === "todo") return "sent_back";
  return "moved";
}

/**
 * Purge removes retained requirements, visit context and review reports with
 * the issue. Snapshots (requirements revisions), reports, trusted check
 * evidence and attempt termination rows never outlive a purged issue.
 */
export async function deleteReviewContext(
  tx: DbTransaction,
  issueIds: readonly string[],
): Promise<void> {
  if (issueIds.length === 0) return;
  const ids = [...issueIds];
  await tx.delete(reviewReports).where(inArray(reviewReports.issueId, ids));
  await tx.delete(reviewCheckReports).where(inArray(reviewCheckReports.issueId, ids));
  await tx.delete(reviewAttemptTerminations).where(inArray(reviewAttemptTerminations.issueId, ids));
  await tx.delete(issueReviewVisits).where(inArray(issueReviewVisits.issueId, ids));
  await tx
    .delete(issueRequirementsRevisions)
    .where(inArray(issueRequirementsRevisions.issueId, ids));
}
