import { randomUUID } from "node:crypto";
import type {
  IssueReviewVisitExitReason,
  IssueReviewVisitSource,
  IssueStatus,
} from "@orrery/contract";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { issueRequirementsRevisions, issues, issueReviewVisits } from "../../db/schema.ts";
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

/** Callers already hold the issue lock; the re-read keeps the capture honest. */
async function lockIssueSnapshot(tx: DbTransaction, issueId: string): Promise<IssueSnapshot> {
  const [row] = await tx
    .select({
      id: issues.id,
      title: issues.title,
      body: issues.body,
      status: issues.status,
    })
    .from(issues)
    .where(eq(issues.id, issueId))
    .limit(1)
    .for("update");
  if (row === undefined) throw new Error(`issue ${issueId} is missing`);
  return row;
}

async function insertRequirementsRevision(
  tx: DbTransaction,
  issueId: string,
  title: string,
  body: string,
  actor: ReviewActor,
): Promise<{ id: string; revision: number }> {
  const [latest] = await tx
    .select({ revision: issueRequirementsRevisions.revision })
    .from(issueRequirementsRevisions)
    .where(eq(issueRequirementsRevisions.issueId, issueId))
    .orderBy(desc(issueRequirementsRevisions.revision))
    .limit(1);
  const [created] = await tx
    .insert(issueRequirementsRevisions)
    .values({
      id: randomUUID(),
      issueId,
      revision: (latest?.revision ?? 0) + 1,
      title,
      body,
      createdByHumanId: actor.humanId,
      createdByAgentId: actor.agentId,
      createdAt: sql`statement_timestamp()`,
    })
    .returning({
      id: issueRequirementsRevisions.id,
      revision: issueRequirementsRevisions.revision,
    });
  if (created === undefined)
    throw new Error(`the requirements revision for ${issueId} was not created`);
  return created;
}

/**
 * Append a revision only when the stored text no longer matches the issue.
 * Title and body edits are what create history; labels, priority, assignment
 * and comments never reach this function.
 */
export async function captureRequirementsRevision(
  tx: DbTransaction,
  issueId: string,
  actor: ReviewActor,
): Promise<{ id: string; revision: number }> {
  const issue = await lockIssueSnapshot(tx, issueId);
  const [latest] = await tx
    .select({
      id: issueRequirementsRevisions.id,
      revision: issueRequirementsRevisions.revision,
      title: issueRequirementsRevisions.title,
      body: issueRequirementsRevisions.body,
    })
    .from(issueRequirementsRevisions)
    .where(eq(issueRequirementsRevisions.issueId, issueId))
    .orderBy(desc(issueRequirementsRevisions.revision))
    .limit(1);
  if (latest !== undefined && latest.title === issue.title && latest.body === issue.body) {
    return { id: latest.id, revision: latest.revision };
  }
  return insertRequirementsRevision(tx, issueId, issue.title, issue.body, actor);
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
  const revision = await captureRequirementsRevision(tx, issueId, actor);
  const issue = await lockIssueSnapshot(tx, issueId);
  if (issue.status !== "review") {
    throw new Error(`issue ${issueId} entered Review with status ${issue.status}`);
  }
  const [open] = await tx
    .select({ id: issueReviewVisits.id })
    .from(issueReviewVisits)
    .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt)))
    .limit(1);
  if (open !== undefined) return;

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

/** Close the open visit, if any. Leaving Review with no visit is still legal. */
export async function closeReviewVisit(
  tx: DbTransaction,
  issueId: string,
  exitReason: IssueReviewVisitExitReason,
): Promise<void> {
  await tx
    .update(issueReviewVisits)
    .set({ exitedAt: sql`statement_timestamp()`, exitReason })
    .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt)));
}

/** The exit that a status move out of Review records. */
export function reviewExitReason(status: IssueStatus): IssueReviewVisitExitReason {
  if (status === "done") return "accepted";
  if (status === "todo") return "sent_back";
  return "moved";
}

/** Purge removes retained requirements and visit context with the issue. */
export async function deleteReviewContext(
  tx: DbTransaction,
  issueIds: readonly string[],
): Promise<void> {
  if (issueIds.length === 0) return;
  await tx.delete(issueReviewVisits).where(inArray(issueReviewVisits.issueId, [...issueIds]));
  await tx
    .delete(issueRequirementsRevisions)
    .where(inArray(issueRequirementsRevisions.issueId, [...issueIds]));
}
