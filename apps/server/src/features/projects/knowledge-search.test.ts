import { randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  KnowledgeEntriesResponse,
  KnowledgeEntry,
  Problem,
  ProjectAccessLevel,
  WorkspaceKind,
  type AgentIdentity,
} from "@orrery/contract";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  browserSessions,
  humans,
  knowledgeEntries,
  projectAccessGrants,
  projects,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import { createDb, type Database } from "../../platform/db.ts";
import { rootCause } from "../../platform/errors.ts";
import type { ToolHandler } from "../../platform/feature.ts";
import { createApp } from "../../platform/http.ts";
import { createLogger } from "../../platform/log.ts";
import { migrate } from "../../platform/migrate.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { createAccountsFeature } from "../accounts/index.ts";
import { createProjectsFeature } from "./index.ts";

const PUBLIC_URL = "http://orrery.test";
const AGENT_TOKEN = "knowledge-agent-token";
const silentLogger = createLogger("error");

let pg: StartedPostgreSqlContainer;
let database: Database;

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18").start();
  database = createDb(pg.getConnectionUri());
  const migrationsDir = new URL("../../../../../db/migrations", import.meta.url).pathname;
  await migrate(database.sql, migrationsDir);
}, 120_000);

afterAll(async () => {
  await database?.sql.end();
  await pg?.stop();
});

afterEach(async () => {
  await database.db.transaction(async (tx) => {
    await tx.execute(sql`delete from project_activity`);
    await tx.execute(sql`delete from knowledge_entries`);
    await tx.execute(sql`delete from project_access_grants`);
    await tx.execute(sql`delete from projects`);
    await tx.execute(sql`delete from workspace_memberships`);
    await tx.execute(sql`delete from workspaces`);
    await tx.execute(sql`delete from browser_sessions`);
    await tx.execute(sql`delete from agents`);
    await tx.execute(sql`delete from humans`);
  });
});

type Fixture = {
  managerHumanId: string;
  contributorHumanId: string;
  readerHumanId: string;
  workspaceId: string;
  projectId: string;
  agentId: string;
};

async function seed(): Promise<Fixture> {
  const managerHumanId = randomUUID();
  const contributorHumanId = randomUUID();
  const readerHumanId = randomUUID();
  await database.db.insert(humans).values([
    { id: managerHumanId, email: `${managerHumanId}@example.com`, passwordHash: "x" },
    { id: contributorHumanId, email: `${contributorHumanId}@example.com`, passwordHash: "x" },
    { id: readerHumanId, email: `${readerHumanId}@example.com`, passwordHash: "x" },
  ]);
  const workspaceId = randomUUID();
  await database.db.transaction(async (tx) => {
    await tx.insert(workspaces).values({
      id: workspaceId,
      kind: WorkspaceKind.enum.shared,
      name: "Team",
      personalOwnerHumanId: null,
    });
    await tx.insert(workspaceMemberships).values([
      { id: randomUUID(), workspaceId, humanId: managerHumanId, isOwner: true },
      { id: randomUUID(), workspaceId, humanId: contributorHumanId, isOwner: false },
      { id: randomUUID(), workspaceId, humanId: readerHumanId, isOwner: false },
    ]);
  });
  const projectId = randomUUID();
  await database.db.insert(projects).values({
    id: projectId,
    workspaceId,
    name: "Knowledge project",
    key: "KNW",
    createdByHumanId: managerHumanId,
  });
  await database.db.insert(projectAccessGrants).values([
    {
      id: randomUUID(),
      projectId,
      humanId: contributorHumanId,
      level: ProjectAccessLevel.enum.contribute,
      grantedByHumanId: managerHumanId,
    },
    {
      id: randomUUID(),
      projectId,
      humanId: readerHumanId,
      level: ProjectAccessLevel.enum.read,
      grantedByHumanId: managerHumanId,
    },
  ]);
  const agentId = randomUUID();
  await database.db.insert(agents).values({
    id: agentId,
    humanId: managerHumanId,
    name: "Knowledge worker",
  });
  return {
    managerHumanId,
    contributorHumanId,
    readerHumanId,
    workspaceId,
    projectId,
    agentId,
  };
}

async function humanCookie(humanId: string): Promise<string> {
  const token = randomUUID();
  await database.db.insert(browserSessions).values({
    id: randomUUID(),
    humanId,
    tokenHash: tokenHash(token),
    createdAt: sql`statement_timestamp()`,
    expiresAt: sql`statement_timestamp() + interval '1 hour'`,
  });
  return `orrery_session=${token}`;
}

type Harness = {
  f: Fixture;
  app: ReturnType<typeof createApp>;
  cookie: string;
  mcp: (name: string) => ToolHandler;
};

async function harness(): Promise<Harness> {
  const f = await seed();
  const accounts = createAccountsFeature({
    db: database.db,
    setupSecret: "s",
    publicUrl: PUBLIC_URL,
  });
  const identity: AgentIdentity = {
    agentId: f.agentId,
    name: "Knowledge worker",
    humanId: f.managerHumanId,
    keyId: randomUUID(),
    workspaceId: f.workspaceId,
    validity: "never",
    projects: [
      {
        projectId: f.projectId,
        projectName: "Knowledge project",
        level: ProjectAccessLevel.enum.manage,
      },
    ],
  };
  const feature = createProjectsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    agentAuthenticator: async (request) =>
      request.headers.get("authorization") === `Bearer ${AGENT_TOKEN}` ? identity : null,
    sessionGate: async () => true,
    issueSessionGate: async () => true,
  });
  const app = createApp({
    features: [accounts, feature],
    publicUrl: PUBLIC_URL,
    log: silentLogger,
  });
  const handlers = new Map<string, ToolHandler>();
  feature.registerTools?.(
    {
      registerTool(tool, handler) {
        handlers.set(tool.name, handler);
      },
    },
    new Request(`${PUBLIC_URL}/mcp`, { headers: { authorization: `Bearer ${AGENT_TOKEN}` } }),
  );
  const cookie = await humanCookie(f.managerHumanId);
  return {
    f,
    app,
    cookie,
    mcp: (name) => {
      const handler = handlers.get(name);
      if (handler === undefined) throw new Error(`missing MCP tool ${name}`);
      return handler;
    },
  };
}

type ApiOptions = {
  method?: string;
  body?: unknown;
  cookie?: string;
};

async function api(ctx: Harness, path: string, options: ApiOptions = {}): Promise<Response> {
  const headers = new Headers();
  if (options.cookie !== undefined) headers.set("cookie", options.cookie);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  return ctx.app.request(path, {
    method: options.method ?? "GET",
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

async function createEntry(
  ctx: Harness,
  input: { title: string; body?: string; tags?: string[] },
): Promise<KnowledgeEntry> {
  const response = await api(ctx, `/api/projects/${ctx.f.projectId}/knowledge`, {
    method: "POST",
    body: input,
    cookie: ctx.cookie,
  });
  expect(response.status).toBe(201);
  return KnowledgeEntry.parse(await response.json());
}

async function listEntries(ctx: Harness, query = ""): Promise<KnowledgeEntry[]> {
  const response = await api(ctx, `/api/projects/${ctx.f.projectId}/knowledge${query}`, {
    cookie: ctx.cookie,
  });
  expect(response.status).toBe(200);
  return KnowledgeEntriesResponse.parse(await response.json());
}

async function expectProblem(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toBe("application/problem+json");
  expect(Problem.parse(await response.json())).toMatchObject({ status, code });
}

function ids(entries: readonly KnowledgeEntry[]): string[] {
  return entries.map((entry) => entry.id);
}

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

async function mcpEntry(call: ToolHandler, args: Record<string, unknown>): Promise<KnowledgeEntry> {
  const result = await call(args);
  expect(result.isError).not.toBe(true);
  return KnowledgeEntry.parse(field(result.structuredContent, "entry"));
}

async function mcpEntries(
  call: ToolHandler,
  args: Record<string, unknown>,
): Promise<KnowledgeEntry[]> {
  const result = await call(args);
  expect(result.isError).not.toBe(true);
  return KnowledgeEntriesResponse.parse(field(result.structuredContent, "entries"));
}

async function rejectionOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => {
      throw new Error("expected the write to be rejected");
    },
    (cause: unknown) => cause,
  );
  const root = rootCause(error);
  return root?.message ?? String(error);
}

describe("knowledge full-text search and free-form tags", () => {
  it("creates, updates and validates normalized tags over REST and MCP", async () => {
    const ctx = await harness();

    const created = await createEntry(ctx, {
      title: "Deploy runbook",
      body: "Steps to deploy",
      tags: ["deploy", "runbook"],
    });
    expect(created.tags).toEqual(["deploy", "runbook"]);

    const rows = await database.db
      .select({ tags: knowledgeEntries.tags })
      .from(knowledgeEntries)
      .where(eq(knowledgeEntries.id, created.id));
    expect(rows).toEqual([{ tags: ["deploy", "runbook"] }]);

    const fetched = await api(ctx, `/api/knowledge/${created.id}`, { cookie: ctx.cookie });
    expect(fetched.status).toBe(200);
    expect(KnowledgeEntry.parse(await fetched.json()).tags).toEqual(["deploy", "runbook"]);

    const defaulted = await createEntry(ctx, { title: "Untagged note" });
    expect(defaulted.tags).toEqual([]);

    const edited = await api(ctx, `/api/knowledge/${created.id}`, {
      method: "PATCH",
      body: { tags: ["deploy", "ops"] },
      cookie: ctx.cookie,
    });
    expect(edited.status).toBe(200);
    expect(KnowledgeEntry.parse(await edited.json()).tags).toEqual(["deploy", "ops"]);

    const titleOnly = await api(ctx, `/api/knowledge/${created.id}`, {
      method: "PATCH",
      body: { title: "Deploy handbook" },
      cookie: ctx.cookie,
    });
    expect(titleOnly.status).toBe(200);
    expect(KnowledgeEntry.parse(await titleOnly.json()).tags).toEqual(["deploy", "ops"]);

    const cleared = await api(ctx, `/api/knowledge/${created.id}`, {
      method: "PATCH",
      body: { tags: [] },
      cookie: ctx.cookie,
    });
    expect(cleared.status).toBe(200);
    expect(KnowledgeEntry.parse(await cleared.json()).tags).toEqual([]);

    const invalidTags: unknown[] = [
      ["Deploy"],
      ["-leading"],
      ["has_underscore"],
      ["has space"],
      ["a".repeat(49)],
      ["deploy", "deploy"],
      Array.from({ length: 11 }, (_, index) => `tag-${index}`),
    ];
    const before = await listEntries(ctx);
    for (const tags of invalidTags) {
      const response = await api(ctx, `/api/projects/${ctx.f.projectId}/knowledge`, {
        method: "POST",
        body: { title: "Invalid", tags },
        cookie: ctx.cookie,
      });
      await expectProblem(response, 400, "validation_failed");
    }
    expect(await listEntries(ctx)).toHaveLength(before.length);

    const invalidEdit = await api(ctx, `/api/knowledge/${created.id}`, {
      method: "PATCH",
      body: { tags: ["Bad"] },
      cookie: ctx.cookie,
    });
    await expectProblem(invalidEdit, 400, "validation_failed");
    const unchanged = await api(ctx, `/api/knowledge/${created.id}`, { cookie: ctx.cookie });
    expect(KnowledgeEntry.parse(await unchanged.json()).tags).toEqual([]);

    const agentCreated = await mcpEntry(ctx.mcp("create_knowledge"), {
      projectId: ctx.f.projectId,
      title: "Agent memory",
      body: "Remember the deployment checklist",
      tags: ["agent-note", "deploy"],
    });
    expect(agentCreated.tags).toEqual(["agent-note", "deploy"]);

    const agentEdited = await mcpEntry(ctx.mcp("update_knowledge"), {
      entryId: agentCreated.id,
      tags: ["agent-note"],
    });
    expect(agentEdited.tags).toEqual(["agent-note"]);

    const agentListed = await mcpEntries(ctx.mcp("list_knowledge"), {
      projectId: ctx.f.projectId,
    });
    expect(agentListed.find((entry) => entry.id === agentCreated.id)?.tags).toEqual(["agent-note"]);

    await expect(
      ctx.mcp("create_knowledge")({
        projectId: ctx.f.projectId,
        title: "Agent invalid",
        tags: ["Not-Normalized"],
      }),
    ).rejects.toBeInstanceOf(Error);
  });

  it("enforces tag CHECK constraints and maintains the generated search vector and GIN indexes", async () => {
    const ctx = await harness();
    const insert = (tags: string[]) =>
      database.db.insert(knowledgeEntries).values({
        id: randomUUID(),
        projectId: ctx.f.projectId,
        title: "Constraint probe",
        tags,
        createdByHumanId: ctx.f.managerHumanId,
        updatedByHumanId: ctx.f.managerHumanId,
      });

    const cases: readonly { tags: string[]; constraint: string }[] = [
      { tags: ["Uppercase"], constraint: "knowledge_entries_tags_format" },
      { tags: ["a,b"], constraint: "knowledge_entries_tags_format" },
      { tags: ["deploy", "deploy"], constraint: "knowledge_entries_tags_unique" },
      {
        tags: Array.from({ length: 11 }, (_, index) => `tag-${index}`),
        constraint: "knowledge_entries_tags_limit",
      },
    ];
    for (const { tags, constraint } of cases) {
      expect(await rejectionOf(insert(tags))).toContain(constraint);
    }
    expect(await listEntries(ctx)).toHaveLength(0);

    const valid = await createEntry(ctx, {
      title: "Full text sample",
      body: "Searchable body sample with tokens",
      tags: ["ok-tag"],
    });

    const columns = await database.sql<
      {
        column_name: string;
        data_type: string;
        is_nullable: string;
        column_default: string | null;
        is_generated: string;
        generation_expression: string | null;
      }[]
    >`
      select column_name, data_type, is_nullable, column_default, is_generated,
             generation_expression
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'knowledge_entries'
        and column_name in ('tags', 'search_vector')
    `;
    const tagsColumn = columns.find((column) => column.column_name === "tags");
    expect(tagsColumn).toMatchObject({
      data_type: "ARRAY",
      is_nullable: "NO",
    });
    expect(tagsColumn?.column_default).toContain("{}");
    const searchColumn = columns.find((column) => column.column_name === "search_vector");
    expect(searchColumn).toMatchObject({
      data_type: "tsvector",
      is_generated: "ALWAYS",
    });
    expect(searchColumn?.generation_expression).toContain("setweight");
    expect(searchColumn?.generation_expression).toContain("'A'");
    expect(searchColumn?.generation_expression).toContain("'B'");

    const indexes = await database.sql<{ indexname: string; indexdef: string }[]>`
      select indexname, indexdef
      from pg_indexes
      where schemaname = 'public' and tablename = 'knowledge_entries'
    `;
    const byName = new Map(indexes.map((index) => [index.indexname, index.indexdef]));
    expect(byName.get("knowledge_entries_tags_gin")).toMatch(/USING gin \(tags\)/i);
    expect(byName.get("knowledge_entries_search_vector_gin")).toMatch(
      /USING gin \(search_vector\)/i,
    );

    const [vector] = await database.sql<{ sv: string; titleRank: number; bodyRank: number }[]>`
      select
        search_vector::text as sv,
        ts_rank(search_vector, websearch_to_tsquery('english', 'full')) as "titleRank",
        ts_rank(search_vector, websearch_to_tsquery('english', 'searchable')) as "bodyRank"
      from knowledge_entries
      where id = ${valid.id}
    `;
    expect(vector?.sv).toContain("'full'");
    expect(vector?.sv).not.toBeNull();
  });

  it("ranks full-text matches by relevance and ignores blank queries", async () => {
    const ctx = await harness();
    const titleMatch = await createEntry(ctx, {
      title: "Postgres deployment guide",
      body: "General operational notes",
    });
    const bodyMatch = await createEntry(ctx, {
      title: "Weekly notes",
      body: "Postgres deployment checklist for the rollout",
    });
    const unrelated = await createEntry(ctx, {
      title: "Frontend styling",
      body: "CSS tokens and spacing",
    });

    const ranked = await listEntries(ctx, "?q=postgres");
    expect(ids(ranked)).toEqual([titleMatch.id, bodyMatch.id]);

    const rankedDeployment = await listEntries(ctx, "?q=postgres%20deployment");
    expect(ids(rankedDeployment)).toEqual([titleMatch.id, bodyMatch.id]);

    expect(await listEntries(ctx, "?q=nomatchtoken")).toEqual([]);

    const all = await listEntries(ctx);
    const blank = await listEntries(ctx, "?q=");
    const whitespace = await listEntries(ctx, "?q=%20%20%20");
    expect(ids(blank).toSorted()).toEqual(ids(all).toSorted());
    expect(ids(whitespace).toSorted()).toEqual(ids(all).toSorted());
    expect(ids(all).toSorted()).toEqual([titleMatch.id, bodyMatch.id, unrelated.id].toSorted());

    const mcpRanked = await mcpEntries(ctx.mcp("list_knowledge"), {
      projectId: ctx.f.projectId,
      q: "postgres",
    });
    expect(ids(mcpRanked)).toEqual([titleMatch.id, bodyMatch.id]);

    const mcpBlank = await mcpEntries(ctx.mcp("list_knowledge"), {
      projectId: ctx.f.projectId,
      q: "   ",
    });
    expect(ids(mcpBlank).toSorted()).toEqual(ids(all).toSorted());
  });

  it("filters tags with AND containment, combines search and tags, and excludes trashed entries", async () => {
    const ctx = await harness();
    const both = await createEntry(ctx, {
      title: "Deploy rollback runbook",
      body: "Rollback database migrations safely",
      tags: ["deploy", "ops"],
    });
    const deployOnly = await createEntry(ctx, {
      title: "Deploy checklist",
      body: "Verify health checks",
      tags: ["deploy"],
    });
    const opsRunbook = await createEntry(ctx, {
      title: "Ops calendar",
      body: "Sprint planning cadence",
      tags: ["ops", "runbook"],
    });
    const untagged = await createEntry(ctx, {
      title: "Scratch pad",
      body: "Random ideas",
    });

    expect(ids(await listEntries(ctx, "?tag=deploy")).toSorted()).toEqual(
      [both.id, deployOnly.id].toSorted(),
    );
    expect(ids(await listEntries(ctx, "?tag=deploy&tag=ops"))).toEqual([both.id]);
    expect(await listEntries(ctx, "?tag=deploy&tag=ops&tag=runbook")).toEqual([]);
    expect(ids(await listEntries(ctx, "?tag=ops&tag=runbook"))).toEqual([opsRunbook.id]);
    expect(ids(await listEntries(ctx, "?tag=deploy&tag=deploy")).toSorted()).toEqual(
      [both.id, deployOnly.id].toSorted(),
    );

    expect(ids(await listEntries(ctx, "?q=rollback&tag=ops"))).toEqual([both.id]);
    expect(ids(await listEntries(ctx, "?q=rollback&tag=deploy"))).toEqual([both.id]);
    expect(await listEntries(ctx, "?q=rollback&tag=runbook")).toEqual([]);
    expect(ids(await listEntries(ctx, "?q=rollback")).toSorted()).toEqual([both.id]);

    const invalidTag = await api(ctx, `/api/projects/${ctx.f.projectId}/knowledge?tag=Bad`, {
      cookie: ctx.cookie,
    });
    await expectProblem(invalidTag, 400, "validation_failed");

    const deleted = await api(ctx, `/api/knowledge/${deployOnly.id}`, {
      method: "DELETE",
      cookie: ctx.cookie,
    });
    expect(deleted.status).toBe(204);

    expect(ids(await listEntries(ctx, "?tag=deploy"))).toEqual([both.id]);
    expect(await listEntries(ctx, "?q=checklist")).toEqual([]);
    expect(ids(await listEntries(ctx, "?q=deploy")).toSorted()).toEqual([both.id]);
    expect(ids(await listEntries(ctx, "?tag=deploy&tag=ops"))).toEqual([both.id]);
    expect(ids(await listEntries(ctx)).toSorted()).toEqual(
      [both.id, opsRunbook.id, untagged.id].toSorted(),
    );

    const trash = await api(ctx, `/api/projects/${ctx.f.projectId}/knowledge/trash`, {
      cookie: ctx.cookie,
    });
    expect(trash.status).toBe(200);
    expect(ids(KnowledgeEntriesResponse.parse(await trash.json()))).toEqual([deployOnly.id]);

    const mcpTags = await mcpEntries(ctx.mcp("list_knowledge"), {
      projectId: ctx.f.projectId,
      tags: ["deploy", "ops"],
    });
    expect(ids(mcpTags)).toEqual([both.id]);

    const mcpAlias = await mcpEntries(ctx.mcp("list_knowledge"), {
      projectId: ctx.f.projectId,
      tag: ["deploy"],
    });
    expect(ids(mcpAlias)).toEqual([both.id]);

    const mcpSearch = await mcpEntries(ctx.mcp("list_knowledge"), {
      projectId: ctx.f.projectId,
      q: "rollback",
      tags: ["deploy"],
    });
    expect(ids(mcpSearch)).toEqual([both.id]);

    const mcpTrashed = await mcpEntries(ctx.mcp("list_knowledge"), {
      projectId: ctx.f.projectId,
      q: "checklist",
    });
    expect(mcpTrashed).toEqual([]);
  });
});
