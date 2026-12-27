import type { RunnerPresence } from "@orrery/contract";
import { sql } from "drizzle-orm";
import { humans, runnerHosts, runners } from "../../db/schema.ts";

/** A runner is offline once its last heartbeat is older than this in DB time. */
export const RUNNER_ONLINE_WINDOW_SECONDS = 120;

/**
 * Presence is computed by Postgres, never stored as a mutable boolean. A host
 * revocation, runner revocation, or human deactivation forces `offline`; a stale
 * heartbeat in DB time also forces `offline`; live local sessions make it `busy`.
 */
export const runnerPresenceSql = sql<RunnerPresence>`case
  when ${runners.revokedAt} is not null
    or ${runnerHosts.revokedAt} is not null
    or ${humans.deactivatedAt} is not null then 'offline'
  when ${runners.lastSeenAt} < statement_timestamp() - make_interval(secs => ${RUNNER_ONLINE_WINDOW_SECONDS}) then 'offline'
  when ${runners.activeSlotCount} > 0 then 'busy'
  else 'online' end`;
