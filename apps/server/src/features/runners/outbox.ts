import { randomUUID } from "node:crypto";
import type {
  CancelCommandPayload,
  DispatchCommandPayload,
  InputResolvedCommandPayload,
  ProbeCatalogCommandPayload,
  ProbeModelCommandPayload,
  ResolveFixCommitCommandPayload,
  ResolveReviewTargetCommandPayload,
} from "@orrery/contract";
import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { runnerCommands, runnerDispatches, runners } from "../../db/schema.ts";
import type { DbTransaction } from "../../platform/db.ts";
import { lockRows, sortedLockIds } from "../../platform/locks.ts";

/** Commands expire in database time; a disconnected runner never sees a stale one. */
export const RUNNER_COMMAND_TTL_SECONDS = 60 * 60;

/** Only the fields needed to bind a command to its Dispatch attempt. */
export type DispatchSeed = {
  id: string;
  dispatchAttemptId: string;
};

export type IssueCommandInput =
  | { issueId: string; kind: "cancel"; reason: string }
  | {
      issueId: string;
      kind: "input_resolved";
      questionId: string;
      resolution: "answered" | "fallback_used";
      answer: string | null;
    };

type EnqueueCommon = {
  runnerId: string;
  ttlSeconds?: number | undefined;
  /** Set by callers that already hold the dispatch row lock. */
  dispatchLocked?: boolean | undefined;
};

/**
 * Dispatch commands are bound to an attempt; runner-level probes (#242) carry
 * no dispatch ids and never touch a dispatch's down cursor. The union keeps the
 * two shapes distinct at every call site.
 */
export type EnqueueRunnerCommandInput = EnqueueCommon &
  (
    | {
        dispatch: DispatchSeed;
        kind: "dispatch" | "cancel" | "input_resolved";
        payload: DispatchCommandPayload | CancelCommandPayload | InputResolvedCommandPayload;
      }
    | {
        dispatch?: undefined;
        kind: "probe_model";
        payload: ProbeModelCommandPayload;
      }
    | {
        dispatch?: undefined;
        kind: "probe_catalog";
        payload: ProbeCatalogCommandPayload;
      }
    | {
        dispatch?: undefined;
        kind: "resolve_review_target";
        payload: ResolveReviewTargetCommandPayload;
      }
    | {
        dispatch?: undefined;
        kind: "resolve_fix_commit";
        payload: ResolveFixCommitCommandPayload;
      }
  );

export type SeqAllocator = { next: (runnerId: string) => number };

/**
 * Global lock order (issues -> runners -> runner_dispatches): every outbox
 * writer locks the affected dispatch rows in ascending id order after the
 * runner rows are held, so `acceptDispatch` and cancel cascades cannot AB-BA.
 */
export async function lockDispatchRows(tx: DbTransaction, dispatchIds: readonly string[]) {
  const ordered = sortedLockIds(dispatchIds);
  if (ordered.length === 0) return;
  await lockRows(
    tx,
    tx
      .select({ id: runnerDispatches.id })
      .from(runnerDispatches)
      .where(inArray(runnerDispatches.id, ordered)),
    runnerDispatches,
    { strength: "update" },
  );
}

/**
 * Derive each runner's next command sequence when the caller already holds
 * `FOR UPDATE` locks on every target runner row in canonical lock order.
 */
export async function readCommandSeqs(
  tx: DbTransaction,
  runnerIds: readonly string[],
): Promise<SeqAllocator> {
  const ordered = sortedLockIds(runnerIds);
  const next = new Map<string, number>(ordered.map((id) => [id, 1]));
  if (ordered.length === 0) return { next: (runnerId) => next.get(runnerId) ?? 1 };

  const rows = await tx
    .select({
      runnerId: runnerCommands.runnerId,
      maxSeq: sql<number | null>`max(${runnerCommands.seq})`,
    })
    .from(runnerCommands)
    .where(inArray(runnerCommands.runnerId, ordered))
    .groupBy(runnerCommands.runnerId);
  for (const row of rows) next.set(row.runnerId, (row.maxSeq ?? 0) + 1);
  return {
    next: (runnerId) => {
      const value = next.get(runnerId) ?? 1;
      next.set(runnerId, value + 1);
      return value;
    },
  };
}

/**
 * Lock every target runner row once, ascending by id (the global lock order),
 * then derive each runner's next command sequence under that lock. Concurrent
 * writers for the same runner therefore cannot collide on (runner_id, seq).
 */
export async function allocateCommandSeqs(
  tx: DbTransaction,
  runnerIds: readonly string[],
): Promise<SeqAllocator> {
  const ordered = sortedLockIds(runnerIds);
  if (ordered.length === 0) return readCommandSeqs(tx, ordered);

  await lockRows(
    tx,
    tx.select({ id: runners.id }).from(runners).where(inArray(runners.id, ordered)),
    runners,
    { strength: "update" },
  );
  return readCommandSeqs(tx, ordered);
}

/** Insert one command, advance the dispatch's down cursor, and ring the doorbell. */
export async function insertRunnerCommand(
  tx: DbTransaction,
  input: EnqueueRunnerCommandInput & { seq: number; dispatchLocked?: boolean | undefined },
) {
  const dispatch = input.dispatch;
  const ttl = input.ttlSeconds ?? RUNNER_COMMAND_TTL_SECONDS;
  if (dispatch !== undefined && input.dispatchLocked !== true) {
    await lockDispatchRows(tx, [dispatch.id]);
  }
  const [row] = await tx
    .insert(runnerCommands)
    .values({
      id: randomUUID(),
      runnerId: input.runnerId,
      dispatchId: dispatch?.id ?? null,
      dispatchAttemptId: dispatch?.dispatchAttemptId ?? null,
      seq: input.seq,
      kind: input.kind,
      payload: input.payload,
      createdAt: sql`statement_timestamp()`,
      expiresAt: sql`statement_timestamp() + make_interval(secs => ${ttl})`,
    })
    .returning();
  if (dispatch !== undefined) {
    await tx
      .update(runnerDispatches)
      .set({ lastDownSeq: sql`greatest(${runnerDispatches.lastDownSeq}, ${input.seq})` })
      .where(eq(runnerDispatches.id, dispatch.id));
  }
  // ID-only doorbell: JSON payloads stay in the durable outbox, well below the
  // 8 KB pg_notify limit. NOTIFY is delivered on COMMIT with this transaction.
  await tx.execute(sql`select pg_notify('runner_commands', ${input.runnerId})`);
  return row;
}

export async function enqueueRunnerCommand(tx: DbTransaction, input: EnqueueRunnerCommandInput) {
  const seqs = await allocateCommandSeqs(tx, [input.runnerId]);
  return insertRunnerCommand(tx, { ...input, seq: seqs.next(input.runnerId) });
}

const activeStates = ["pending", "active", "uncertain"] as const;
const liveDispatchStates = ["active", "uncertain"] as const;

/**
 * Settle every open dispatch on the given runners, inside the caller's
 * transaction. Active and uncertain attempts enqueue a cancel neighbour; a
 * pending attempt was never handed to the runner, so its queued dispatch
 * command is retired without inventing a cancel for it.
 */
export async function cancelDispatchesForRunners(
  tx: DbTransaction,
  runnerIds: readonly string[],
  reason: string,
  options: { seqs?: SeqAllocator | undefined; prelocked?: boolean | undefined } = {},
): Promise<number> {
  if (runnerIds.length === 0) return 0;
  const initialDispatches = await tx
    .select({
      id: runnerDispatches.id,
      runnerId: runnerDispatches.runnerId,
      dispatchAttemptId: runnerDispatches.dispatchAttemptId,
      issueId: runnerDispatches.issueId,
      state: runnerDispatches.state,
      purpose: runnerDispatches.purpose,
    })
    .from(runnerDispatches)
    .where(
      and(
        inArray(runnerDispatches.runnerId, [...runnerIds]),
        inArray(runnerDispatches.state, [...activeStates]),
      ),
    )
    .orderBy(asc(runnerDispatches.id));
  // #410: an uncertain review Dispatch still awaits explicit human resolution;
  // host/member revocation revokes credentials and ends the session but never
  // auto-settles the uncertain attempt itself.
  const dispatches = initialDispatches.filter(
    (row) => !(row.purpose === "review" && row.state === "uncertain"),
  );
  if (dispatches.length === 0) return 0;

  // runners (ascending) are already locked by the revocation plan, or are
  // locked here by allocateCommandSeqs; lock every affected dispatch row in
  // one ascending pass before any command is written.
  const seqs =
    options.seqs ??
    (await allocateCommandSeqs(
      tx,
      dispatches.map((row) => row.runnerId),
    ));
  if (options.prelocked !== true) {
    await lockDispatchRows(
      tx,
      dispatches.map((row) => row.id),
    );
  }
  // The unlocked select above may be stale by the time the locks land: a
  // concurrent settlement (human resolution, lazy end) can have ended a
  // dispatch in between. Re-read under the locks we now hold and only cancel
  // dispatches that are still open — `ended` is absorbing and must never be
  // re-ended or receive a fresh cancel command.
  const stillOpen = await tx
    .select({
      id: runnerDispatches.id,
      state: runnerDispatches.state,
      purpose: runnerDispatches.purpose,
    })
    .from(runnerDispatches)
    .where(
      inArray(
        runnerDispatches.id,
        dispatches.map((row) => row.id),
      ),
    );
  const openStateById = new Map(
    stillOpen
      .filter(
        (row) =>
          (activeStates as readonly string[]).includes(row.state) &&
          !(row.purpose === "review" && row.state === "uncertain"),
      )
      .map((row) => [row.id, row.state]),
  );
  const openDispatches = dispatches.filter((row) => openStateById.has(row.id));
  if (openDispatches.length === 0) return 0;
  for (const row of openDispatches) {
    // #409/#410: the Review settlement helper owns the cancel policy for review
    // attempts (queued retirement or one deduplicated cancel command).
    if (row.purpose === "review") continue;
    if (openStateById.get(row.id) === "pending") {
      await tx
        .update(runnerCommands)
        .set({ ackedAt: sql`statement_timestamp()` })
        .where(
          and(
            eq(runnerCommands.dispatchId, row.id),
            eq(runnerCommands.kind, "dispatch"),
            isNull(runnerCommands.ackedAt),
          ),
        );
      continue;
    }
    const payload: CancelCommandPayload = {
      dispatchId: row.id,
      dispatchAttemptId: row.dispatchAttemptId,
      issueId: row.issueId,
      reason,
    };
    await insertRunnerCommand(tx, {
      runnerId: row.runnerId,
      dispatch: { id: row.id, dispatchAttemptId: row.dispatchAttemptId },
      seq: seqs.next(row.runnerId),
      kind: "cancel",
      payload,
      dispatchLocked: true,
    });
  }
  await tx
    .update(runnerDispatches)
    .set({ state: "ended", endedAt: sql`statement_timestamp()`, needsHumanResolution: false })
    .where(
      and(
        inArray(
          runnerDispatches.id,
          openDispatches.map((row) => row.id),
        ),
        inArray(runnerDispatches.state, [...activeStates]),
      ),
    );
  return openDispatches.length;
}

/**
 * #409/#410: queue one cancel command for an active/uncertain review Dispatch
 * before a transaction-wide release ends it. Skips pending/ended Dispatch rows
 * and reuses an existing unacknowledged cancel so retries stay idempotent.
 */
export async function enqueueCancelForDispatch(
  tx: DbTransaction,
  input: {
    runnerId: string;
    dispatchId: string;
    dispatchAttemptId: string;
    issueId: string;
    reason: string;
  },
  options: { seqs?: SeqAllocator | undefined; dispatchLocked?: boolean | undefined } = {},
): Promise<void> {
  const seqs = options.seqs ?? (await allocateCommandSeqs(tx, [input.runnerId]));
  if (options.dispatchLocked !== true) {
    await lockDispatchRows(tx, [input.dispatchId]);
  }
  const [fresh] = await tx
    .select({
      id: runnerDispatches.id,
      state: runnerDispatches.state,
      dispatchAttemptId: runnerDispatches.dispatchAttemptId,
      issueId: runnerDispatches.issueId,
    })
    .from(runnerDispatches)
    .where(eq(runnerDispatches.id, input.dispatchId))
    .limit(1);
  if (fresh === undefined || fresh.state === "pending" || fresh.state === "ended") return;
  const [pendingCancel] = await tx
    .select({ id: runnerCommands.id })
    .from(runnerCommands)
    .where(
      and(
        eq(runnerCommands.dispatchAttemptId, fresh.dispatchAttemptId),
        eq(runnerCommands.kind, "cancel"),
        isNull(runnerCommands.ackedAt),
        gt(runnerCommands.expiresAt, sql`statement_timestamp()`),
      ),
    )
    .limit(1);
  if (pendingCancel !== undefined) return;
  const payload: CancelCommandPayload = {
    dispatchId: fresh.id,
    dispatchAttemptId: fresh.dispatchAttemptId,
    issueId: fresh.issueId,
    reason: input.reason,
  };
  await insertRunnerCommand(tx, {
    runnerId: input.runnerId,
    dispatch: { id: fresh.id, dispatchAttemptId: fresh.dispatchAttemptId },
    seq: seqs.next(input.runnerId),
    kind: "cancel",
    payload,
    dispatchLocked: true,
  });
}

/**
 * Seam used by work-sessions and inbox: resolve a command for the issue's live
 * dispatch inside the very transaction that records the domain decision.
 */
export async function enqueueCommandForIssue(tx: DbTransaction, input: IssueCommandInput) {
  const [dispatch] = await tx
    .select({
      id: runnerDispatches.id,
      runnerId: runnerDispatches.runnerId,
      dispatchAttemptId: runnerDispatches.dispatchAttemptId,
      issueId: runnerDispatches.issueId,
    })
    .from(runnerDispatches)
    .where(
      and(
        eq(runnerDispatches.issueId, input.issueId),
        inArray(runnerDispatches.state, [...liveDispatchStates]),
      ),
    )
    .orderBy(desc(runnerDispatches.createdAt))
    .limit(1);
  if (dispatch === undefined) return;

  // Lock in the global order (runner, then dispatch) and re-read the state:
  // the unlocked select above may already be stale, and a just-ended dispatch
  // must not receive a fresh cancel/input_resolved command. Pending dispatches
  // were never handed to the Runner, so they only carry their dispatch command.
  const seqs = await allocateCommandSeqs(tx, [dispatch.runnerId]);
  await lockDispatchRows(tx, [dispatch.id]);
  const [fresh] = await tx
    .select({ state: runnerDispatches.state })
    .from(runnerDispatches)
    .where(eq(runnerDispatches.id, dispatch.id))
    .limit(1);
  if (fresh === undefined || !(liveDispatchStates as readonly string[]).includes(fresh.state)) {
    return;
  }

  if (input.kind === "cancel") {
    // A repeated Stop request must not produce a second unacknowledged cancel.
    const [pendingCancel] = await tx
      .select({ id: runnerCommands.id })
      .from(runnerCommands)
      .where(
        and(
          eq(runnerCommands.dispatchAttemptId, dispatch.dispatchAttemptId),
          eq(runnerCommands.kind, "cancel"),
          isNull(runnerCommands.ackedAt),
          gt(runnerCommands.expiresAt, sql`statement_timestamp()`),
        ),
      )
      .limit(1);
    if (pendingCancel !== undefined) return;
    const payload: CancelCommandPayload = {
      dispatchId: dispatch.id,
      dispatchAttemptId: dispatch.dispatchAttemptId,
      issueId: dispatch.issueId,
      reason: input.reason,
    };
    await insertRunnerCommand(tx, {
      runnerId: dispatch.runnerId,
      dispatch: { id: dispatch.id, dispatchAttemptId: dispatch.dispatchAttemptId },
      seq: seqs.next(dispatch.runnerId),
      kind: "cancel",
      payload,
      dispatchLocked: true,
    });
    return;
  }

  const payload: InputResolvedCommandPayload = {
    dispatchId: dispatch.id,
    dispatchAttemptId: dispatch.dispatchAttemptId,
    issueId: dispatch.issueId,
    questionId: input.questionId,
    resolution: input.resolution,
    answer: input.answer ?? "",
  };
  await insertRunnerCommand(tx, {
    runnerId: dispatch.runnerId,
    dispatch: { id: dispatch.id, dispatchAttemptId: dispatch.dispatchAttemptId },
    seq: seqs.next(dispatch.runnerId),
    kind: "input_resolved",
    payload,
    dispatchLocked: true,
  });
}
