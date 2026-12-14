import { randomUUID } from "node:crypto";
import {
  RunEndReason,
  RunStatus,
  type AgentIdentity,
  type Run,
  type RunChild,
  type RunDetail,
  type RunModelChange,
  type RunReportInput,
  type RunReportResponse,
} from "@orrery/contract";
import { and, asc, desc, eq, gt, inArray, isNull, lte, notExists, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import {
  agents,
  runChildren,
  runModelChanges,
  runs,
  workspaceMemberships,
  workspaces,
  workSessions,
} from "../../db/schema.ts";
import type { DbTransaction } from "../../platform/db.ts";
import type { SessionAccount } from "../accounts/index.ts";
import {
  RUN_STALE_AFTER_SECONDS,
  nextChildRunStatus,
  nextRunStatus,
  observesRunLiveness,
} from "./state-machine.ts";

export type RunsErrorKind = "not_signed_in" | "run_not_found" | "workspace_not_found";

const messages: Record<RunsErrorKind, string> = {
  not_signed_in: "Not signed in.",
  run_not_found: "No such run belongs to this agent in this workspace.",
  workspace_not_found: "This workspace does not exist or you cannot access it.",
};

export class RunsError extends Error {
  readonly kind: RunsErrorKind;

  constructor(kind: RunsErrorKind) {
    super(messages[kind]);
    this.name = "RunsError";
    this.kind = kind;
  }
}

function requireAccount(account: SessionAccount | null): SessionAccount {
  if (account === null) throw new RunsError("not_signed_in");
  return account;
}

export interface RunsDeps {
  db: PostgresJsDatabase;
}

export interface RunsService {
  report(identity: AgentIdentity | null, input: RunReportInput): Promise<RunReportResponse>;

  listWorkspaceRuns(account: SessionAccount | null, workspaceId: string): Promise<RunDetail[]>;

  /** Ends active runs whose heartbeat is stale and that hold no live work session. */
  expireStaleRuns(): Promise<number>;
}

export type RunRow = typeof runs.$inferSelect;
type ChildRow = typeof runChildren.$inferSelect;
type ModelChangeRow = typeof runModelChanges.$inferSelect;

const iso = (value: Date | null) => value?.toISOString() ?? null;

export function toRun(row: RunRow): Run {
  return {
    id: row.id,
    agentId: row.agentId,
    workspaceId: row.workspaceId,
    harness: row.harness,
    harnessVersion: row.harnessVersion,
    nativeSessionId: row.nativeSessionId,
    model: row.model,
    status: RunStatus.parse(row.status),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    endedAt: iso(row.endedAt),
    endedReason: row.endedReason,
    lastHeartbeatAt: iso(row.lastHeartbeatAt),
  };
}

function toChild(row: ChildRow): RunChild {
  return {
    id: row.id,
    runId: row.runId,
    agentId: row.agentId,
    agentType: row.agentType,
    childRunId: row.childRunId,
    model: row.model,
    status: RunStatus.parse(row.status),
    startedAt: row.startedAt.toISOString(),
    endedAt: iso(row.endedAt),
  };
}

function toModelChange(row: ModelChangeRow): RunModelChange {
  return {
    id: row.id,
    runId: row.runId,
    fromModel: row.fromModel,
    toModel: row.toModel,
    reportedAt: iso(row.reportedAt) ?? row.createdAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

function toDetail(
  run: RunRow,
  agentName: string,
  agentDeleted: boolean,
  history: readonly RunModelChange[],
  children: readonly RunChild[],
): RunDetail {
  return {
    ...toRun(run),
    agentName,
    ...(agentDeleted ? { agentDeleted: true } : {}),
    modelHistory: [...history],
    children: [...children],
  };
}

async function humanCanReadWorkspace(
  db: PostgresJsDatabase,
  workspaceId: string,
  humanId: string,
): Promise<boolean> {
  const [row] = await db
    .select({
      personalOwnerHumanId: workspaces.personalOwnerHumanId,
      membershipId: workspaceMemberships.id,
    })
    .from(workspaces)
    .leftJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, workspaces.id),
        eq(workspaceMemberships.humanId, humanId),
        isNull(workspaceMemberships.suspendedAt),
      ),
    )
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return row !== undefined && (row.personalOwnerHumanId === humanId || row.membershipId !== null);
}

async function applyChildUpdate(
  tx: DbTransaction,
  existing: ChildRow,
  model: string | null,
  target: RunStatus,
  at: Date,
): Promise<void> {
  const patch: Partial<typeof runChildren.$inferInsert> = {};
  if (model !== null) patch.model = model;
  if (target === RunStatus.enum.ended && existing.status !== RunStatus.enum.ended) {
    patch.status = RunStatus.enum.ended;
    // A client-reported end time must never precede the child's start.
    patch.endedAt = laterDate(existing.startedAt, at);
  } else if (target === RunStatus.enum.active && existing.status === RunStatus.enum.ended) {
    // An explicit child_started restarts the same child identity: it is a new
    // start, so the start time moves with it instead of staying stale.
    patch.status = RunStatus.enum.active;
    patch.startedAt = at;
    patch.endedAt = null;
  }
  if (Object.keys(patch).length === 0) return;
  await tx.update(runChildren).set(patch).where(eq(runChildren.id, existing.id));
}

async function recordChild(
  tx: DbTransaction,
  identity: AgentIdentity,
  runId: string,
  parentStatus: RunStatus,
  input: RunReportInput,
  observedAt: string,
): Promise<void> {
  const child = input.child ?? {};
  const agentId = child.agentId ?? input.agentId ?? null;
  const agentType = child.agentType ?? input.agentType ?? null;
  const childRunId = child.runId ?? null;
  const model = child.model ?? null;
  // An ended parent can never hold an active child: whichever event carried
  // the child payload, the child is settled as ended under it.
  const parentEnded = parentStatus === RunStatus.enum.ended;
  // Insert-path default only. Updates to an existing row must derive their
  // target from that row's current status (see below), or a parent heartbeat
  // would resurrect an already-ended child.
  const childStatus = parentEnded ? RunStatus.enum.ended : nextChildRunStatus(input.event);
  const ended = childStatus === RunStatus.enum.ended;
  const at = new Date(observedAt);

  if (childRunId !== null) {
    if (childRunId === runId) throw new RunsError("run_not_found");
    const [referred] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.id, childRunId),
          eq(runs.agentId, identity.agentId),
          eq(runs.workspaceId, identity.workspaceId),
        ),
      )
      .limit(1);
    if (referred === undefined) throw new RunsError("run_not_found");
  }

  const anonymous = agentId === null && childRunId === null;

  const byAgentId =
    agentId === null ? isNull(runChildren.agentId) : eq(runChildren.agentId, agentId);
  const byAgentType =
    agentType === null ? isNull(runChildren.agentType) : eq(runChildren.agentType, agentType);
  const byChildRunId =
    childRunId === null ? isNull(runChildren.childRunId) : eq(runChildren.childRunId, childRunId);
  const match = and(eq(runChildren.runId, runId), byAgentId, byAgentType, byChildRunId);

  if (!anonymous) {
    const [existing] = await tx.select().from(runChildren).where(match).limit(1).for("update");
    if (existing !== undefined) {
      const target = parentEnded
        ? RunStatus.enum.ended
        : nextChildRunStatus(input.event, RunStatus.parse(existing.status));
      await applyChildUpdate(tx, existing, model, target, at);
      return;
    }
  } else if (input.event === "child_ended" && agentType !== null) {
    // Anonymous children have no stable identity to match on start, so every
    // child_started inserts its own row. An end report can still settle the
    // oldest still-active row of the same agent type (FIFO) instead of
    // leaving it active forever beside a separate ended observation.
    const [oldestActive] = await tx
      .select()
      .from(runChildren)
      .where(
        and(
          eq(runChildren.runId, runId),
          eq(runChildren.agentType, agentType),
          isNull(runChildren.agentId),
          isNull(runChildren.childRunId),
          eq(runChildren.status, RunStatus.enum.active),
        ),
      )
      .orderBy(asc(runChildren.startedAt))
      .limit(1)
      .for("update");
    if (oldestActive !== undefined) {
      await applyChildUpdate(tx, oldestActive, model, RunStatus.enum.ended, at);
      return;
    }
  }

  const [created] = await tx
    .insert(runChildren)
    .values({
      id: randomUUID(),
      runId,
      agentId,
      agentType,
      childRunId,
      model,
      status: ended ? RunStatus.enum.ended : RunStatus.enum.active,
      startedAt: at,
      endedAt: ended ? at : null,
    })
    .onConflictDoNothing()
    .returning();
  if (created === undefined && !anonymous) {
    const [raced] = await tx.select().from(runChildren).where(match).limit(1).for("update");
    if (raced !== undefined) {
      const target = parentEnded
        ? RunStatus.enum.ended
        : nextChildRunStatus(input.event, RunStatus.parse(raced.status));
      await applyChildUpdate(tx, raced, model, target, at);
    }
  }
}

function laterDate(current: Date | null, candidate: Date): Date {
  return current !== null && current.getTime() > candidate.getTime() ? current : candidate;
}

async function expireStaleRunsInTransaction(
  tx: DbTransaction,
  workspaceId?: string,
): Promise<number> {
  const lastSeenAt = sql`greatest(${runs.createdAt}, ${runs.lastHeartbeatAt})`;
  const expired = await tx
    .update(runs)
    .set({
      status: RunStatus.enum.ended,
      endedAt: lastSeenAt,
      endedReason: RunEndReason.enum.stale,
      updatedAt: sql`statement_timestamp()`,
    })
    .where(
      and(
        eq(runs.status, RunStatus.enum.active),
        lte(
          lastSeenAt,
          sql`statement_timestamp() - make_interval(secs => ${RUN_STALE_AFTER_SECONDS})`,
        ),
        workspaceId === undefined ? undefined : eq(runs.workspaceId, workspaceId),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(workSessions)
            .where(
              and(
                eq(workSessions.runId, runs.id),
                eq(workSessions.status, "active"),
                gt(workSessions.leaseExpiresAt, sql`statement_timestamp()`),
              ),
            ),
        ),
      ),
    )
    .returning({ id: runs.id });
  if (expired.length === 0) return 0;

  const ids = expired.map((row) => row.id);
  await tx
    .update(runChildren)
    .set({
      status: RunStatus.enum.ended,
      endedAt: sql`greatest(${runs.endedAt}, ${runChildren.startedAt})`,
    })
    .from(runs)
    .where(
      and(
        inArray(runChildren.runId, ids),
        eq(runChildren.runId, runs.id),
        eq(runChildren.status, RunStatus.enum.active),
      ),
    );
  return expired.length;
}

export function createRunsService({ db }: RunsDeps): RunsService {
  return {
    async report(identity, input) {
      if (identity === null) throw new RunsError("not_signed_in");

      const observedAt = input.at ?? input.checkIn?.at ?? new Date().toISOString();
      const at = new Date(observedAt);
      const reportedModel = input.model ?? input.reported?.model ?? null;
      const harnessVersion = input.harnessVersion ?? input.reported?.harnessVersion ?? null;
      const runKey = input.runKey ?? undefined;

      return db.transaction(async (tx) => {
        let row: RunRow | undefined;
        let inserted = false;
        if (input.runId !== null && input.runId !== undefined) {
          [row] = await tx
            .select()
            .from(runs)
            .where(
              and(
                eq(runs.id, input.runId),
                eq(runs.agentId, identity.agentId),
                eq(runs.workspaceId, identity.workspaceId),
              ),
            )
            .limit(1)
            .for("update");
          if (row === undefined) throw new RunsError("run_not_found");
        } else if (runKey !== undefined) {
          const [created] = await tx
            .insert(runs)
            .values({
              id: randomUUID(),
              agentId: identity.agentId,
              workspaceId: identity.workspaceId,
              harness: runKey.harness,
              harnessVersion,
              nativeSessionId: runKey.nativeSessionId,
              model: reportedModel,
              createdAt: at,
              updatedAt: at,
            })
            .onConflictDoNothing()
            .returning();
          if (created !== undefined) {
            row = created;
            inserted = true;
          } else {
            [row] = await tx
              .select()
              .from(runs)
              .where(
                and(
                  eq(runs.agentId, identity.agentId),
                  eq(runs.workspaceId, identity.workspaceId),
                  eq(runs.harness, runKey.harness),
                  eq(runs.nativeSessionId, runKey.nativeSessionId),
                ),
              )
              .limit(1)
              .for("update");
          }
          if (row === undefined) throw new RunsError("run_not_found");
        } else {
          return {
            runId: null,
            accepted: true,
            observedAt,
            model: reportedModel,
            harness: null,
          };
        }

        const [locked] = await tx
          .select()
          .from(runs)
          .where(eq(runs.id, row.id))
          .limit(1)
          .for("update");
        if (locked === undefined) throw new RunsError("run_not_found");
        row = locked;

        const previousModel = locked.model;
        const modelChanged = reportedModel !== null && reportedModel !== previousModel;
        const previousStatus = RunStatus.parse(row.status);
        const updates: Partial<typeof runs.$inferInsert> = { updatedAt: at };
        if (harnessVersion !== null && harnessVersion !== undefined) {
          updates.harnessVersion = harnessVersion;
        }
        if (modelChanged) updates.model = reportedModel;
        const nextStatus = nextRunStatus(previousStatus, input.event, row.endedReason);
        if (observesRunLiveness(input.event, input.checkIn !== undefined)) {
          updates.lastHeartbeatAt = laterDate(row.lastHeartbeatAt, at);
        }
        if (nextStatus === RunStatus.enum.ended && input.event === "run_ended") {
          updates.status = RunStatus.enum.ended;
          updates.endedAt = laterDate(row.endedAt, at);
          updates.endedReason = RunEndReason.enum.reported;
        } else if (
          nextStatus === RunStatus.enum.active &&
          previousStatus === RunStatus.enum.ended
        ) {
          updates.status = RunStatus.enum.active;
          updates.endedAt = null;
          updates.endedReason = null;
        }
        const [updated] = await tx
          .update(runs)
          .set(updates)
          .where(
            and(
              eq(runs.id, row.id),
              eq(runs.agentId, identity.agentId),
              eq(runs.workspaceId, identity.workspaceId),
            ),
          )
          .returning();
        row = updated ?? row;

        if (input.event === "run_ended") {
          // An explicitly ended run settles its children too, exactly like the
          // stale-expiry sweep does; otherwise active children leak forever
          // under a terminal parent that no expiry will ever visit again.
          await tx
            .update(runChildren)
            .set({
              status: RunStatus.enum.ended,
              endedAt: sql`greatest(${runs.endedAt}, ${runChildren.startedAt})`,
            })
            .from(runs)
            .where(
              and(
                eq(runChildren.runId, row.id),
                eq(runChildren.runId, runs.id),
                eq(runChildren.status, RunStatus.enum.active),
              ),
            );
        }

        if (modelChanged && !inserted) {
          await tx.insert(runModelChanges).values({
            id: randomUUID(),
            runId: row.id,
            fromModel: previousModel,
            toModel: reportedModel,
            reportedAt: at,
          });
        }

        if (
          input.child !== undefined ||
          input.event === "child_started" ||
          input.event === "child_ended"
        ) {
          await recordChild(tx, identity, row.id, RunStatus.parse(row.status), input, observedAt);
        }

        return {
          runId: row.id,
          accepted: true,
          observedAt,
          model: row.model,
          harness: row.harness,
        };
      });
    },

    async listWorkspaceRuns(account, workspaceId) {
      const actor = requireAccount(account);
      if (!(await humanCanReadWorkspace(db, workspaceId, actor.humanId))) {
        throw new RunsError("workspace_not_found");
      }
      await db.transaction((tx) => expireStaleRunsInTransaction(tx, workspaceId));
      const found = await db
        .select({ run: runs, agentName: agents.name, agentDeletedAt: agents.deletedAt })
        .from(runs)
        .innerJoin(agents, eq(agents.id, runs.agentId))
        .where(eq(runs.workspaceId, workspaceId))
        .orderBy(desc(runs.createdAt));
      if (found.length === 0) return [];
      const ids = found.map((entry) => entry.run.id);
      const [changes, children] = await Promise.all([
        db
          .select()
          .from(runModelChanges)
          .where(inArray(runModelChanges.runId, ids))
          .orderBy(runModelChanges.createdAt),
        db
          .select()
          .from(runChildren)
          .where(inArray(runChildren.runId, ids))
          .orderBy(runChildren.startedAt),
      ]);
      const history = new Map<string, RunModelChange[]>();
      for (const change of changes) {
        const list = history.get(change.runId) ?? [];
        list.push(toModelChange(change));
        history.set(change.runId, list);
      }
      const kids = new Map<string, RunChild[]>();
      for (const child of children) {
        const list = kids.get(child.runId) ?? [];
        list.push(toChild(child));
        kids.set(child.runId, list);
      }
      return found.map((entry) =>
        toDetail(
          entry.run,
          entry.agentName,
          entry.agentDeletedAt !== null,
          history.get(entry.run.id) ?? [],
          kids.get(entry.run.id) ?? [],
        ),
      );
    },

    async expireStaleRuns() {
      return db.transaction((tx) => expireStaleRunsInTransaction(tx));
    },
  };
}
