import { randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  Problem,
  WorkspaceSearchResponse,
  type IssueStatus,
  type ProjectAccessLevel,
} from "@orrery/contract";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agentApiKeys,
  agents,
  browserSessions,
  humans,
  issues,
  knowledgeEntries,
  projectAccessGrants,
  projects,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import { createDb, type Database } from "../../platform/db.ts";
import { createApp } from "../../platform/http.ts";
import { createLogger } from "../../platform/log.ts";
import { migrate } from "../../platform/migrate.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { createAccountsFeature } from "../accounts/index.ts";
import { projectAccessAtLeast, projectAccessCeilingInTransaction } from "../projects/index.ts";
import { createSearchFeature } from "./index.ts";

const PUBLIC_URL = "http://orrery.test";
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
    await tx.execute(sql`delete from agent_key_events`);
    await tx.execute(sql`delete from agent_api_key_projects`);
    await tx.execute(sql`delete from agent_api_keys`);
    await tx.execute(sql`delete from project_activity`);
    await tx.execute(sql`delete from knowledge_entries`);
    await tx.execute(sql`delete from issues`);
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
  ownerId: string;
  memberId: string;
  outsiderId: string;
  workspaceId: string;
  otherWorkspaceId: string;
  ownerCookie: string;
  memberCookie: string;
  outsiderCookie: string;
  pRead: string;
  pContribute: string;
  pUngranted: string;
  pTrashed: string;
  pOtherWorkspace: string;
  issueOj68: string;
  issueOj7: string;
  issueApollo: string;
  issueUngranted: string;
  issueTrashed: string;
  issueTrashedProject: string;
  issueOtherWorkspace: string;
  knowledgeTitle: string;
  knowledgeExtra: string;
  knowledgeFtsBody: string;
  knowledgeTitleRank: string;
  knowledgeUngranted: string;
  knowledgeTrashed: string;
  knowledgeTrashedProject: string;
  knowledgeOtherWorkspace: string;
  agentLive: string;
  agentMember: string;
  agentDeleted: string;
  agentRevoked: string;
  agentExpired: string;
  agentElsewhere: string;
  agentNoKey: string;
  agentOutsider: string;
};

async function insertHuman(): Promise<string> {
  const id = randomUUID();
  await database.db.insert(humans).values({ id, email: `${id}@example.com`, passwordHash: "x" });
  return id;
}

async function insertWorkspace(
  kind: "personal" | "shared",
  name: string,
  personalOwnerHumanId: string | null,
): Promise<string> {
  const id = randomUUID();
  await database.db.insert(workspaces).values({ id, kind, name, personalOwnerHumanId });
  return id;
}

async function insertSharedWorkspace(name: string, ownerId: string): Promise<string> {
  const id = randomUUID();
  await database.db.transaction(async (tx) => {
    await tx.insert(workspaces).values({ id, kind: "shared", name, personalOwnerHumanId: null });
    await tx
      .insert(workspaceMemberships)
      .values({ id: randomUUID(), workspaceId: id, humanId: ownerId, isOwner: true });
  });
  return id;
}

async function insertMembership(
  workspaceId: string,
  humanId: string,
  isOwner: boolean,
): Promise<void> {
  await database.db
    .insert(workspaceMemberships)
    .values({ id: randomUUID(), workspaceId, humanId, isOwner });
}

async function insertProject(input: {
  workspaceId: string;
  name: string;
  key: string;
  description?: string;
  createdByHumanId: string;
  deletedByHumanId?: string;
}): Promise<string> {
  const id = randomUUID();
  await database.db.insert(projects).values({
    id,
    workspaceId: input.workspaceId,
    name: input.name,
    key: input.key,
    description: input.description ?? "",
    createdByHumanId: input.createdByHumanId,
    ...(input.deletedByHumanId === undefined
      ? {}
      : {
          deletedAt: sql`statement_timestamp()`,
          deletedByHumanId: input.deletedByHumanId,
        }),
  });
  return id;
}

async function grantProject(
  projectId: string,
  humanId: string,
  level: ProjectAccessLevel,
  grantedByHumanId: string,
): Promise<void> {
  await database.db.insert(projectAccessGrants).values({
    id: randomUUID(),
    projectId,
    humanId,
    level,
    grantedByHumanId,
  });
}

async function insertIssue(input: {
  projectId: string;
  number: number;
  title: string;
  authorId: string;
  status?: IssueStatus;
  deletedByHumanId?: string;
}): Promise<string> {
  const id = randomUUID();
  await database.db.insert(issues).values({
    id,
    projectId: input.projectId,
    number: input.number,
    title: input.title,
    status: input.status ?? "todo",
    priority: "none",
    sortOrder: input.number * 1000,
    createdByHumanId: input.authorId,
    updatedByHumanId: input.authorId,
    ...(input.deletedByHumanId === undefined
      ? {}
      : {
          deletedAt: sql`statement_timestamp()`,
          deletedByHumanId: input.deletedByHumanId,
        }),
  });
  return id;
}

async function insertKnowledge(input: {
  projectId: string;
  title: string;
  body?: string;
  tags?: string[];
  authorId: string;
  deletedByHumanId?: string;
}): Promise<string> {
  const id = randomUUID();
  await database.db.insert(knowledgeEntries).values({
    id,
    projectId: input.projectId,
    title: input.title,
    body: input.body ?? "",
    tags: input.tags ?? [],
    createdByHumanId: input.authorId,
    updatedByHumanId: input.authorId,
    ...(input.deletedByHumanId === undefined
      ? {}
      : {
          deletedAt: sql`statement_timestamp()`,
          deletedByHumanId: input.deletedByHumanId,
        }),
  });
  return id;
}

async function insertAgent(input: {
  humanId: string;
  name: string;
  deleted?: boolean;
}): Promise<string> {
  const id = randomUUID();
  await database.db.insert(agents).values({
    id,
    humanId: input.humanId,
    name: input.name,
    ...(input.deleted ? { deletedAt: sql`statement_timestamp()` } : {}),
  });
  return id;
}

async function insertKey(
  agentId: string,
  workspaceId: string,
  humanId: string,
  state: "live" | "revoked" | "expired" = "live",
): Promise<void> {
  await database.db.insert(agentApiKeys).values({
    id: randomUUID(),
    agentId,
    workspaceId,
    createdByHumanId: humanId,
    validity: state === "live" ? "never" : "90",
    tokenHash: randomUUID(),
    ...(state === "live"
      ? { expiresAt: null }
      : state === "revoked"
        ? {
            expiresAt: sql`statement_timestamp() + interval '30 days'`,
            revokedAt: sql`statement_timestamp()`,
            revokedByHumanId: humanId,
          }
        : { expiresAt: sql`statement_timestamp() - interval '1 day'` }),
  });
}

async function sessionFor(humanId: string): Promise<string> {
  const token = randomUUID();
  await database.db.insert(browserSessions).values({
    id: randomUUID(),
    humanId,
    tokenHash: tokenHash(token),
    expiresAt: sql`statement_timestamp() + interval '1 hour'`,
  });
  return `orrery_session=${token}`;
}

async function harness(): Promise<{
  f: Fixture;
  app: ReturnType<typeof createApp>;
}> {
  const ownerId = await insertHuman();
  const memberId = await insertHuman();
  const outsiderId = await insertHuman();

  const workspaceId = await insertSharedWorkspace("Search Workspace", ownerId);
  await insertMembership(workspaceId, memberId, false);

  const otherWorkspaceId = await insertSharedWorkspace("Other Workspace", ownerId);

  const pRead = await insertProject({
    workspaceId,
    name: "Orrery Core",
    key: "OJ",
    description: "Core tracker",
    createdByHumanId: ownerId,
  });
  await grantProject(pRead, memberId, "read", ownerId);

  const pContribute = await insertProject({
    workspaceId,
    name: "Apollo Ops",
    key: "APO",
    description: "Orrery deployment operations",
    createdByHumanId: ownerId,
  });
  await grantProject(pContribute, memberId, "contribute", ownerId);

  const pUngranted = await insertProject({
    workspaceId,
    name: "Secret Vault",
    key: "SEC",
    description: "Orrery hidden",
    createdByHumanId: ownerId,
  });

  const pTrashed = await insertProject({
    workspaceId,
    name: "Trashed Orrery",
    key: "TRS",
    description: "Orrery trash",
    createdByHumanId: ownerId,
    deletedByHumanId: ownerId,
  });
  await grantProject(pTrashed, memberId, "read", ownerId);

  const pOtherWorkspace = await insertProject({
    workspaceId: otherWorkspaceId,
    name: "Other Orrery",
    key: "OTH",
    description: "Orrery elsewhere",
    createdByHumanId: ownerId,
  });

  const issueOj68 = await insertIssue({
    projectId: pRead,
    number: 68,
    title: "Orrery search ranking",
    authorId: ownerId,
  });
  const issueOj7 = await insertIssue({
    projectId: pRead,
    number: 7,
    title: "Orrery odds and ends",
    authorId: ownerId,
  });
  const issueApollo = await insertIssue({
    projectId: pContribute,
    number: 3,
    title: "Orrery migration",
    authorId: ownerId,
    status: "backlog",
  });
  const issueUngranted = await insertIssue({
    projectId: pUngranted,
    number: 1,
    title: "Orrery secret issue",
    authorId: ownerId,
  });
  const issueTrashed = await insertIssue({
    projectId: pRead,
    number: 9,
    title: "Orrery trashed issue",
    authorId: ownerId,
    deletedByHumanId: ownerId,
  });
  const issueTrashedProject = await insertIssue({
    projectId: pTrashed,
    number: 1,
    title: "Orrery trashed project issue",
    authorId: ownerId,
  });
  const issueOtherWorkspace = await insertIssue({
    projectId: pOtherWorkspace,
    number: 1,
    title: "Orrery elsewhere issue",
    authorId: ownerId,
  });

  const knowledgeTitle = await insertKnowledge({
    projectId: pRead,
    title: "Orrery runbook",
    body: "Deployment steps",
    tags: ["deploy"],
    authorId: ownerId,
  });
  const knowledgeExtra = await insertKnowledge({
    projectId: pRead,
    title: "Orrery checklist",
    body: "Daily checks",
    authorId: ownerId,
  });
  const knowledgeFtsBody = await insertKnowledge({
    projectId: pRead,
    title: "Weekly notes",
    body: "The falkor engine powers indexing",
    tags: ["notes"],
    authorId: ownerId,
  });
  const knowledgeTitleRank = await insertKnowledge({
    projectId: pContribute,
    title: "Falkor overview",
    body: "General operational notes",
    tags: ["falkor"],
    authorId: ownerId,
  });
  const knowledgeUngranted = await insertKnowledge({
    projectId: pUngranted,
    title: "Orrery secret knowledge",
    body: "falkor secret",
    authorId: ownerId,
  });
  const knowledgeTrashed = await insertKnowledge({
    projectId: pRead,
    title: "Orrery trashed knowledge",
    body: "falkor trashed",
    authorId: ownerId,
    deletedByHumanId: ownerId,
  });
  const knowledgeTrashedProject = await insertKnowledge({
    projectId: pTrashed,
    title: "Orrery trashed project knowledge",
    body: "falkor trashed project",
    authorId: ownerId,
  });
  const knowledgeOtherWorkspace = await insertKnowledge({
    projectId: pOtherWorkspace,
    title: "Orrery elsewhere knowledge",
    body: "falkor elsewhere",
    authorId: ownerId,
  });

  const agentLive = await insertAgent({ humanId: ownerId, name: "Orrery builder" });
  await insertKey(agentLive, workspaceId, ownerId);
  const agentMember = await insertAgent({ humanId: memberId, name: "Orrery reviewer" });
  await insertKey(agentMember, workspaceId, memberId);
  const agentDeleted = await insertAgent({
    humanId: ownerId,
    name: "Orrery deleted",
    deleted: true,
  });
  await insertKey(agentDeleted, workspaceId, ownerId);
  const agentRevoked = await insertAgent({ humanId: ownerId, name: "Orrery revoked" });
  await insertKey(agentRevoked, workspaceId, ownerId, "revoked");
  const agentExpired = await insertAgent({ humanId: ownerId, name: "Orrery expired" });
  await insertKey(agentExpired, workspaceId, ownerId, "expired");
  const agentElsewhere = await insertAgent({ humanId: ownerId, name: "Orrery elsewhere" });
  await insertKey(agentElsewhere, otherWorkspaceId, ownerId);
  const agentNoKey = await insertAgent({ humanId: ownerId, name: "Orrery no key" });
  const agentOutsider = await insertAgent({ humanId: outsiderId, name: "Orrery outsider" });
  await insertKey(agentOutsider, workspaceId, outsiderId);

  const accounts = createAccountsFeature({
    db: database.db,
    setupSecret: "s",
    publicUrl: PUBLIC_URL,
  });
  const search = createSearchFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    projectAccessCeiling: (tx, wsId, humanId, projectIds) =>
      projectAccessCeilingInTransaction(tx, wsId, humanId, projectIds),
    projectAccessAtLeast,
  });
  const app = createApp({
    features: [accounts, search],
    publicUrl: PUBLIC_URL,
    log: silentLogger,
  });

  return {
    f: {
      ownerId,
      memberId,
      outsiderId,
      workspaceId,
      otherWorkspaceId,
      ownerCookie: await sessionFor(ownerId),
      memberCookie: await sessionFor(memberId),
      outsiderCookie: await sessionFor(outsiderId),
      pRead,
      pContribute,
      pUngranted,
      pTrashed,
      pOtherWorkspace,
      issueOj68,
      issueOj7,
      issueApollo,
      issueUngranted,
      issueTrashed,
      issueTrashedProject,
      issueOtherWorkspace,
      knowledgeTitle,
      knowledgeExtra,
      knowledgeFtsBody,
      knowledgeTitleRank,
      knowledgeUngranted,
      knowledgeTrashed,
      knowledgeTrashedProject,
      knowledgeOtherWorkspace,
      agentLive,
      agentMember,
      agentDeleted,
      agentRevoked,
      agentExpired,
      agentElsewhere,
      agentNoKey,
      agentOutsider,
    },
    app,
  };
}

async function request(
  app: ReturnType<typeof createApp>,
  path: string,
  options: { cookie?: string; bearer?: string } = {},
): Promise<Response> {
  const headers = new Headers();
  if (options.cookie !== undefined) headers.set("cookie", options.cookie);
  if (options.bearer !== undefined) headers.set("authorization", `Bearer ${options.bearer}`);
  return await app.request(path, { headers });
}

async function expectProblem(
  response: Response | Promise<Response>,
  status: number,
  code: string,
): Promise<void> {
  const resolved = await response;
  expect(resolved.status).toBe(status);
  expect(resolved.headers.get("content-type")).toBe("application/problem+json");
  expect(Problem.parse(await resolved.json())).toMatchObject({ status, code });
}

async function searchFor(
  app: ReturnType<typeof createApp>,
  workspaceId: string,
  cookie: string,
  q: string,
  limit?: number,
): Promise<WorkspaceSearchResponse> {
  const params = new URLSearchParams({ q });
  if (limit !== undefined) params.set("limit", String(limit));
  const response = await request(
    app,
    `/api/workspaces/${workspaceId}/search?${params.toString()}`,
    {
      cookie,
    },
  );
  expect(response.status).toBe(200);
  return WorkspaceSearchResponse.parse(await response.json());
}

const sorted = (values: readonly string[]) => [...values].toSorted();

describe("workspace search", () => {
  it("returns categorized matches across readable projects, issues, knowledge, and agents", async () => {
    const { f, app } = await harness();
    const body = await searchFor(app, f.workspaceId, f.memberCookie, "orrery");

    expect(sorted(body.projects.map((project) => project.id))).toEqual(
      sorted([f.pRead, f.pContribute]),
    );
    expect(sorted(body.issues.map((issue) => issue.id))).toEqual(
      sorted([f.issueOj68, f.issueOj7, f.issueApollo]),
    );
    expect(sorted(body.knowledge.map((entry) => entry.id))).toEqual(
      sorted([f.knowledgeTitle, f.knowledgeExtra]),
    );
    expect(sorted(body.agents.map((agent) => agent.id))).toEqual(
      sorted([f.agentLive, f.agentMember]),
    );

    expect(body.projects.find((project) => project.id === f.pRead)).toMatchObject({
      workspaceId: f.workspaceId,
      name: "Orrery Core",
      key: "OJ",
      description: "Core tracker",
      accessLevel: "read",
    });
    expect(body.issues.find((issue) => issue.id === f.issueOj68)).toMatchObject({
      projectId: f.pRead,
      projectKey: "OJ",
      projectName: "Orrery Core",
      number: 68,
      identifier: "OJ-68",
      title: "Orrery search ranking",
      status: "todo",
      priority: "none",
    });
    expect(body.knowledge.find((entry) => entry.id === f.knowledgeTitle)).toMatchObject({
      projectId: f.pRead,
      projectKey: "OJ",
      projectName: "Orrery Core",
      title: "Orrery runbook",
      body: "Deployment steps",
      tags: ["deploy"],
    });
    expect(body.agents.find((agent) => agent.id === f.agentLive)).toEqual({
      id: f.agentLive,
      humanId: f.ownerId,
      name: "Orrery builder",
    });
  });

  it("strictly excludes ungranted, trashed, foreign-workspace, and deleted items", async () => {
    const { f, app } = await harness();
    const body = await searchFor(app, f.workspaceId, f.memberCookie, "orrery");

    const projectIds = body.projects.map((project) => project.id);
    expect(projectIds).not.toContain(f.pUngranted);
    expect(projectIds).not.toContain(f.pTrashed);
    expect(projectIds).not.toContain(f.pOtherWorkspace);

    const issueIds = body.issues.map((issue) => issue.id);
    expect(issueIds).not.toContain(f.issueUngranted);
    expect(issueIds).not.toContain(f.issueTrashed);
    expect(issueIds).not.toContain(f.issueTrashedProject);
    expect(issueIds).not.toContain(f.issueOtherWorkspace);

    const knowledgeIds = body.knowledge.map((entry) => entry.id);
    expect(knowledgeIds).not.toContain(f.knowledgeUngranted);
    expect(knowledgeIds).not.toContain(f.knowledgeTrashed);
    expect(knowledgeIds).not.toContain(f.knowledgeTrashedProject);
    expect(knowledgeIds).not.toContain(f.knowledgeOtherWorkspace);

    const agentIds = body.agents.map((agent) => agent.id);
    expect(agentIds).not.toContain(f.agentDeleted);
    expect(agentIds).not.toContain(f.agentRevoked);
    expect(agentIds).not.toContain(f.agentExpired);
    expect(agentIds).not.toContain(f.agentElsewhere);
    expect(agentIds).not.toContain(f.agentNoKey);
    expect(agentIds).not.toContain(f.agentOutsider);

    const secret = await searchFor(app, f.workspaceId, f.memberCookie, "falkor");
    expect(secret.knowledge.map((entry) => entry.id)).toEqual([
      f.knowledgeTitleRank,
      f.knowledgeFtsBody,
    ]);
  });

  it("matches issue identifiers case-insensitively, including partial identifiers", async () => {
    const { f, app } = await harness();

    const lower = await searchFor(app, f.workspaceId, f.memberCookie, "oj-68");
    const upper = await searchFor(app, f.workspaceId, f.memberCookie, "OJ-68");
    const partial = await searchFor(app, f.workspaceId, f.memberCookie, "oJ-6");

    expect(lower.issues.map((issue) => issue.id)).toEqual([f.issueOj68]);
    expect(upper.issues.map((issue) => issue.id)).toEqual([f.issueOj68]);
    expect(partial.issues.map((issue) => issue.id)).toEqual([f.issueOj68]);
    expect(lower.issues[0]?.identifier).toBe("OJ-68");
  });

  it("matches knowledge entries by title and Postgres full-text search, ranked by relevance", async () => {
    const { f, app } = await harness();

    const bodyMatch = await searchFor(app, f.workspaceId, f.memberCookie, "falkor");
    expect(bodyMatch.knowledge.map((entry) => entry.id)).toEqual([
      f.knowledgeTitleRank,
      f.knowledgeFtsBody,
    ]);
    expect(bodyMatch.knowledge.map((entry) => entry.title)).toEqual([
      "Falkor overview",
      "Weekly notes",
    ]);

    const titleSubstring = await searchFor(app, f.workspaceId, f.memberCookie, "runb");
    expect(titleSubstring.knowledge.map((entry) => entry.id)).toEqual([f.knowledgeTitle]);
  });

  it("rejects empty or whitespace-only q and invalid limits with RFC 9457 Problem Details", async () => {
    const { f, app } = await harness();
    const base = `/api/workspaces/${f.workspaceId}/search`;

    await expectProblem(
      await request(app, base, { cookie: f.memberCookie }),
      400,
      "validation_failed",
    );
    await expectProblem(
      await request(app, `${base}?q=`, { cookie: f.memberCookie }),
      400,
      "validation_failed",
    );
    await expectProblem(
      await request(app, `${base}?q=%20%20%20`, { cookie: f.memberCookie }),
      400,
      "validation_failed",
    );
    await expectProblem(
      await request(app, `${base}?q=${"a".repeat(501)}`, { cookie: f.memberCookie }),
      400,
      "validation_failed",
    );
    await expectProblem(
      await request(app, `${base}?q=orrery&limit=0`, { cookie: f.memberCookie }),
      400,
      "validation_failed",
    );
    await expectProblem(
      await request(app, `${base}?q=orrery&limit=51`, { cookie: f.memberCookie }),
      400,
      "validation_failed",
    );
    await expectProblem(
      await request(app, `${base}?q=orrery&limit=abc`, { cookie: f.memberCookie }),
      400,
      "validation_failed",
    );

    const bounded = await searchFor(app, f.workspaceId, f.memberCookie, "orrery", 50);
    expect(bounded.projects.length).toBeGreaterThan(0);
  });

  it("applies the optional limit independently to each category", async () => {
    const { f, app } = await harness();
    const body = await searchFor(app, f.workspaceId, f.memberCookie, "orrery", 1);

    expect(body.projects).toHaveLength(1);
    expect(body.issues).toHaveLength(1);
    expect(body.knowledge).toHaveLength(1);
    expect(body.agents).toHaveLength(1);
  });

  it("refuses anonymous, agent-key, foreign, missing, and suspended callers", async () => {
    const { f, app } = await harness();
    const base = `/api/workspaces/${f.workspaceId}/search?q=orrery`;

    const anonymous = await request(app, base);
    expect(anonymous.status).toBe(401);
    await expectProblem(anonymous, 401, "not_signed_in");
    await expectProblem(
      await request(app, base, { bearer: "orr_ak_not_a_cookie" }),
      401,
      "not_signed_in",
    );
    await expectProblem(
      await request(app, base, { cookie: f.outsiderCookie }),
      404,
      "workspace_not_found",
    );
    await expectProblem(
      await request(app, `/api/workspaces/${randomUUID()}/search?q=orrery`, {
        cookie: f.memberCookie,
      }),
      404,
      "workspace_not_found",
    );

    await database.db
      .update(workspaceMemberships)
      .set({ suspendedAt: sql`statement_timestamp()` })
      .where(
        and(
          eq(workspaceMemberships.workspaceId, f.workspaceId),
          eq(workspaceMemberships.humanId, f.memberId),
        ),
      );
    await expectProblem(
      await request(app, base, { cookie: f.memberCookie }),
      404,
      "workspace_not_found",
    );
  });

  it("searches a personal workspace for its owner and hides it from others", async () => {
    const { f, app } = await harness();
    const personalId = await insertWorkspace("personal", "Personal Search", f.ownerId);
    const personalProject = await insertProject({
      workspaceId: personalId,
      name: "Owner Orrery",
      key: "OWN",
      description: "Personal project",
      createdByHumanId: f.ownerId,
    });
    const personalIssue = await insertIssue({
      projectId: personalProject,
      number: 1,
      title: "Orrery personal issue",
      authorId: f.ownerId,
    });
    const personalKnowledge = await insertKnowledge({
      projectId: personalProject,
      title: "Orrery personal note",
      body: "Private notes",
      authorId: f.ownerId,
    });

    const body = await searchFor(app, personalId, f.ownerCookie, "orrery");
    expect(body.projects.map((project) => project.id)).toEqual([personalProject]);
    expect(body.issues.map((issue) => issue.id)).toEqual([personalIssue]);
    expect(body.knowledge.map((entry) => entry.id)).toEqual([personalKnowledge]);

    await expectProblem(
      await request(app, `/api/workspaces/${personalId}/search?q=orrery`, {
        cookie: f.memberCookie,
      }),
      404,
      "workspace_not_found",
    );
  });

  it("still returns live workspace agents when a member has zero readable projects", async () => {
    const { f, app } = await harness();
    const zeroAccessMemberId = await insertHuman();
    await insertMembership(f.workspaceId, zeroAccessMemberId, false);
    const zeroAccessCookie = await sessionFor(zeroAccessMemberId);
    const liveAgent = await insertAgent({
      humanId: f.ownerId,
      name: "Orrery Zero Access Agent",
    });
    await insertKey(liveAgent, f.workspaceId, f.ownerId);

    const body = await searchFor(app, f.workspaceId, zeroAccessCookie, "zero access");
    expect(body.projects).toEqual([]);
    expect(body.issues).toEqual([]);
    expect(body.knowledge).toEqual([]);
    expect(body.agents.map((agent) => agent.id)).toEqual([liveAgent]);
  });
});
