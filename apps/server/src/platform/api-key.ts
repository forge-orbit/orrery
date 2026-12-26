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
 * `Feature.apiKeyInterceptor`; `createApp` runs it around every REST and `/mcp`
 * request presenting an `orr_ak_...` bearer key. Bet 4.2b (#374) plugs request
 * activity logging into `onRequestComplete` (which also receives throttled
 * 429s and MCP `isError: true` tool outcomes).
 */
export interface ApiKeyInterceptor {
  /** Resolve a presented key to its live principal; null when invalid/revoked/expired. */
  resolve(token: string): Promise<ApiKeyPrincipal | null>;
  /** Atomically consume one request from the key's lane window in database time. */
  consume(keyId: string, lane: ApiKeyLane): Promise<ApiKeyRateDecision>;
  /** Invoked once per authenticated API-key request, after the response is known. */
  onRequestComplete?(
    context: ApiKeyRequestContext,
    outcome: ApiKeyRequestOutcome,
  ): void | Promise<void>;
}

interface ApiKeyRequestState {
  context: ApiKeyRequestContext;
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
  context: ApiKeyRequestContext,
  run: (state: { toolErrorCode: string | null }) => Promise<T>,
): Promise<T> {
  const state: ApiKeyRequestState = { context, toolErrorCode: null };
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

const SAFETY_MCP_TOOLS = new Set(["renew_claim", "stop_session"]);

const SAFETY_REST_OPERATIONS = new Set([
  "POST /api/issues/{issueId}/work-sessions/renew",
  "POST /api/issues/{issueId}/work-sessions/stop",
]);

const READ_MCP_TOOLS = new Set([
  "list_projects",
  "get_project",
  "list_issues",
  "get_issue",
  "list_labels",
  "list_blocked_by",
  "list_blocking",
  "list_comments",
  "list_activity",
  "list_knowledge",
  "get_knowledge",
  "get_work_session",
  "resume_work_session",
  "ready_work",
  "list_work_sessions",
  "list_session_activities",
  "list_issue_questions",
]);

const READ_JSONRPC_METHODS = new Set([
  "initialize",
  "ping",
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "prompts/list",
  "notifications/initialized",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classifyMcpMessage(message: unknown): {
  operation: string;
  lane: ApiKeyLane;
  kind: ApiKeyRequestKind;
} {
  if (!isRecord(message)) {
    return { operation: "unknown", lane: "general", kind: "write" };
  }
  const method = typeof message.method === "string" ? message.method : undefined;
  if (method === "tools/call") {
    const params = message.params;
    const name = isRecord(params) && typeof params.name === "string" ? params.name : undefined;
    if (name === undefined) return { operation: "tools/call", lane: "general", kind: "write" };
    return {
      operation: name,
      lane: SAFETY_MCP_TOOLS.has(name) ? "session_safety" : "general",
      kind: READ_MCP_TOOLS.has(name) ? "read" : "write",
    };
  }
  if (method !== undefined) {
    return {
      operation: method,
      lane: "general",
      kind: READ_JSONRPC_METHODS.has(method) ? "read" : "write",
    };
  }
  return { operation: "unknown", lane: "general", kind: "write" };
}

function classifyMcpBody(body: unknown): ApiKeyRequestDescriptor {
  const messages = Array.isArray(body) ? body : [body];
  if (messages.length === 0) {
    return { transport: "mcp", operation: "batch", kind: "read", lane: "general" };
  }
  const classified = messages.map(classifyMcpMessage);
  const first = classified[0];
  if (first === undefined) {
    return { transport: "mcp", operation: "unknown", kind: "read", lane: "general" };
  }
  const lane = classified.every((entry) => entry.lane === "session_safety")
    ? "session_safety"
    : "general";
  const kind = classified.every((entry) => entry.kind === "read") ? "read" : "write";
  const operation =
    classified.length === 1
      ? first.operation
      : classified.every((entry) => entry.operation === first.operation)
        ? first.operation
        : "batch";
  return { transport: "mcp", operation, kind, lane };
}

function normalizeRoutePattern(path: string): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
}

function matchedRestPattern(c: Context): string | null {
  for (let i = c.req.matchedRoutes.length - 1; i >= 0; i -= 1) {
    const route = c.req.matchedRoutes[i];
    if (route === undefined) continue;
    if (route.path === "*" || route.path.endsWith("/*")) continue;
    if (route.method === "ALL" && route.path.endsWith("*")) continue;
    return normalizeRoutePattern(route.path);
  }
  return null;
}

/**
 * Classify an authenticated API-key request into its lane and canonical
 * operation. REST operations never include raw path parameters; unmatched
 * routes use a stable placeholder so entity ids cannot leak into activity logs.
 */
export async function classifyApiKeyRequest(c: Context): Promise<ApiKeyRequestDescriptor> {
  const method = c.req.method.toUpperCase();
  const path = c.req.path;
  if (path === "/mcp" || path.startsWith("/mcp/")) {
    let body: unknown = undefined;
    try {
      body = await c.req.raw.clone().json();
    } catch {
      body = undefined;
    }
    return classifyMcpBody(body);
  }
  const pattern = matchedRestPattern(c);
  const operation = `${method} ${pattern ?? "(unmatched)"}`;
  const lane: ApiKeyLane = SAFETY_REST_OPERATIONS.has(operation) ? "session_safety" : "general";
  const kind: ApiKeyRequestKind =
    method === "GET" || method === "HEAD" || method === "OPTIONS" ? "read" : "write";
  return { transport: "rest", operation, kind, lane };
}
