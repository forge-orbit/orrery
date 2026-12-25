import { OpenAPIHono, createRoute } from "@hono/zod-openapi";
import { WorkspaceParams, WorkspaceSearchQuery, WorkspaceSearchResponse } from "@orrery/contract";
import {
  problemContent as problem,
  problemResponse,
  validationHook,
} from "../../platform/problem.ts";
import type { SessionReader } from "../accounts/index.ts";
import { SearchError, type SearchErrorKind, type SearchService } from "./service.ts";

const searchWorkspace = createRoute({
  method: "get",
  path: "/api/workspaces/{workspaceId}/search",
  summary: "Search a workspace",
  description:
    "Human-only access-filtered workspace search for the command palette. Requires a non-empty trimmed `q` and accepts an optional per-category `limit` (1-50, default 10). Resolves readable non-trashed projects first, then returns matching readable projects, non-trashed issues matching a case-insensitive project-key identifier or title, non-trashed knowledge entries matching title or Postgres full-text search, and non-deleted workspace agents. Ungranted or trashed projects and their issues and knowledge, trashed items, and soft-deleted agents are excluded.",
  request: { params: WorkspaceParams, query: WorkspaceSearchQuery },
  responses: {
    200: {
      description: "The matching projects, issues, knowledge entries, and agents",
      content: { "application/json": { schema: WorkspaceSearchResponse } },
    },
    400: problem("The workspace id or search query is invalid"),
    401: problem("Not signed in as a human"),
    404: problem("No workspace with this id is accessible to the caller"),
  },
});

export const routes = [searchWorkspace];

const statusFor = {
  not_signed_in: 401,
  workspace_not_found: 404,
} as const satisfies Record<SearchErrorKind, number>;

export function createSearchRest(service: SearchService, sessionReader: SessionReader) {
  const app = new OpenAPIHono({ defaultHook: validationHook });

  app.openapi(searchWorkspace, async (c) => {
    try {
      const { workspaceId } = c.req.valid("param");
      return c.json(
        await service.search(await sessionReader(c), workspaceId, c.req.valid("query")),
        200,
      );
    } catch (error) {
      if (error instanceof SearchError) {
        return problemResponse(c, {
          status: statusFor[error.kind],
          code: error.kind,
          title: error.message,
        });
      }
      throw error;
    }
  });

  return app;
}
