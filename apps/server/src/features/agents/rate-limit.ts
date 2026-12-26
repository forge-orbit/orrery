import { sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { agentApiKeyRateWindows } from "../../db/schema.ts";
import type {
  ApiKeyInterceptor,
  ApiKeyLane,
  ApiKeyPrincipal,
  ApiKeyRateDecision,
  ApiKeyRateLimits,
} from "../../platform/api-key.ts";
import { AgentsError } from "./service.ts";

export { DEFAULT_API_KEY_RATE_LIMITS, type ApiKeyRateLimits } from "../../platform/api-key.ts";

const WINDOW_SECONDS = 60;

export interface ApiKeyRateLimiter {
  consume(keyId: string, lane: ApiKeyLane): Promise<ApiKeyRateDecision>;
}

/**
 * Postgres-only 60-second fixed window per `(key_id, lane)`. The single upsert
 * evaluates the window in database time with `statement_timestamp()`, so
 * concurrent replicas and restarts share one authoritative counter.
 */
export function createApiKeyRateLimiter({
  db,
  limits,
}: {
  db: PostgresJsDatabase;
  limits: ApiKeyRateLimits;
}): ApiKeyRateLimiter {
  return {
    async consume(keyId, lane) {
      const limit = lane === "session_safety" ? limits.safetyPerMinute : limits.generalPerMinute;
      const expired = sql`${agentApiKeyRateWindows.windowStartedAt} + interval '60 seconds' <= statement_timestamp()`;
      const [row] = await db
        .insert(agentApiKeyRateWindows)
        .values({
          keyId,
          lane,
          windowStartedAt: sql`statement_timestamp()`,
          requestCount: 1,
        })
        .onConflictDoUpdate({
          target: [agentApiKeyRateWindows.keyId, agentApiKeyRateWindows.lane],
          set: {
            windowStartedAt: sql`case when ${expired} then statement_timestamp() else ${agentApiKeyRateWindows.windowStartedAt} end`,
            requestCount: sql`case when ${expired} then 1 else ${agentApiKeyRateWindows.requestCount} + 1 end`,
            lastThrottledAt: sql`case
              when ${expired} then ${agentApiKeyRateWindows.lastThrottledAt}
              when ${agentApiKeyRateWindows.requestCount} + 1 > ${limit} then statement_timestamp()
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
  limiter,
  onRequestComplete,
}: {
  authenticate: (token: string) => Promise<ApiKeyPrincipal>;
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
    consume: (keyId, lane) => limiter.consume(keyId, lane),
    ...(onRequestComplete === undefined ? {} : { onRequestComplete }),
  };
}
