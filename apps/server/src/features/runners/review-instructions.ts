import type { ReviewInstructionContext } from "@orrery/contract";
import { and, count, desc, eq, lte } from "drizzle-orm";
import {
  agents,
  humans,
  issueComments,
  issueRequirementsRevisions,
  issueReviewHandoffs,
  issueReviewVisits,
  reviewAttemptContexts,
  runnerDispatches,
  runs,
} from "../../db/schema.ts";
import type { DbTransaction } from "../../platform/db.ts";

const MAX_CONTEXT_COMMENTS = 20;
const MAX_COMMENT_BODY = 20_000;

type ImplementationRow = {
  agentId: string | null;
  agentName: string | null;
  dispatchHarness: string | null;
  runHarness: string | null;
  dispatchModel: string | null;
  runModel: string | null;
};

async function loadImplementation(
  tx: DbTransaction,
  issueId: string,
  sourceDispatchId: string | null,
): Promise<ReviewInstructionContext["implementation"]> {
  const selectImplementation = () =>
    tx
      .select({
        agentId: runnerDispatches.agentId,
        agentName: agents.name,
        dispatchHarness: runnerDispatches.harness,
        runHarness: runs.harness,
        dispatchModel: runnerDispatches.model,
        runModel: runs.model,
      })
      .from(runnerDispatches)
      .leftJoin(agents, eq(agents.id, runnerDispatches.agentId))
      .leftJoin(runs, eq(runs.id, runnerDispatches.runId));

  let row: ImplementationRow | undefined;
  if (sourceDispatchId !== null) {
    const [source] = await selectImplementation()
      .where(eq(runnerDispatches.id, sourceDispatchId))
      .limit(1);
    row = source;
  }
  if (row === undefined) {
    const [latest] = await selectImplementation()
      .where(
        and(eq(runnerDispatches.issueId, issueId), eq(runnerDispatches.purpose, "implementation")),
      )
      .orderBy(desc(runnerDispatches.createdAt), desc(runnerDispatches.id))
      .limit(1);
    row = latest;
  }
  if (row === undefined) return null;
  return {
    agentId: row.agentId,
    agentName: row.agentName,
    harness: row.runHarness ?? row.dispatchHarness,
    model: row.runModel ?? row.dispatchModel,
  };
}

/**
 * #411: build the frozen prompt inputs for one review Dispatch from its
 * immutable context row and the visit's requirements/discussion snapshot.
 * Deliberately never includes earlier review reports, the implementation
 * conversation, local checkout paths or any credential.
 */
export async function loadReviewInstructionContext(
  tx: DbTransaction,
  dispatchId: string,
): Promise<ReviewInstructionContext | undefined> {
  const [context] = await tx
    .select()
    .from(reviewAttemptContexts)
    .where(eq(reviewAttemptContexts.dispatchId, dispatchId))
    .limit(1);
  if (context === undefined) return undefined;

  const [revision] = await tx
    .select({
      id: issueRequirementsRevisions.id,
      revision: issueRequirementsRevisions.revision,
      title: issueRequirementsRevisions.title,
      body: issueRequirementsRevisions.body,
    })
    .from(issueRequirementsRevisions)
    .where(eq(issueRequirementsRevisions.id, context.requirementsRevisionId))
    .limit(1);
  if (revision === undefined) return undefined;

  const [visit] = await tx
    .select({
      id: issueReviewVisits.id,
      sequence: issueReviewVisits.sequence,
    })
    .from(issueReviewVisits)
    .where(eq(issueReviewVisits.id, context.reviewVisitId))
    .limit(1);
  if (visit === undefined) return undefined;

  // Compare stored timestamps in SQL: round-tripping the cutoff through a JS
  // Date truncates Postgres microseconds and can drop a comment at the same
  // millisecond as the frozen boundary.
  const [totalRow] = await tx
    .select({ total: count() })
    .from(issueComments)
    .innerJoin(reviewAttemptContexts, eq(reviewAttemptContexts.dispatchId, dispatchId))
    .where(
      and(
        eq(issueComments.issueId, context.issueId),
        lte(issueComments.createdAt, reviewAttemptContexts.discussionCutoffAt),
      ),
    );
  const commentRows = await tx
    .select({
      id: issueComments.id,
      body: issueComments.body,
      createdAt: issueComments.createdAt,
      humanDisplayName: humans.displayName,
      humanHandle: humans.handle,
      humanEmail: humans.email,
      agentName: agents.name,
    })
    .from(issueComments)
    .innerJoin(reviewAttemptContexts, eq(reviewAttemptContexts.dispatchId, dispatchId))
    .leftJoin(humans, eq(humans.id, issueComments.createdByHumanId))
    .leftJoin(agents, eq(agents.id, issueComments.createdByAgentId))
    .where(
      and(
        eq(issueComments.issueId, context.issueId),
        lte(issueComments.createdAt, reviewAttemptContexts.discussionCutoffAt),
      ),
    )
    .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
    .limit(MAX_CONTEXT_COMMENTS);
  const discussion = commentRows.toReversed().map((row) => ({
    id: row.id,
    authorName:
      row.humanDisplayName ?? row.humanHandle ?? row.humanEmail ?? row.agentName ?? "Unknown",
    body: row.body.slice(0, MAX_COMMENT_BODY),
    createdAt: row.createdAt.toISOString(),
  }));

  const [handoff] = await tx
    .select()
    .from(issueReviewHandoffs)
    .where(eq(issueReviewHandoffs.visitId, context.reviewVisitId))
    .limit(1);

  const implementation = await loadImplementation(
    tx,
    context.issueId,
    handoff?.sourceDispatchId ?? null,
  );

  return {
    issueId: context.issueId,
    reviewVisitId: context.reviewVisitId,
    reviewVisitSequence: visit.sequence,
    requirementsRevisionId: context.requirementsRevisionId,
    requirementsRevision: revision.revision,
    requirementsTitle: revision.title,
    requirementsBody: revision.body,
    discussionCutoffAt: context.discussionCutoffAt.toISOString(),
    discussionTotal: totalRow?.total ?? 0,
    discussion,
    baseSha: context.baseSha,
    headSha: context.headSha,
    mode: context.mode,
    checkIds: context.checkIds,
    catalogRevision: context.catalogRevision,
    handoff:
      handoff === undefined
        ? null
        : {
            state: handoff.state,
            reason: handoff.reason,
            baseCommit: handoff.baseCommit,
            headCommit: handoff.headCommit,
            branchName: handoff.branchName,
            sourceDispatchId: handoff.sourceDispatchId,
          },
    implementation,
  };
}
