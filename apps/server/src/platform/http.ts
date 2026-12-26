import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { PROBLEM_CONTENT_TYPE } from "@orrery/contract";
import { Hono, type Context } from "hono";
import { compress } from "hono/compress";
import { HTTPException } from "hono/http-exception";
import {
  applyRateLimitHeaders,
  classifyApiKeyRequest,
  presentedApiKeyToken,
  runWithApiKeyRequestState,
  type ApiKeyInterceptor,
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
  for (let i = c.req.matchedRoutes.length - 1; i >= 0; i -= 1) {
    const route = c.req.matchedRoutes[i];
    if (route !== undefined && !route.path.endsWith("*")) return route.path;
  }
  return c.req.path;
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
      const descriptor = await classifyApiKeyRequest(c);
      const decision = await apiKeyInterceptor.consume(principal.keyId, descriptor.lane);
      const context: ApiKeyRequestContext = { ...principal, request: descriptor };

      if (!decision.allowed) {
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
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          throttled: true,
        };
        await apiKeyInterceptor.onRequestComplete?.(context, outcome);
        c.res = response;
        return;
      }

      await runWithApiKeyRequestState(context, async (state) => {
        await next();
        const response = c.res;
        applyRateLimitHeaders(response.headers, decision);
        let finalized = false;
        const finalize = async () => {
          if (finalized) return;
          finalized = true;
          const outcome: ApiKeyRequestOutcome = {
            statusCode: response.status,
            errorCode: state.toolErrorCode ?? (await problemErrorCode(response)),
            durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
            throttled: false,
          };
          await apiKeyInterceptor.onRequestComplete?.(context, outcome);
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
