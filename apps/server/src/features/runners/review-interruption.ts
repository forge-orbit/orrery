import type {
  ExpectedReview,
  OpenReviewAttemptState,
  ReviewAttemptSummary,
  ReviewCancellation,
  ReviewConflict,
  ReviewInterruption,
  ReviewTarget,
} from "@orrery/contract";
import { WorkSessionPurpose, WorkSessionStatus } from "@orrery/contract";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { DbTransaction } from "../../platform/db.ts";
import { lockRows, sortedLockIds } from "../../platform/locks.ts";

import {
  dispatchTokens,
  issueReviewVisits,
  issues,
  reviewAttemptContexts,
  runnerCommands,
  runnerDispatches,
  workSessions,
} from "../../db/schema.ts";
import type { NotifyActivity } from "../notifications/index.ts";
import type { EnqueueWebhookActivity } from "../webhooks/index.ts";
import { reviewTerminationReasonForSession, settleReviewAttempt } from "../work-sessions/index.ts";
import {
  allocateCommandSeqs,
  enqueueCancelForDispatch,
  lockDispatchRows,
  type SeqAllocator,
} from "./outbox.ts";

const openStates = ["pending", "active", "uncertain"] as const;
type OpenReviewState = (typeof openStates)[number];

function openStateOf(state: string): OpenReviewState {
  if (state === "pending" || state === "active" || state === "uncertain") return state;
  throw new Error(`dispatch state ${state} is not an open review state`);
}

function attemptState(state: OpenReviewState): OpenReviewAttemptState {
  if (state === "pending") return "queued";
  if (state === "active") return "running";
  return "uncertain";
}

function warningFor(state: OpenReviewAttemptState): string {
  if (state === "queued") return "A review is queued. Acting now will cancel it.";
  if (state === "running") return "A review is running. Acting now will cancel it.";
  return "A review attempt is uncertain. Acting now will cancel it.";
}

function targetOf(
  row: { baseSha: string | null; headSha: string | null } | undefined,
): ReviewTarget | null {
  if (row?.baseSha == null || row.headSha == null) return null;
  return { baseSha: row.baseSha, headSha: row.headSha };
}

/**
 * Read the open review warning state for the requested issues from one
 * transaction snapshot. Every requested id appears in the result, with null
 * visit/attempt when the issue is not in an open Review visit/attempt.
 */
export async function readReviewInterruptions(
  tx: DbTransaction,
  issueIds: readonly string[],
): Promise<Map<string, ReviewInterruption>> {
  const ids = [...new Set(issueIds)].toSorted();
  const result = new Map<string, ReviewInterruption>();
  if (ids.length === 0) return result;

  const visits = await tx
    .select({ issueId: issues.id, visitId: issueReviewVisits.id })
    .from(issues)
    .leftJoin(
      issueReviewVisits,
      and(eq(issueReviewVisits.issueId, issues.id), isNull(issueReviewVisits.exitedAt)),
    )
    .where(inArray(issues.id, ids));
  const visitByIssue = new Map(visits.map((row) => [row.issueId, row.visitId]));
  for (const issueId of ids) {
    result.set(issueId, {
      issueId,
      visitId: visitByIssue.get(issueId) ?? null,
      attempt: null,
      warning: null,
    });
  }

  const dispatches = await tx
    .select({
      id: runnerDispatches.id,
      issueId: runnerDispatches.issueId,
      state: runnerDispatches.state,
      dispatchAttemptId: runnerDispatches.dispatchAttemptId,
      requestedByHumanId: runnerDispatches.requestedByHumanId,
      reviewVisitId: reviewAttemptContexts.reviewVisitId,
      baseSha: reviewAttemptContexts.baseSha,
      headSha: reviewAttemptContexts.headSha,
    })
    .from(runnerDispatches)
    .leftJoin(reviewAttemptContexts, eq(reviewAttemptContexts.dispatchId, runnerDispatches.id))
    .where(
      and(
        inArray(runnerDispatches.issueId, ids),
        eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
        inArray(runnerDispatches.state, [...openStates]),
        isNull(runnerDispatches.endedAt),
      ),
    )
    .orderBy(desc(runnerDispatches.createdAt), desc(runnerDispatches.id));

  for (const row of dispatches) {
    const current = result.get(row.issueId);
    if (current === undefined || current.attempt !== null) continue;
    const visitId = row.reviewVisitId ?? current.visitId;
    if (visitId === null) continue;
    const state = attemptState(openStateOf(row.state));
    const attempt: ReviewAttemptSummary = {
      dispatchId: row.id,
      dispatchAttemptId: row.dispatchAttemptId,
      state,
      visitId,
      requestedByHumanId: row.requestedByHumanId,
      target: targetOf(row),
    };
    result.set(row.issueId, {
      issueId: row.issueId,
      visitId,
      attempt,
      warning: warningFor(state),
    });
  }
  return result;
}

export function buildReviewConflict(
  issueId: string,
  expected: ExpectedReview | null,
  current: ReviewInterruption,
): ReviewConflict {
  return { issueId, expected, current };
}

/**
 * End the active Work session rows of cancelled review dispatches. Expired
 * leases become `expired`; live leases become `released`. Idempotent for rows
 * whose session already ended.
 */
export async function endReviewWorkSessions(
  tx: DbTransaction,
  sessionIds: readonly (string | null)[],
): Promise<{ expired: Set<string>; released: Set<string> }> {
  const ids = [...new Set(sessionIds.filter((id): id is string => id !== null))].toSorted();
  if (ids.length === 0) return { expired: new Set(), released: new Set() };
  const expiredRows = await tx
    .update(workSessions)
    .set({
      status: WorkSessionStatus.enum.expired,
      endedAt: sql`statement_timestamp()`,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(
      and(
        inArray(workSessions.id, ids),
        eq(workSessions.status, WorkSessionStatus.enum.active),
        lte(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
      ),
    )
    .returning({ id: workSessions.id });
  const releasedRows = await tx
    .update(workSessions)
    .set({
      status: WorkSessionStatus.enum.released,
      endedAt: sql`statement_timestamp()`,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(
      and(
        inArray(workSessions.id, ids),
        eq(workSessions.status, WorkSessionStatus.enum.active),
        gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
      ),
    )
    .returning({ id: workSessions.id });
  return {
    expired: new Set(expiredRows.map((row) => row.id)),
    released: new Set(releasedRows.map((row) => row.id)),
  };
}

type OpenReviewDispatch = {
  id: string;
  issueId: string;
  runnerId: string;
  dispatchAttemptId: string;
  state: OpenReviewState;
  requestedByHumanId: string;
  workSessionId: string | null;
  agentId: string;
};

function toOpenReviewDispatch(row: {
  id: string;
  issueId: string;
  runnerId: string;
  dispatchAttemptId: string;
  state: string;
  requestedByHumanId: string;
  workSessionId: string | null;
  agentId: string;
}): OpenReviewDispatch {
  return {
    id: row.id,
    issueId: row.issueId,
    runnerId: row.runnerId,
    dispatchAttemptId: row.dispatchAttemptId,
    state: openStateOf(row.state),
    requestedByHumanId: row.requestedByHumanId,
    workSessionId: row.workSessionId,
    agentId: row.agentId,
  };
}

const openDispatchColumns = {
  id: runnerDispatches.id,
  issueId: runnerDispatches.issueId,
  runnerId: runnerDispatches.runnerId,
  dispatchAttemptId: runnerDispatches.dispatchAttemptId,
  state: runnerDispatches.state,
  requestedByHumanId: runnerDispatches.requestedByHumanId,
  workSessionId: runnerDispatches.workSessionId,
  agentId: runnerDispatches.agentId,
};

async function openReviewDispatchesForIssues(
  tx: DbTransaction,
  issueIds: readonly string[],
): Promise<OpenReviewDispatch[]> {
  if (issueIds.length === 0) return [];
  const rows = await tx
    .select(openDispatchColumns)
    .from(runnerDispatches)
    .where(
      and(
        inArray(runnerDispatches.issueId, [...issueIds]),
        eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
        inArray(runnerDispatches.state, [...openStates]),
        isNull(runnerDispatches.endedAt),
      ),
    )
    .orderBy(asc(runnerDispatches.id));
  return rows.map(toOpenReviewDispatch);
}

function cancellationFor(
  row: OpenReviewDispatch,
  reason: string,
  priorState: OpenReviewState,
  context: { reviewVisitId: string; baseSha: string; headSha: string } | undefined,
  openVisitId: string | null,
): ReviewCancellation {
  const visitId = context?.reviewVisitId ?? openVisitId;
  if (visitId === null) {
    throw new Error(`review Dispatch ${row.id} has no Review visit`);
  }
  const state = attemptState(priorState);
  const attempt: ReviewAttemptSummary = {
    dispatchId: row.id,
    dispatchAttemptId: row.dispatchAttemptId,
    state,
    visitId,
    requestedByHumanId: row.requestedByHumanId,
    target: context === undefined ? null : targetOf(context),
  };
  return {
    issueId: row.issueId,
    visitId,
    attempt,
    reason,
  };
}

/**
 * Cancel the review dispatches that are still open under the locks this
 * transaction already holds. Callers must have locked the issues and passed
 * the dispatch rows read after that lock; this helper locks runners,
 * dispatches, commands, tokens and finally Work sessions in the global order.
 */
type CancelReviewDeps = {
  notifyActivity?: NotifyActivity | undefined;
  onActivity?: EnqueueWebhookActivity | undefined;
  locksHeld?: boolean | undefined;
};

/**
 * Lock the complete sorted row union a review cancellation can read or mutate:
 * issues (by the caller) -> runners -> dispatches -> commands -> tokens ->
 * work sessions. No mutation happens before this pass finishes.
 */
async function lockReviewCancellationRows(
  tx: DbTransaction,
  rows: readonly OpenReviewDispatch[],
  locksHeld: boolean,
): Promise<SeqAllocator> {
  const runnerIds = sortedLockIds(rows.map((row) => row.runnerId));
  if (locksHeld) {
    if (runnerIds.length === 0) return { next: () => 1 };
    const maxRows = await tx
      .select({
        runnerId: runnerCommands.runnerId,
        maxSeq: sql<number | null>`max(${runnerCommands.seq})`,
      })
      .from(runnerCommands)
      .where(inArray(runnerCommands.runnerId, runnerIds))
      .groupBy(runnerCommands.runnerId);
    const nextByRunner = new Map(maxRows.map((row) => [row.runnerId, (row.maxSeq ?? 0) + 1]));
    return {
      next: (runnerId) => {
        const value = nextByRunner.get(runnerId) ?? 1;
        nextByRunner.set(runnerId, value + 1);
        return value;
      },
    };
  }
  const seqs = await allocateCommandSeqs(tx, runnerIds);

  const dispatchIds = sortedLockIds(rows.map((row) => row.id));
  if (dispatchIds.length > 0) {
    await lockDispatchRows(tx, dispatchIds);
    const commands = await tx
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
    const tokens = await tx
      .select({ id: dispatchTokens.id })
      .from(dispatchTokens)
      .where(inArray(dispatchTokens.dispatchId, dispatchIds));
    const tokenIds = sortedLockIds(tokens.map((row) => row.id));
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
  }
  const sessionIds = sortedLockIds(
    rows.flatMap((row) => (row.workSessionId === null ? [] : [row.workSessionId])),
  );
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
  return seqs;
}

async function cancelLockedDispatches(
  tx: DbTransaction,
  rows: readonly OpenReviewDispatch[],
  reason: string,
  deps: CancelReviewDeps = {},
  options: { preserveUncertain?: boolean | undefined; locksHeld?: boolean | undefined } = {},
): Promise<ReviewCancellation[]> {
  if (rows.length === 0) return [];
  const dispatchIds = sortedLockIds(rows.map((row) => row.id));
  // Lock runners, dispatch rows, commands, tokens and work sessions once before
  // any settlement/command/token/session mutation.
  const seqs = await lockReviewCancellationRows(tx, rows, options.locksHeld === true);
  const lockedRaw = await tx
    .select(openDispatchColumns)
    .from(runnerDispatches)
    .where(
      and(
        inArray(runnerDispatches.id, dispatchIds),
        eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
        inArray(runnerDispatches.state, [...openStates]),
        isNull(runnerDispatches.endedAt),
      ),
    )
    .orderBy(asc(runnerDispatches.id));
  const locked: OpenReviewDispatch[] = lockedRaw.map(toOpenReviewDispatch);
  if (locked.length === 0) return [];

  const ids = locked.map((row) => row.id);
  const normalRows = locked.filter(
    (row) => !(options.preserveUncertain === true && row.state === "uncertain"),
  );
  const contexts = await tx
    .select({
      dispatchId: reviewAttemptContexts.dispatchId,
      reviewVisitId: reviewAttemptContexts.reviewVisitId,
      baseSha: reviewAttemptContexts.baseSha,
      headSha: reviewAttemptContexts.headSha,
    })
    .from(reviewAttemptContexts)
    .where(inArray(reviewAttemptContexts.dispatchId, ids));
  const contextByDispatch = new Map(contexts.map((row) => [row.dispatchId, row]));
  const issueIds = [...new Set(locked.map((row) => row.issueId))];
  const visits = await tx
    .select({ issueId: issueReviewVisits.issueId, id: issueReviewVisits.id })
    .from(issueReviewVisits)
    .where(and(inArray(issueReviewVisits.issueId, issueIds), isNull(issueReviewVisits.exitedAt)));
  const openVisitByIssue = new Map(visits.map((row) => [row.issueId, row.id]));

  const sessionIds = locked
    .map((row) => row.workSessionId)
    .filter((workSessionId): workSessionId is string => workSessionId !== null);
  const sessionFacts =
    sessionIds.length === 0
      ? []
      : await tx
          .select({
            id: workSessions.id,
            status: workSessions.status,
            live: sql<boolean>`${workSessions.leaseExpiresAt} > statement_timestamp()`,
          })
          .from(workSessions)
          .where(inArray(workSessions.id, sessionIds));
  const sessionById = new Map(sessionFacts.map((row) => [row.id, row]));

  // Settle before ending the Dispatch row: the helper's cancel policy inspects
  // the live Dispatch state (queued retire vs active/uncertain cancel command).
  for (const row of normalRows) {
    const facts = row.workSessionId === null ? null : (sessionById.get(row.workSessionId) ?? null);
    await settleReviewAttempt(tx, {
      dispatchId: row.id,
      issueId: row.issueId,
      workSessionId: row.workSessionId,
      agentId: row.agentId,
      reason: reviewTerminationReasonForSession(
        facts === null ? null : { status: facts.status, live: facts.live },
      ),
      priorState: row.state,
      cancel: {
        runnerId: row.runnerId,
        dispatchAttemptId: row.dispatchAttemptId,
        reason,
        enqueueCancel: enqueueCancelForDispatch,
        seqs,
        dispatchLocked: true,
      },
      notify: deps.notifyActivity,
      onActivity: deps.onActivity,
    });
  }

  await tx
    .update(dispatchTokens)
    .set({ revokedAt: sql`statement_timestamp()` })
    .where(and(inArray(dispatchTokens.dispatchId, ids), isNull(dispatchTokens.revokedAt)));

  if (normalRows.length > 0) {
    const normalIds = normalRows.map((row) => row.id);
    await tx
      .update(runnerDispatches)
      .set({
        state: "ended",
        endedAt: sql`statement_timestamp()`,
        needsHumanResolution: false,
      })
      .where(
        and(
          inArray(runnerDispatches.id, normalIds),
          inArray(runnerDispatches.state, [...openStates]),
        ),
      );
  }

  await endReviewWorkSessions(
    tx,
    locked.map((row) => row.workSessionId),
  );

  const cancellations: ReviewCancellation[] = [];
  for (const row of normalRows) {
    cancellations.push(
      cancellationFor(
        row,
        reason,
        row.state,
        contextByDispatch.get(row.id),
        openVisitByIssue.get(row.issueId) ?? null,
      ),
    );
  }
  return cancellations;
}

/**
 * Interrupt every open Review attempt on the given issues (#409). Callers pass
 * the issues they are mutating; the issue row lock is taken in canonical
 * ascending order before any dispatch mutation. `keepRequestedByHumanId`
 * keeps attempts whose requester is still eligible (reassigning to that human).
 */
export async function cancelReviewAttempts(
  tx: DbTransaction,
  input: {
    issueIds: readonly string[];
    reason: string;
    keepRequestedByHumanId?: string | null | undefined;
    onlyPending?: boolean | undefined;
    notifyActivity?: NotifyActivity | undefined;
    onActivity?: EnqueueWebhookActivity | undefined;
  },
): Promise<ReviewCancellation[]> {
  const issueIds = [...new Set(input.issueIds)].toSorted();
  if (issueIds.length === 0) return [];
  await lockRows(
    tx,
    tx.select({ id: issues.id }).from(issues).where(inArray(issues.id, issueIds)),
    issues,
    { strength: "update" },
  );
  const rows = (await openReviewDispatchesForIssues(tx, issueIds)).filter(
    (row) =>
      (input.keepRequestedByHumanId === undefined || input.keepRequestedByHumanId === null
        ? true
        : row.requestedByHumanId !== input.keepRequestedByHumanId) &&
      (input.onlyPending !== true || row.state === "pending"),
  );
  return cancelLockedDispatches(tx, rows, input.reason, {
    notifyActivity: input.notifyActivity,
    onActivity: input.onActivity,
  });
}

/**
 * Interrupt the open review attempts requested by one human across several
 * projects in one sorted lock pass: issues, runners, dispatches, commands,
 * tokens and work sessions are all locked before any settlement write.
 */
export async function cancelReviewAttemptsForProjectsHuman(
  tx: DbTransaction,
  input: {
    projectIds: readonly string[];
    humanId: string;
    reason: string;
    notifyActivity?: NotifyActivity | undefined;
    onActivity?: EnqueueWebhookActivity | undefined;
    locksHeld?: boolean | undefined;
  },
): Promise<ReviewCancellation[]> {
  const projectIds = sortedLockIds(input.projectIds);
  if (projectIds.length === 0) return [];
  const initial = await tx
    .select({ issueId: runnerDispatches.issueId })
    .from(runnerDispatches)
    .where(
      and(
        inArray(runnerDispatches.projectId, projectIds),
        eq(runnerDispatches.requestedByHumanId, input.humanId),
        eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
        inArray(runnerDispatches.state, [...openStates]),
        isNull(runnerDispatches.endedAt),
      ),
    );
  const issueIds = sortedLockIds(initial.map((row) => row.issueId));
  if (issueIds.length === 0) return [];
  if (input.locksHeld !== true) {
    await lockRows(
      tx,
      tx.select({ id: issues.id }).from(issues).where(inArray(issues.id, issueIds)),
      issues,
      { strength: "update" },
    );
  }
  const rowsRaw = await tx
    .select(openDispatchColumns)
    .from(runnerDispatches)
    .where(
      and(
        inArray(runnerDispatches.issueId, issueIds),
        inArray(runnerDispatches.projectId, projectIds),
        eq(runnerDispatches.requestedByHumanId, input.humanId),
        eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
        inArray(runnerDispatches.state, [...openStates]),
        isNull(runnerDispatches.endedAt),
      ),
    )
    .orderBy(asc(runnerDispatches.id));
  const rows = rowsRaw.map(toOpenReviewDispatch);
  // Access loss fences the attempt and preserves `uncertain` for explicit
  // human resolution; #401 requires a human decision, not a silent cancel.
  return cancelLockedDispatches(
    tx,
    rows,
    input.reason,
    {
      notifyActivity: input.notifyActivity,
      onActivity: input.onActivity,
      locksHeld: input.locksHeld,
    },
    { preserveUncertain: true, locksHeld: input.locksHeld },
  );
}

/** Interrupt the review attempts requested by one human for one project. */
export async function cancelReviewAttemptsForProjectHuman(
  tx: DbTransaction,
  input: {
    projectId: string;
    humanId: string;
    reason: string;
    notifyActivity?: NotifyActivity | undefined;
    onActivity?: EnqueueWebhookActivity | undefined;
  },
): Promise<ReviewCancellation[]> {
  return cancelReviewAttemptsForProjectsHuman(tx, {
    projectIds: [input.projectId],
    humanId: input.humanId,
    reason: input.reason,
    notifyActivity: input.notifyActivity,
    onActivity: input.onActivity,
  });
}

/** End any live review Work session linked to these runners' dispatches. */
export async function endReviewSessionsForRunners(
  tx: DbTransaction,
  runnerIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(runnerIds)].toSorted();
  if (ids.length === 0) return;
  const rows = await tx
    .select({ workSessionId: runnerDispatches.workSessionId })
    .from(runnerDispatches)
    .where(
      and(
        inArray(runnerDispatches.runnerId, ids),
        eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
        isNotNull(runnerDispatches.workSessionId),
      ),
    );
  await endReviewWorkSessions(
    tx,
    rows.map((row) => row.workSessionId),
  );
}

/** End any live review Work session linked to a project transfer's dispatches. */
export async function endReviewSessionsForProject(
  tx: DbTransaction,
  projectId: string,
): Promise<void> {
  const rows = await tx
    .select({ workSessionId: runnerDispatches.workSessionId })
    .from(runnerDispatches)
    .where(
      and(
        eq(runnerDispatches.projectId, projectId),
        eq(runnerDispatches.purpose, WorkSessionPurpose.enum.review),
        isNotNull(runnerDispatches.workSessionId),
      ),
    );
  await endReviewWorkSessions(
    tx,
    rows.map((row) => row.workSessionId),
  );
}
