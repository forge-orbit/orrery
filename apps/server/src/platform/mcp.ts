import { createMcpHonoApp } from "@modelcontextprotocol/hono";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { recordApiKeyToolResult } from "./api-key.ts";
import type { Feature, ToolRegistrar } from "./feature.ts";
import { version } from "./version.ts";

declare module "hono" {
  interface ContextVariableMap {
    parsedBody: unknown;
  }
}

function createToolRegistrar(server: McpServer): ToolRegistrar {
  return {
    registerTool(tool, handler) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: tool.input,
          outputSchema: tool.output,
        },
        async (args) => {
          const result = await handler(args);
          recordApiKeyToolResult(result);
          return result;
        },
      );
    },
  };
}

export function createMcpApp(features: readonly Feature[], publicUrl: string) {
  const hostname = new URL(publicUrl).hostname;
  const app = createMcpHonoApp({
    host: "0.0.0.0",
    allowedHosts: [hostname],
    allowedOrigins: [hostname],
  });

  app.all("/", async (c) => {
    const server = new McpServer({ name: "orrery", version });
    const tools = createToolRegistrar(server);
    for (const feature of features) feature.registerTools?.(tools, c.req.raw);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw, { parsedBody: c.get("parsedBody") });
  });

  return app;
}
