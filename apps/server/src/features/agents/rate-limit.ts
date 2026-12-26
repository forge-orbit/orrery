import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { agentApiKeyRateWindows } from "../../db/schema.ts";
import type {
  ApiKeyClassification,
  ApiKeyInterceptor,
  ApiKeyLane,
  ApiKeyPrincipal,
  ApiKeyRateDecision,
  ApiKeyRateLimits,
  ApiKeyRequestPayload,
} from "../../platform/api-key.ts";
import { AgentsError } from "./service.ts";

export { DEFAULT_API_KEY_RATE_LIMITS, type ApiKeyRateLimits } from "../../platform/api-key.ts";

const WINDOW_SECONDS = 60;

export interface ApiKeyRateLimiter {
  consume(keyId: string, lane: ApiKeyLane, cost: number): Promise<ApiKeyRateDecision>;
}

/**
 * Postgres-only 60-second fixed window per `(key_id, lane)`. The single upsert
 * evaluates the window in database time with `statement_timestamp()`, so
 * concurrent replicas and restarts share one authoritative counter. A batch of
 * `cost` requests moves the counter by that many and clamps at `limit + 1`
 * once over the cap so rejected traffic cannot grow the counter unboundedly.
 */
export function createApiKeyRateLimiter({
  db,
  limits,
}: {
  db: PostgresJsDatabase;
  limits: ApiKeyRateLimits;
}): ApiKeyRateLimiter {
  return {
    async consume(keyId, lane, cost) {
      const limit = lane === "session_safety" ? limits.safetyPerMinute : limits.generalPerMinute;
      const cap = limit + 1;
      const expired = sql`${agentApiKeyRateWindows.windowStartedAt} + interval '60 seconds' <= statement_timestamp()`;
      const [row] = await db
        .insert(agentApiKeyRateWindows)
        .values({
          keyId,
          lane,
          windowStartedAt: sql`statement_timestamp()`,
          requestCount: sql`least(${cost}::integer, ${cap}::integer)`,
          lastThrottledAt: sql`case when ${cost}::integer > ${limit}::integer then statement_timestamp() else null end`,
        })
        .onConflictDoUpdate({
          target: [agentApiKeyRateWindows.keyId, agentApiKeyRateWindows.lane],
          set: {
            windowStartedAt: sql`case when ${expired} then statement_timestamp() else ${agentApiKeyRateWindows.windowStartedAt} end`,
            requestCount: sql`case
              when ${expired} then least(${cost}::integer, ${cap}::integer)
              else least(${agentApiKeyRateWindows.requestCount} + ${cost}::integer, ${cap}::integer)
            end`,
            lastThrottledAt: sql`case
              when (case when ${expired} then ${cost}::integer else ${agentApiKeyRateWindows.requestCount} + ${cost}::integer end) > ${limit}::integer
                then statement_timestamp()
              else ${agentApiKeyRateWindows.lastThrottledAt}
            end`,
          },
        })
        .returning({
          windowStartedAt: agentApiKeyRateWindows.windowStartedAt,
          requestCount: agentApiKeyRateWindows.requestCount,
          nowMs: sql<string | number>`(extract(epoch from statement_timestamp()) * 1000)`,
        });
      if (row === undefined) throw new Error("rate-limit window upsert returned no row");

      const allowed = row.requestCount <= limit;
      const windowEndMs = row.windowStartedAt.getTime() + WINDOW_SECONDS * 1000;
      const resetAt = Math.ceil(windowEndMs / 1000);
      const remaining = Math.max(0, limit - row.requestCount);
      const retryAfterSeconds = allowed
        ? null
        : Math.max(1, Math.ceil((windowEndMs - Number(row.nowMs)) / 1000));
      return { lane, limit, remaining, resetAt, allowed, retryAfterSeconds };
    },
  };
}

export function createApiKeyInterceptor({
  authenticate,
  classify,
  limiter,
  onRequestComplete,
}: {
  authenticate: (token: string) => Promise<ApiKeyPrincipal>;
  classify: (request: ApiKeyRequestPayload) => ApiKeyClassification;
  limiter: ApiKeyRateLimiter;
  onRequestComplete?: ApiKeyInterceptor["onRequestComplete"];
}): ApiKeyInterceptor {
  return {
    async resolve(token) {
      try {
        return await authenticate(token);
      } catch (error) {
        if (error instanceof AgentsError) return null;
        throw error;
      }
    },
    classify: (request) => classify(request),
    consume: (keyId, lane, cost) => limiter.consume(keyId, lane, cost),
    ...(onRequestComplete === undefined ? {} : { onRequestComplete }),
  };
}
