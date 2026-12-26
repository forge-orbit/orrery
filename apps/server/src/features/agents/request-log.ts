import { randomUUID } from "node:crypto";
import type {
  AgentKeyQuota,
  AgentKeyRequest,
  AgentKeyRequestFilter,
  LaneQuota,
} from "@orrery/contract";
import { and, desc, eq, gte, isNotNull, or, sql, type SQL } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { z } from "zod";
import { agentApiKeyRateWindows, agentApiKeyRequests } from "../../db/schema.ts";
import type {
  ApiKeyLane,
  ApiKeyRequestContext,
  ApiKeyRequestOutcome,
} from "../../platform/api-key.ts";
import type { Logger } from "../../platform/log.ts";
import type { ApiKeyRateLimits } from "../../platform/api-key.ts";

/** Per-key retention: newest 500 rows and no older than 7 days. */
export const API_KEY_REQUEST_RETENTION_ROWS = 500;
export const API_KEY_REQUEST_RETENTION_DAYS = 7;

export interface ListApiKeyRequestsInput {
  filter: AgentKeyRequestFilter;
  limit: number;
  before?: string | undefined;
}

export interface ApiKeyRequestPage {
  requests: AgentKeyRequest[];
  nextCursor: string | null;
}

export class InvalidRequestCursorError extends Error {
  constructor() {
    super("The pagination cursor is invalid.");
    this.name = "InvalidRequestCursorError";
  }
}

export interface ApiKeyRequestLog {
  record(context: ApiKeyRequestContext, outcome: ApiKeyRequestOutcome): Promise<void>;
  sweep(): Promise<void>;
  listForKey(keyId: string, input: ListApiKeyRequestsInput): Promise<ApiKeyRequestPage>;
  quotaForKey(keyId: string): Promise<AgentKeyQuota>;
}

const Cursor = z.object({ createdAt: z.iso.datetime(), id: z.string().min(1) });
type Cursor = z.infer<typeof Cursor>;

function encodeCursor(row: { createdAt: string; id: string }): string {
  return Buffer.from(JSON.stringify({ createdAt: row.createdAt, id: row.id }), "utf8").toString(
    "base64url",
  );
}

function decodeCursor(value: string): Cursor {
  try {
    return Cursor.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown);
  } catch {
    throw new InvalidRequestCursorError();
  }
}

async function dbNowMs(db: PostgresJsDatabase): Promise<number> {
  const rows = await db.execute(
    sql`select (extract(epoch from statement_timestamp()) * 1000) as now_ms`,
  );
  const first = rows[0] as { now_ms?: string | number } | undefined;
  return Number(first?.now_ms ?? Date.now());
}

export function createApiKeyRequestLog({
  db,
  limits,
  log,
}: {
  db: PostgresJsDatabase;
  limits: ApiKeyRateLimits;
  log?: Logger | undefined;
}): ApiKeyRequestLog {
  return {
    async record(context, outcome) {
      try {
        await db.insert(agentApiKeyRequests).values({
          id: randomUUID(),
          keyId: context.keyId,
          agentId: context.agentId,
          workspaceId: context.workspaceId,
          transport: context.request.transport,
          operation: context.request.operation,
          kind: context.request.kind,
          statusCode: outcome.statusCode,
          errorCode: outcome.errorCode,
          durationMs: Math.max(0, Math.round(outcome.durationMs)),
          createdAt: sql`statement_timestamp()`,
        });
      } catch (error) {
        // Request logging must never break the caller's actual API response.
        log?.warn("api key request log insert failed", { error: String(error) });
      }
    },

    async sweep() {
      // One idempotent statement: drop rows older than 7 days and any row past
      // the newest 500 for its key. Safe to run concurrently across replicas.
      await db.execute(sql`
        delete from agent_api_key_requests
        where created_at < statement_timestamp() - make_interval(days => ${API_KEY_REQUEST_RETENTION_DAYS})
           or id in (
             select id from (
               select id,
                      row_number() over (
                        partition by key_id
                        order by created_at desc, id desc
                      ) as rn
               from agent_api_key_requests
             ) ranked
             where ranked.rn > ${API_KEY_REQUEST_RETENTION_ROWS}
           )
      `);
    },

    async listForKey(keyId, input) {
      const cursor =
        input.before === undefined || input.before === "" ? null : decodeCursor(input.before);
      const conditions: (SQL | undefined)[] = [eq(agentApiKeyRequests.keyId, keyId)];
      if (input.filter === "errors") {
        conditions.push(
          or(gte(agentApiKeyRequests.statusCode, 400), isNotNull(agentApiKeyRequests.errorCode)),
        );
      } else if (input.filter === "writes") {
        conditions.push(eq(agentApiKeyRequests.kind, "write"));
      }
      if (cursor !== null) {
        const at = sql`${cursor.createdAt}::timestamptz`;
        conditions.push(
          sql`(${agentApiKeyRequests.createdAt} < ${at} or (${agentApiKeyRequests.createdAt} = ${at} and ${agentApiKeyRequests.id} < ${cursor.id}))`,
        );
      }
      const rows = await db
        .select({
          id: agentApiKeyRequests.id,
          keyId: agentApiKeyRequests.keyId,
          agentId: agentApiKeyRequests.agentId,
          workspaceId: agentApiKeyRequests.workspaceId,
          transport: agentApiKeyRequests.transport,
          operation: agentApiKeyRequests.operation,
          kind: agentApiKeyRequests.kind,
          statusCode: agentApiKeyRequests.statusCode,
          errorCode: agentApiKeyRequests.errorCode,
          durationMs: agentApiKeyRequests.durationMs,
          createdAt: agentApiKeyRequests.createdAt,
          // Postgres timestamptz keeps microseconds, while JS Date only keeps
          // milliseconds. Carry the exact microsecond value in the cursor so a
          // page boundary inside one millisecond never skips rows.
          createdAtCursor: sql<string>`to_char(${agentApiKeyRequests.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        })
        .from(agentApiKeyRequests)
        .where(and(...conditions))
        .orderBy(desc(agentApiKeyRequests.createdAt), desc(agentApiKeyRequests.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      const last = page.at(-1);
      return {
        requests: page.map((row) => ({
          id: row.id,
          keyId: row.keyId,
          agentId: row.agentId,
          workspaceId: row.workspaceId,
          transport: row.transport,
          operation: row.operation,
          kind: row.kind,
          statusCode: row.statusCode,
          errorCode: row.errorCode,
          durationMs: row.durationMs,
          createdAt: row.createdAt.toISOString(),
        })),
        nextCursor:
          rows.length > input.limit && last !== undefined
            ? encodeCursor({ createdAt: last.createdAtCursor, id: last.id })
            : null,
      };
    },

    async quotaForKey(keyId) {
      const rows = await db
        .select({
          lane: agentApiKeyRateWindows.lane,
          windowStartedAt: agentApiKeyRateWindows.windowStartedAt,
          requestCount: agentApiKeyRateWindows.requestCount,
          throttledLastHour: sql<boolean>`${agentApiKeyRateWindows.lastThrottledAt} is not null and ${agentApiKeyRateWindows.lastThrottledAt} >= statement_timestamp() - interval '1 hour'`,
          nowMs: sql<string | number>`(extract(epoch from statement_timestamp()) * 1000)`,
        })
        .from(agentApiKeyRateWindows)
        .where(eq(agentApiKeyRateWindows.keyId, keyId));
      const nowMs = rows[0] === undefined ? await dbNowMs(db) : Number(rows[0].nowMs);
      const byLane = new Map(rows.map((row) => [row.lane, row]));
      const laneQuota = (lane: ApiKeyLane, limit: number): LaneQuota => {
        const row = byLane.get(lane);
        if (row === undefined) {
          return {
            limit,
            remaining: limit,
            resetAt: Math.ceil((nowMs + 60_000) / 1000),
            throttledLastHour: false,
          };
        }
        const windowEndMs = row.windowStartedAt.getTime() + 60_000;
        const active = windowEndMs > nowMs;
        return {
          limit,
          remaining: active ? Math.max(0, limit - row.requestCount) : limit,
          resetAt: Math.ceil((active ? windowEndMs : nowMs + 60_000) / 1000),
          throttledLastHour: row.throttledLastHour,
        };
      };
      return {
        general: laneQuota("general", limits.generalPerMinute),
        sessionSafety: laneQuota("session_safety", limits.safetyPerMinute),
      };
    },
  };
}
