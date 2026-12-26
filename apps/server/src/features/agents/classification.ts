import type {
  ApiKeyClassification,
  ApiKeyLane,
  ApiKeyMessageDescriptor,
  ApiKeyRequestDescriptor,
  ApiKeyRequestKind,
  ApiKeyRequestPayload,
} from "../../platform/api-key.ts";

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

const MAX_OPERATION_LENGTH = 80;
const BATCH_SUFFIX_RESERVE = 16;
const READ_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedOperation(operation: string): string {
  return operation.length <= MAX_OPERATION_LENGTH
    ? operation
    : operation.slice(0, MAX_OPERATION_LENGTH);
}

function classifyMcpMessage(message: unknown): ApiKeyMessageDescriptor {
  if (!isRecord(message)) {
    return { operation: "unknown", lane: "general", kind: "write" };
  }
  const method = typeof message.method === "string" ? message.method : undefined;
  if (method === "tools/call") {
    const params = message.params;
    const name = isRecord(params) && typeof params.name === "string" ? params.name : undefined;
    if (name === undefined) {
      return { operation: "tools/call", lane: "general", kind: "write" };
    }
    return {
      operation: boundedOperation(name),
      lane: SAFETY_MCP_TOOLS.has(name) ? "session_safety" : "general",
      kind: READ_MCP_TOOLS.has(name) ? "read" : "write",
    };
  }
  if (method !== undefined) {
    return {
      operation: boundedOperation(method),
      lane: "general",
      kind: READ_JSONRPC_METHODS.has(method) ? "read" : "write",
    };
  }
  return { operation: "unknown", lane: "general", kind: "write" };
}

function canonicalBatchOperation(messages: readonly ApiKeyMessageDescriptor[]): string {
  const first = messages[0];
  if (messages.length === 1) return first?.operation ?? "unknown";
  const sorted = messages.map((message) => message.operation).toSorted();
  const baseLimit = MAX_OPERATION_LENGTH - BATCH_SUFFIX_RESERVE;
  const base = (sorted[0] ?? "unknown").slice(0, baseLimit);
  return `${base} (+${messages.length - 1})`;
}

function classifyMcpBody(method: string, body: unknown): ApiKeyClassification {
  if (body === undefined) {
    return {
      descriptor: {
        transport: "mcp",
        operation: `${method} /mcp`,
        kind: READ_HTTP_METHODS.has(method) ? "read" : "write",
        lane: "general",
      },
    };
  }
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return {
        descriptor: { transport: "mcp", operation: "batch", kind: "read", lane: "general" },
      };
    }
    const messages = body.map(classifyMcpMessage);
    const lane: ApiKeyLane = messages.every((message) => message.lane === "session_safety")
      ? "session_safety"
      : "general";
    const kind: ApiKeyRequestKind = messages.every((message) => message.kind === "read")
      ? "read"
      : "write";
    return {
      descriptor: {
        transport: "mcp",
        operation: canonicalBatchOperation(messages),
        kind,
        lane,
      },
      messages,
    };
  }
  return {
    descriptor: { transport: "mcp", ...classifyMcpMessage(body) },
  };
}

function classifyRest(
  payload: Extract<ApiKeyRequestPayload, { transport: "rest" }>,
): ApiKeyClassification {
  const operation = `${payload.method} ${payload.routePattern ?? "(unmatched)"}`;
  const descriptor: ApiKeyRequestDescriptor = {
    transport: "rest",
    operation,
    kind: READ_HTTP_METHODS.has(payload.method) ? "read" : "write",
    lane: SAFETY_REST_OPERATIONS.has(operation) ? "session_safety" : "general",
  };
  return { descriptor };
}

/**
 * Classify an authenticated API-key request into its rate-limit lane, read/write
 * kind, and canonical bounded operation. REST operations never include raw path
 * parameters; MCP batches classify every message individually.
 */
export function classifyApiKeyRequest(payload: ApiKeyRequestPayload): ApiKeyClassification {
  if (payload.transport === "rest") return classifyRest(payload);
  return classifyMcpBody(payload.method, payload.body);
}
