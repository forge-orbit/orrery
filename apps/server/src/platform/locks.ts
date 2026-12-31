import { asc, getTableName } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { LockConfig, LockStrength, PgColumn, PgTable } from "drizzle-orm/pg-core";

export type { LockStrength };

/**
 * Canonical global row-lock order for Orrery transactions.
 *
 * Derived from ADR-0015, `spec/workspace_deletion.spock`, and the lock-order
 * comments in the service layer:
 *
 * - Ownership advisory serialization always comes first.
 * - Ownership guard rows precede workspace/membership mutations.
 * - Identity/account guards (`humans`, `agents`) precede workspace rows.
 * - Workspace containers/memberships precede webhooks and project rows.
 * - Project authorization guards and parent project rows precede transfer
 *   authorizations and issue descendants.
 * - Issues precede knowledge/labels/questions, then runner/dispatch/run rows,
 *   work sessions, attachments, and finally shared stored objects.
 *
 * `project_access_grants` sits before `projects` because assignee validation
 * takes its KEY SHARE predicate lock before the caller locks the parent project
 * or issue. `runner_device_code_attempts`/`runner_device_codes` are an isolated
 * device-enrollment pair that always locks attempts before codes.
 *
 * Every lock helper call also orders rows by ascending `id` so multi-row locks
 * are acquired deterministically.
 */
export const LOCK_ORDER = [
  "workspace_ownership_advisory_lock",
  "workspace_ownership_guards",
  "runner_device_code_attempts",
  "runner_device_codes",
  "instance_setup",
  "instance_settings",
  "humans",
  "human_notification_preferences",
  "browser_sessions",
  "email_verification_tokens",
  "password_reset_tokens",
  "account_recovery_events",
  "invitations",
  "agents",
  "agent_api_keys",
  "agent_api_key_rate_windows",
  "agent_api_key_requests",
  "agent_api_key_projects",
  "agent_key_events",
  "workspaces",
  "workspace_memberships",
  "workspace_invitations",
  "workspace_invitation_grants",
  "workspace_events",
  "webhooks",
  "webhook_projects",
  "webhook_deliveries",
  "notifications",
  "project_access_grants",
  "projects",
  "project_access_events",
  "project_transfer_authorizations",
  "project_activity",
  "issues",
  "issue_comments",
  "issue_dependencies",
  "issue_labels",
  "issue_links",
  "issue_requirements_revisions",
  "issue_review_visits",
  "issue_review_handoffs",
  "review_preflights",
  "review_preflight_confirmations",
  "fix_commit_preflights",
  "fix_commit_confirmations",
  "knowledge_entries",
  "project_labels",
  "questions",
  "runners",
  "runner_hosts",
  "runner_dispatches",
  "fix_dispatch_links",
  "fix_queue_operations",
  "runner_commands",
  "dispatch_tokens",
  "runs",
  "run_model_changes",
  "run_children",
  "work_sessions",
  "review_attempt_contexts",
  "review_reports",
  "review_check_reports",
  "review_attempt_terminations",
  "work_session_activities",
  "work_session_stream_chunks",
  "attachments",
  "attachment_references",
  "stored_objects",
] as const;

export type LockOrderEntry = (typeof LOCK_ORDER)[number];

const RANK_BY_NAME: ReadonlyMap<string, number> = new Map(
  LOCK_ORDER.map((name, index) => [name, index]),
);

/** The rank of a canonical lock-order entry (lower is acquired earlier). */
export function lockRank(name: string): number | undefined {
  return RANK_BY_NAME.get(name);
}

/** A Drizzle table that can be locked; tables with an `id` column sort by it. */
export type LockableTable = PgTable & { id?: PgColumn };

export interface LockRowsOptions {
  /** PostgreSQL row lock strength. Defaults to `"update"`. */
  strength?: LockStrength;
  /** Skip rows another transaction already locked (`SKIP LOCKED`). */
  skipLocked?: boolean;
  /**
   * Append `ORDER BY table.id ASC` (the default). Set false only when the
   * query intentionally selects one row by another deterministic order.
   */
  orderById?: boolean;
}

/** Thrown before SQL executes when a transaction inverts the global lock order. */
export class LockOrderError extends Error {
  readonly table: string;
  readonly rank: number;
  readonly previousTable: string;
  readonly previousRank: number;

  constructor(table: string, rank: number, previousTable: string, previousRank: number) {
    super(
      `Lock order violation: cannot lock ${table} (rank ${rank}) after ${previousTable} (rank ${previousRank}) in the same transaction`,
    );
    this.name = "LockOrderError";
    this.table = table;
    this.rank = rank;
    this.previousTable = previousTable;
    this.previousRank = previousRank;
  }
}

interface TransactionLocks {
  maxRank: number;
  maxTable: string;
  seen: Map<string, number>;
}

const transactionLocks = new WeakMap<object, TransactionLocks>();

/**
 * Record a lock acquisition against `tx`, failing fast on a first-time table
 * acquired below a rank already held by the transaction.
 *
 * Re-locking a table already acquired by the same transaction is allowed so
 * nested helpers (for example a service's claim helper called inside dispatch
 * acceptance) can keep their local guards without weakening first-acquisition
 * ordering between distinct tables.
 */
function recordLock(tx: object, tableName: string): void {
  const rank = RANK_BY_NAME.get(tableName);
  if (rank === undefined) {
    throw new Error(`Table "${tableName}" is not registered in the global lock order`);
  }
  let state = transactionLocks.get(tx);
  if (state === undefined) {
    state = { maxRank: -1, maxTable: "", seen: new Map() };
    transactionLocks.set(tx, state);
  }
  const seenRank = state.seen.get(tableName);
  if (rank < state.maxRank && seenRank === undefined) {
    throw new LockOrderError(tableName, rank, state.maxTable, state.maxRank);
  }
  state.seen.set(tableName, rank);
  if (rank > state.maxRank) {
    state.maxRank = rank;
    state.maxTable = tableName;
  }
}

/**
 * Lock rows selected by an existing Drizzle query in canonical global order.
 *
 * The helper always orders by `table.id ASC` and emits `FOR <strength> OF
 * <table>` so joined lookup tables are not accidentally locked. It records the
 * table rank in a per-transaction WeakMap and throws `LockOrderError` before
 * issuing SQL if the transaction would invert the global lock order.
 */
interface LockableQuery<TResult> extends PromiseLike<TResult> {
  orderBy(...columns: (PgColumn | SQL | SQL.Aliased)[]): LockableQuery<TResult>;
  for(strength: LockStrength, config?: LockConfig): LockableQuery<TResult>;
}

function isLockableQuery<TResult>(value: PromiseLike<TResult>): value is LockableQuery<TResult> {
  return (
    typeof Reflect.get(value, "orderBy") === "function" &&
    typeof Reflect.get(value, "for") === "function"
  );
}

export async function lockRows<TResult>(
  tx: object,
  query: PromiseLike<TResult>,
  table: LockableTable,
  options: LockRowsOptions = {},
): Promise<TResult> {
  if (!isLockableQuery(query)) {
    throw new TypeError("lockRows requires a Drizzle select query");
  }
  const tableName = getTableName(table);
  recordLock(tx, tableName);

  const strength = options.strength ?? "update";
  let ordered = query;
  if (options.orderById !== false) {
    if (table.id === undefined) {
      throw new Error(
        `Table "${tableName}" has no id column to sort locks by; pass orderById: false`,
      );
    }
    ordered = query.orderBy(asc(table.id));
  }
  const locked = options.skipLocked
    ? ordered.for(strength, { of: table, skipLocked: true })
    : ordered.for(strength, { of: table });
  return await locked;
}

/** Deduplicate and sort ids ascending before using them in a lock predicate. */
export function sortedLockIds(ids: Iterable<string>): string[] {
  return [...new Set(ids)].toSorted();
}
