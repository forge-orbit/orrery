import type { OpenAPIHono } from "@hono/zod-openapi";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { ToolContract } from "@orrery/contract";
import type { ApiKeyInterceptor } from "./api-key.ts";

export type ToolHandler = (args: unknown) => Promise<CallToolResult>;

export interface ToolRegistrar {
  registerTool(tool: ToolContract, handler: ToolHandler): void;
}

export interface Feature {
  name: string;

  rest?: OpenAPIHono;

  registerTools?: (tools: ToolRegistrar, request: Request) => void;

  /**
   * Intercept REST and `/mcp` requests authenticated by an `orr_ak_...` API
   * key. The platform applies rate limits and `X-RateLimit-*` headers around
   * the feature service; #374 hooks request activity logging in here.
   */
  apiKeyInterceptor?: ApiKeyInterceptor;

  startBackgroundTasks?: () => void;

  stop?: () => void | Promise<void>;
}
