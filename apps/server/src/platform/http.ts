import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { PROBLEM_CONTENT_TYPE } from "@orrery/contract";
import { Hono, type Context } from "hono";
import { compress } from "hono/compress";
import { HTTPException } from "hono/http-exception";
import {
  applyRateLimitHeaders,
  matchedRoutePattern,
  parseApiKeyRequest,
  presentedApiKeyToken,
  runWithApiKeyRequestState,
  type ApiKeyInterceptor,
  type ApiKeyLane,
  type ApiKeyRateDecision,
  type ApiKeyRequestContext,
  type ApiKeyRequestOutcome,
} from "./api-key.ts";
import type { Feature } from "./feature.ts";
import { errorSummary } from "./errors.ts";
import type { Logger } from "./log.ts";
import { createMcpApp } from "./mcp.ts";
import { codeForStatus, problemResponse } from "./problem.ts";

/**
 * Prefer the matched route template (e.g. `/api/runners/device-codes/:userCode`)
 * over the raw URL path so path parameters that carry short-lived codes or tokens
 * are never written to stdout logs.
 */
function loggedPath(c: Context): string {
  return matchedRoutePattern(c) ?? c.req.path;
}

/** Extract the RFC 9457 Problem `code` from an error response body, when present. */
async function problemErrorCode(response: Response): Promise<string | null> {
  const contentType = response.headers.get("content-type");
  if (contentType === null || !contentType.startsWith(PROBLEM_CONTENT_TYPE)) return null;
  try {
    const body: unknown = await response.clone().json();
    if (typeof body === "object" && body !== null) {
      const code = Reflect.get(body, "code");
      if (typeof code === "string") return code;
    }
  } catch {
    // A malformed or streaming Problem body simply has no loggable code.
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

async function notifyRequestComplete(
  interceptor: ApiKeyInterceptor,
  log: Logger,
  context: ApiKeyRequestContext,
  outcome: ApiKeyRequestOutcome,
): Promise<void> {
  try {
    await interceptor.onRequestComplete?.(context, outcome);
  } catch (error) {
    // Observation hooks must never alter or break the caller's response.
    log.warn("api key request completion hook failed", { ...errorSummary(error) });
  }
}

function jsonRpcRateLimitError(
  message: unknown,
  decision: ApiKeyRateDecision,
  lane: ApiKeyLane,
): Record<string, unknown> {
  const rawId = isRecord(message) ? message.id : undefined;
  const id = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32029,
      message: "Rate limit exceeded",
      data: {
        code: "api_key_rate_limited",
        retryAfter: decision.retryAfterSeconds ?? 1,
        lane,
      },
    },
  };
}

/** Replace the forwarded MCP request body with only the admitted batch items. */
function rewriteMcpRequestBody(c: Context, messages: readonly unknown[]): void {
  const headers = new Headers(c.req.raw.headers);
  headers.delete("content-length");
  c.req.raw = new Request(c.req.raw.url, {
    method: c.req.raw.method,
    headers,
    body: JSON.stringify(messages),
  });
}

/**
 * Merge throttled-item JSON-RPC errors into the MCP transport's response: SSE
 * events when streaming, otherwise a JSON array. Throttled items are never
 * forwarded to the transport.
 */
async function mergeJsonRpcErrors(
  response: Response,
  errors: readonly unknown[],
): Promise<Response> {
  if (errors.length === 0) return response;
  const contentType = response.headers.get("content-type") ?? "";

  if (response.body !== null && contentType.startsWith("text/event-stream")) {
    const reader = response.body.getReader();
    const encoder = new TextEncoder();
    const suffix = errors
      .map((error) => `event: message\ndata: ${JSON.stringify(error)}\n\n`)
      .join("");
    const wrapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            controller.enqueue(encoder.encode(suffix));
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason);
      },
    });
    return new Response(wrapped, response);
  }

  if (response.body !== null && contentType.startsWith("application/json")) {
    let payload: unknown = undefined;
    try {
      payload = await response.clone().json();
    } catch {
      payload = undefined;
    }
    const combined =
      payload === undefined
        ? errors
        : Array.isArray(payload)
          ? [...payload, ...errors]
          : [payload, ...errors];
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify(combined), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  if (response.body === null) {
    const headers = new Headers(response.headers);
    headers.set("content-type", "application/json");
    headers.delete("content-length");
    const status = response.status === 202 ? 200 : response.status;
    return new Response(JSON.stringify(errors.length === 1 ? errors[0] : errors), {
      status,
      statusText: response.statusText,
      headers,
    });
  }

  return response;
}

export interface AppOptions {
  features: readonly Feature[];
  publicUrl: string;
  log: Logger;
  webDist?: string | undefined;
}

export function createApp({ features, publicUrl, log, webDist }: AppOptions) {
  const app = new Hono();

  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      if (error.res !== undefined) return error.getResponse();
      return problemResponse(c, {
        status: error.status,
        code: codeForStatus(error.status),
        title: error.message || "The request could not be handled.",
      });
    }
    log.error("unhandled error", {
      ...errorSummary(error),
      method: c.req.method,
      path: loggedPath(c),
    });
    return problemResponse(c, {
      status: 500,
      code: "internal_error",
      title: "Internal server error.",
    });
  });

  app.notFound((c) => problemResponse(c, { status: 404, code: "not_found", title: "Not found." }));

  app.use("*", async (c, next) => {
    await next();
    log.info("request", { method: c.req.method, path: loggedPath(c), status: c.res.status });
  });

  const apiKeyInterceptor = features
    .map((feature) => feature.apiKeyInterceptor)
    .find((interceptor): interceptor is ApiKeyInterceptor => interceptor !== undefined);

  if (apiKeyInterceptor !== undefined) {
    app.use("*", async (c, next) => {
      const token = presentedApiKeyToken(c.req.raw);
      if (token === null) {
        await next();
        return;
      }
      const startedAt = performance.now();
      const principal = await apiKeyInterceptor.resolve(token);
      if (principal === null) {
        await next();
        return;
      }
      const payload = await parseApiKeyRequest(c);
      const classification = apiKeyInterceptor.classify(payload);
      const context: ApiKeyRequestContext = { ...principal, request: classification.descriptor };

      const deny = async (decision: ApiKeyRateDecision) => {
        const response = problemResponse(c, {
          status: 429,
          code: "api_key_rate_limited",
          title: "Too many requests.",
        });
        applyRateLimitHeaders(response.headers, decision);
        response.headers.set("Retry-After", String(decision.retryAfterSeconds ?? 1));
        const outcome: ApiKeyRequestOutcome = {
          statusCode: 429,
          errorCode: "api_key_rate_limited",
          durationMs: elapsedMs(startedAt),
          throttled: true,
        };
        await notifyRequestComplete(apiKeyInterceptor, log, context, outcome);
        c.res = response;
      };

      let primaryDecision: ApiKeyRateDecision;
      const batchErrors: unknown[] = [];
      let batchThrottled = false;

      const messages = classification.messages;
      if (messages === undefined || payload.transport !== "mcp" || !Array.isArray(payload.body)) {
        const decision = await apiKeyInterceptor.consume(
          principal.keyId,
          classification.descriptor.lane,
          1,
        );
        if (!decision.allowed) {
          await deny(decision);
          return;
        }
        primaryDecision = decision;
      } else {
        const body = payload.body;
        const costs = new Map<ApiKeyLane, number>();
        for (const message of messages) {
          costs.set(message.lane, (costs.get(message.lane) ?? 0) + 1);
        }
        const decisions = new Map<ApiKeyLane, ApiKeyRateDecision>();
        for (const [lane, cost] of costs) {
          decisions.set(lane, await apiKeyInterceptor.consume(principal.keyId, lane, cost));
        }
        const allowedMessages: unknown[] = [];
        let firstAllowedDecision: ApiKeyRateDecision | undefined;
        messages.forEach((message, index) => {
          const laneDecision = decisions.get(message.lane);
          if (laneDecision === undefined) throw new Error("missing rate-limit decision");
          if (laneDecision.allowed) {
            allowedMessages.push(body[index]);
            firstAllowedDecision ??= laneDecision;
          } else {
            batchErrors.push(jsonRpcRateLimitError(body[index], laneDecision, message.lane));
          }
        });
        if (allowedMessages.length === 0) {
          const firstLane = messages[0]?.lane;
          const denied =
            (firstLane === undefined ? undefined : decisions.get(firstLane)) ??
            decisions.values().next().value;
          if (denied === undefined) throw new Error("missing rate-limit decision");
          await deny(denied);
          return;
        }
        if (firstAllowedDecision === undefined) {
          throw new Error("missing allowed rate-limit decision");
        }
        primaryDecision = firstAllowedDecision;
        if (batchErrors.length > 0) {
          batchThrottled = true;
          rewriteMcpRequestBody(c, allowedMessages);
        }
      }

      await runWithApiKeyRequestState(async (state) => {
        await next();
        let response = c.res;
        if (batchErrors.length > 0) {
          response = await mergeJsonRpcErrors(response, batchErrors);
          c.res = response;
        }
        applyRateLimitHeaders(response.headers, primaryDecision);
        let finalized = false;
        const finalize = async () => {
          if (finalized) return;
          finalized = true;
          const errorCode =
            state.toolErrorCode ??
            (await problemErrorCode(response)) ??
            (batchThrottled ? "api_key_rate_limited" : null);
          const outcome: ApiKeyRequestOutcome = {
            statusCode: response.status,
            errorCode,
            durationMs: elapsedMs(startedAt),
            throttled: batchThrottled,
          };
          await notifyRequestComplete(apiKeyInterceptor, log, context, outcome);
        };

        const contentType = response.headers.get("content-type") ?? "";
        if (response.body !== null && contentType.startsWith("text/event-stream")) {
          // MCP streams execute their tool asynchronously; finish the request
          // observation once the SSE body closes so MCP tool errors are captured.
          const reader = response.body.getReader();
          const wrapped = new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                const { done, value } = await reader.read();
                if (done) {
                  await finalize();
                  controller.close();
                  return;
                }
                controller.enqueue(value);
              } catch (error) {
                await finalize();
                controller.error(error);
              }
            },
            async cancel(reason) {
              try {
                await reader.cancel(reason);
              } finally {
                await finalize();
              }
            },
          });
          c.res = new Response(wrapped, response);
        } else {
          await finalize();
        }
      });
    });
  }

  for (const feature of features) if (feature.rest) app.route("/", feature.rest);
  app.route("/mcp", createMcpApp(features, publicUrl));

  if (webDist) {
    app.use("/assets/*", compress());
    app.use("/assets/*", async (c, next) => {
      await next();
      if (c.res.status === 200) {
        c.res.headers.set("cache-control", "public, max-age=31536000, immutable");
      }
    });
    app.use("/*", serveStatic({ root: webDist }));

    const index = readFile(join(webDist, "index.html"), "utf8");
    app.get("*", async (c) => c.html(await index));
  }

  return app;
}
