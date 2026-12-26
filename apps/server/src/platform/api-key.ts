import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "hono";

/** Fixed-window lanes for API-key requests; each has its own per-key cap. */
export type ApiKeyLane = "general" | "session_safety";

export type ApiKeyTransport = "mcp" | "rest";

export type ApiKeyRequestKind = "read" | "write";

export interface ApiKeyRateLimits {
  generalPerMinute: number;
  safetyPerMinute: number;
}

export const DEFAULT_API_KEY_RATE_LIMITS: ApiKeyRateLimits = {
  generalPerMinute: 120,
  safetyPerMinute: 30,
};

export interface ApiKeyRequestDescriptor {
  transport: ApiKeyTransport;
  /** Canonical MCP tool name / JSON-RPC method, or `METHOD /route/pattern` for REST. */
  operation: string;
  kind: ApiKeyRequestKind;
  lane: ApiKeyLane;
}

/**
 * Transport-level request shape decoded by the platform before domain
 * classification. Feature code decides which lanes and kinds these represent.
 */
export type ApiKeyRequestPayload =
  | {
      transport: "rest";
      method: string;
      /** Normalized matched route template (`/api/issues/{issueId}`), or null when unmatched. */
      routePattern: string | null;
    }
  | {
      transport: "mcp";
      method: string;
      /** Parsed JSON body, or undefined for bodyless/unparseable requests (e.g. GET /mcp). */
      body: unknown;
    };

export interface ApiKeyMessageDescriptor {
  operation: string;
  kind: ApiKeyRequestKind;
  lane: ApiKeyLane;
}

export interface ApiKeyClassification {
  /** Whole-request descriptor used for request activity logging. */
  descriptor: ApiKeyRequestDescriptor;
  /**
   * Per-message classifications for a non-empty MCP JSON-RPC batch, aligned
   * with the request body array. Absent for REST and single MCP messages.
   */
  messages?: readonly ApiKeyMessageDescriptor[];
}

export interface ApiKeyPrincipal {
  keyId: string;
  agentId: string;
  workspaceId: string;
}

export interface ApiKeyRequestContext extends ApiKeyPrincipal {
  request: ApiKeyRequestDescriptor;
}

export interface ApiKeyRateDecision {
  lane: ApiKeyLane;
  limit: number;
  /** Remaining requests in the current 60-second window (0 when throttled). */
  remaining: number;
  /** Unix epoch seconds when the current window resets. */
  resetAt: number;
  allowed: boolean;
  /** Delta seconds until reset when throttled (minimum 1), otherwise null. */
  retryAfterSeconds: number | null;
}

export interface ApiKeyRequestOutcome {
  statusCode: number;
  /** RFC 9457 Problem code, `mcp_tool_error`/domain code for MCP tool errors, or null. */
  errorCode: string | null;
  durationMs: number;
  throttled: boolean;
}

/**
 * The API-key interception seam. The agent feature supplies this through
 * `Feature.apiKeyInterceptor`; `createApp` parses the transport request, asks
 * the feature to classify its lane/kind, and enforces the lane limits around
 * every REST and `/mcp` request presenting an `orr_ak_...` bearer key.
 */
export interface ApiKeyInterceptor {
  /** Resolve a presented key to its live principal; null when invalid/revoked/expired. */
  resolve(token: string): Promise<ApiKeyPrincipal | null>;
  /** Classify a transport request into domain lanes/kinds and canonical operations. */
  classify(request: ApiKeyRequestPayload): ApiKeyClassification;
  /** Atomically consume `cost` requests from the key's lane window in database time. */
  consume(keyId: string, lane: ApiKeyLane, cost: number): Promise<ApiKeyRateDecision>;
  /** Invoked once per authenticated API-key request, after the response is known. */
  onRequestComplete?(
    context: ApiKeyRequestContext,
    outcome: ApiKeyRequestOutcome,
  ): void | Promise<void>;
}

interface ApiKeyRequestState {
  toolErrorCode: string | null;
}

const apiKeyRequestStorage = new AsyncLocalStorage<ApiKeyRequestState>();

/**
 * Record an MCP tool result for the current API-key request. Called by the MCP
 * tool registrar so an `isError: true` result inside an HTTP 200 envelope
 * surfaces in the request outcome (and thus #374's Errors filter).
 */
export function recordApiKeyToolResult(result: {
  isError?: boolean | undefined;
  structuredContent?: unknown;
}): void {
  if (result.isError !== true) return;
  const state = apiKeyRequestStorage.getStore();
  if (state === undefined) return;
  const structured = result.structuredContent;
  const code =
    isRecord(structured) && typeof structured.code === "string"
      ? structured.code
      : "mcp_tool_error";
  state.toolErrorCode = code;
}

export async function runWithApiKeyRequestState<T>(
  run: (state: { toolErrorCode: string | null }) => Promise<T>,
): Promise<T> {
  const state: ApiKeyRequestState = { toolErrorCode: null };
  return await apiKeyRequestStorage.run(state, () => run(state));
}

export const RATE_LIMIT_HEADERS = {
  limit: "X-RateLimit-Limit",
  remaining: "X-RateLimit-Remaining",
  reset: "X-RateLimit-Reset",
} as const;

export function applyRateLimitHeaders(headers: Headers, decision: ApiKeyRateDecision): void {
  headers.set(RATE_LIMIT_HEADERS.limit, String(decision.limit));
  headers.set(RATE_LIMIT_HEADERS.remaining, String(decision.remaining));
  headers.set(RATE_LIMIT_HEADERS.reset, String(decision.resetAt));
}

/** Extract an `orr_ak_...` bearer token, ignoring dispatch tokens (`orr_dt_...`). */
export function presentedApiKeyToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header === null) return null;
  const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
  if (token === undefined || token === null || !token.startsWith("orr_ak_")) return null;
  return token;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The router's matched route template (with Hono's `:param` syntax), skipping
 * wildcard fallbacks. Shared by request logging and REST operation naming so
 * path parameters never leak into logs or request activity records.
 */
export function matchedRoutePattern(c: Context): string | null {
  for (let i = c.req.matchedRoutes.length - 1; i >= 0; i -= 1) {
    const route = c.req.matchedRoutes[i];
    if (route === undefined) continue;
    if (route.path === "*" || route.path.endsWith("*")) continue;
    return route.path;
  }
  return null;
}

function normalizeRoutePattern(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

/**
 * Decode the transport-level shape of an authenticated API-key request.
 * Domain classification (which lane/kind an operation belongs to) is supplied
 * by the feature through `ApiKeyInterceptor.classify`.
 */
export async function parseApiKeyRequest(c: Context): Promise<ApiKeyRequestPayload> {
  const method = c.req.method.toUpperCase();
  const path = c.req.path;
  if (path === "/mcp" || path.startsWith("/mcp/")) {
    let body: unknown = undefined;
    try {
      body = await c.req.raw.clone().json();
    } catch {
      body = undefined;
    }
    return { transport: "mcp", method, body };
  }
  const pattern = matchedRoutePattern(c);
  return {
    transport: "rest",
    method,
    routePattern: pattern === null ? null : normalizeRoutePattern(pattern),
  };
}
