import type { Feature } from "../../platform/feature.ts";
import type { ApiKeyInterceptor } from "../../platform/api-key.ts";
import type { Logger } from "../../platform/log.ts";
import type { SessionReader } from "../accounts/index.ts";
import { type AgentAuthenticator, readBearerToken } from "./auth.ts";
import { classifyApiKeyRequest } from "./classification.ts";
import {
  createApiKeyInterceptor,
  createApiKeyRateLimiter,
  DEFAULT_API_KEY_RATE_LIMITS,
  type ApiKeyRateLimits,
} from "./rate-limit.ts";
import { createApiKeyRequestLog } from "./request-log.ts";
import { createAgentsRest, routes } from "./rest.ts";
import { type AgentsDeps, type AgentsService, createAgentsService } from "./service.ts";

export { routes as agentsRoutes };
export {
  AgentsError,
  agentProjectAccessInTransaction,
  newDispatchToken,
  revokeMemberWorkspaceKeys,
} from "./service.ts";
export { agentErrorStatus, isAgentError, readBearerToken } from "./auth.ts";
export {
  createApiKeyRateLimiter,
  DEFAULT_API_KEY_RATE_LIMITS,
  type ApiKeyRateLimiter,
  type ApiKeyRateLimits,
} from "./rate-limit.ts";
export {
  assertDispatchBodyAllowed,
  assertDispatchRestAllowed,
  assertDispatchToolAllowed,
} from "./dispatch.ts";
export type { DispatchTarget } from "./dispatch.ts";
export type { AgentAuthenticator } from "./auth.ts";
export type { AgentsService, AgentsErrorKind } from "./service.ts";

export function createAgentAuthenticator(service: AgentsService): AgentAuthenticator {
  return async (request) => {
    const token = readBearerToken(request.headers.get("authorization"));
    return token === null ? null : service.authenticate(token);
  };
}

export interface AgentsFeature extends Feature {
  authenticator: AgentAuthenticator;
  apiKeyInterceptor: ApiKeyInterceptor;
  service: AgentsService;
}

export function createAgentsFeature(
  deps: AgentsDeps & {
    sessionReader: SessionReader;
    apiKeyRateLimits?: ApiKeyRateLimits;
    log?: Logger | undefined;
  },
): AgentsFeature {
  const limits = deps.apiKeyRateLimits ?? DEFAULT_API_KEY_RATE_LIMITS;
  const requestLog = createApiKeyRequestLog({ db: deps.db, limits, log: deps.log });
  const service = createAgentsService({ ...deps, requestLog });
  const limiter = createApiKeyRateLimiter({
    db: deps.db,
    limits,
  });
  return {
    name: "agents",
    rest: createAgentsRest(service, deps.sessionReader),
    authenticator: createAgentAuthenticator(service),
    apiKeyInterceptor: createApiKeyInterceptor({
      authenticate: (token) => service.authenticate(token),
      classify: classifyApiKeyRequest,
      limiter,
      onRequestComplete: (context, outcome) => requestLog.record(context, outcome),
    }),
    startBackgroundTasks: () => {
      let sweeping = false;
      const timer = setInterval(() => {
        if (sweeping) return;
        sweeping = true;
        void requestLog
          .sweep()
          .catch((error: unknown) => {
            deps.log?.warn("api key request log sweep failed", { error: String(error) });
          })
          .finally(() => {
            sweeping = false;
          });
      }, 60 * 1000);
      timer.unref();
    },
    service,
  };
}
