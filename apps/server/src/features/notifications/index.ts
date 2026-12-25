import type { Feature } from "../../platform/feature.ts";
import { errorNameAndCode } from "../../platform/errors.ts";
import type { Logger } from "../../platform/log.ts";
import type { SessionReader } from "../accounts/index.ts";
import type { AgentAuthenticator } from "../agents/index.ts";
import { createNotificationsRest, routes } from "./rest.ts";
import {
  type DailyDigestTickResult,
  type NotificationsDeps,
  type NotificationsService,
  type NotifyActivity,
  createNotificationsService,
} from "./service.ts";

export { routes as notificationsRoutes };
export { extractMentionHandles, newlyAddedMentions } from "./mentions.ts";
export { NotificationsError, readNotificationPreferences } from "./service.ts";
export type {
  ActivityNotificationInput,
  DailyDigestTickResult,
  NotificationsErrorKind,
  NotificationsService,
  NotifyActivity,
} from "./service.ts";

export type NotificationsFeatureDeps = NotificationsDeps & {
  sessionReader: SessionReader;
  authenticate: AgentAuthenticator;
  log: Logger;
};

export interface NotificationsFeature extends Feature {
  service: NotificationsService;
  notifyActivity: NotifyActivity;
  runDailyDigest(now?: Date): Promise<DailyDigestTickResult>;
}

export function createNotificationsFeature(deps: NotificationsFeatureDeps): NotificationsFeature {
  const service = createNotificationsService(deps);
  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  let digestTimer: ReturnType<typeof setInterval> | undefined;
  let pruneInFlight: Promise<void> | undefined;
  let digestTickInFlight: Promise<void> | undefined;
  const pruneSweep = () => {
    if (pruneInFlight !== undefined) return;
    pruneInFlight = (async () => {
      try {
        await service.prune();
      } catch (error) {
        deps.log.warn("notification retention sweep failed", { error: String(error) });
      } finally {
        pruneInFlight = undefined;
      }
    })();
  };
  const digestTick = () => {
    if (digestTickInFlight !== undefined) return;
    digestTickInFlight = (async () => {
      try {
        await service.runDailyDigest();
      } catch (error) {
        deps.log.warn("daily summary digest tick failed", { ...errorNameAndCode(error) });
      } finally {
        digestTickInFlight = undefined;
      }
    })();
  };
  return {
    name: "notifications",
    rest: createNotificationsRest(service, deps.sessionReader, deps.authenticate),
    service,
    notifyActivity: service.createForActivity,
    runDailyDigest: (now) => service.runDailyDigest(now),
    startBackgroundTasks: () => {
      if (pruneTimer !== undefined || digestTimer !== undefined) return;
      pruneTimer = setInterval(pruneSweep, 60 * 60 * 1000);
      pruneTimer.unref();
      digestTimer = setInterval(digestTick, 60 * 1000);
      digestTimer.unref();
    },
    stop: async () => {
      if (pruneTimer !== undefined) {
        clearInterval(pruneTimer);
        pruneTimer = undefined;
      }
      if (digestTimer !== undefined) {
        clearInterval(digestTimer);
        digestTimer = undefined;
      }
      if (pruneInFlight !== undefined) await pruneInFlight;
      if (digestTickInFlight !== undefined) await digestTickInFlight;
    },
  };
}
