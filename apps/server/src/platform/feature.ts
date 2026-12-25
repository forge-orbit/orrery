import type { OpenAPIHono } from "@hono/zod-openapi";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { ToolContract } from "@orrery/contract";

export type ToolHandler = (args: unknown) => Promise<CallToolResult>;

export interface ToolRegistrar {
  registerTool(tool: ToolContract, handler: ToolHandler): void;
}

export interface Feature {
  name: string;

  rest?: OpenAPIHono;

  registerTools?: (tools: ToolRegistrar, request: Request) => void;

  startBackgroundTasks?: () => void;

  stop?: () => void | Promise<void>;
}
