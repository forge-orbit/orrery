import { createHash, randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { ProjectAccessLevel, PurgeResult, WorkspaceKind, projectTools } from "@orrery/contract";
import type { AgentIdentity } from "@orrery/contract";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import {
  attachmentReferences,
  attachments,
  browserSessions,
  humans,
  issueComments,
  issueLabels,
  issueLinks,
  issueRequirementsRevisions,
  issueReviewVisits,
  issues,
  knowledgeEntries,
  projectAccessGrants,
  projectLabels,
  projects,
  runnerDispatches,
  storedObjects,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import { createDb, type Database } from "../../platform/db.ts";
import { createApp } from "../../platform/http.ts";
import { createLogger } from "../../platform/log.ts";
import { migrate } from "../../platform/migrate.ts";
import type { ObjectMeta, ObjectStore, StoredObject } from "../../platform/storage.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { createAccountsFeature } from "../accounts/index.ts";
import { createAttachmentsFeature, type AttachmentSeams } from "../attachments/index.ts";
import { createProjectsFeature, projectAccessAtLeast } from "./index.ts";
import { ProjectsError, type WorkActor } from "./service.ts";

const silentLogger = createLogger("error");

function objectMetadata(key: string, data: Uint8Array): ObjectMeta {
  return {
    key,
    byteSize: data.byteLength,
    sha256: createHash("sha256").update(data).digest("hex"),
  };
}

function memoryObjectStore() {
  const blobs = new Map<string, Buffer>();
  const store: ObjectStore = {
    async put(key, data) {
      const bytes = Buffer.from(data);
      blobs.set(key, bytes);
      return objectMetadata(key, bytes);
    },
    async get(key): Promise<StoredObject | null> {
      const data = blobs.get(key);
      return data === undefined ? null : { data: Buffer.from(data) };
    },
    async head(key) {
      const data = blobs.get(key);
      return data === undefined ? null : objectMetadata(key, data);
    },
    async delete(key) {
      return blobs.delete(key);
    },
    async checkHealth() {
      return { ok: true };
    },
  };
  return { blobs, store };
}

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
    await tx.execute(sql`delete from notifications`);
    await tx.execute(sql`delete from workspace_invitation_grants`);
    await tx.execute(sql`delete from workspace_invitations`);
    await tx.execute(sql`delete from agent_api_key_projects`);
    await tx.execute(sql`delete from webhook_projects`);
    await tx.execute(sql`delete from dispatch_tokens`);
    await tx.execute(sql`delete from project_activity`);
    await tx.execute(sql`delete from project_access_events`);
    await tx.execute(sql`delete from work_session_activities`);
    await tx.execute(sql`delete from questions`);
    await tx.execute(sql`delete from runner_dispatches`);
    await tx.execute(sql`delete from project_transfer_authorizations`);
    await tx.execute(sql`update work_sessions set stream_object_id = null`);
    await tx.execute(sql`delete from work_sessions`);
    await tx.execute(sql`delete from runs`);
    await tx.execute(sql`delete from runners`);
    await tx.execute(sql`delete from runner_hosts`);
    await tx.execute(sql`delete from agent_api_keys`);
    await tx.execute(sql`delete from agents`);
    await tx.execute(sql`delete from attachment_references`);
    await tx.execute(sql`delete from attachments`);
    await tx.execute(sql`delete from stored_objects`);
    await tx.execute(sql`delete from issue_dependencies`);
    await tx.execute(sql`delete from issue_labels`);
    await tx.execute(sql`delete from issue_links`);
    await tx.execute(sql`delete from issue_comments`);
    await tx.execute(sql`delete from issues`);
    await tx.execute(sql`delete from knowledge_entries`);
    await tx.execute(sql`delete from project_labels`);
    await tx.execute(sql`delete from project_access_grants`);
    await tx.execute(sql`delete from workspace_events`);
    await tx.execute(sql`delete from webhooks`);
    await tx.execute(sql`delete from projects`);
    await tx.execute(sql`delete from workspace_memberships`);
    await tx.execute(sql`delete from workspaces`);
    await tx.execute(sql`delete from browser_sessions`);
    await tx.execute(sql`delete from humans`);
  });
});

type Fixture = {
  ownerHumanId: string;
  managerHumanId: string;
  contributorHumanId: string;
  readerHumanId: string;
  outsiderHumanId: string;
  foreignHumanId: string;
  workspaceId: string;
  projectId: string;
  secondProjectId: string;
  foreignWorkspaceId: string;
  foreignProjectId: string;
};

async function seed(): Promise<Fixture> {
  const ownerHumanId = randomUUID();
  const managerHumanId = randomUUID();
  const contributorHumanId = randomUUID();
  const readerHumanId = randomUUID();
  const outsiderHumanId = randomUUID();
  const foreignHumanId = randomUUID();
  await database.db
    .insert(humans)
    .values(
      [
        ownerHumanId,
        managerHumanId,
        contributorHumanId,
        readerHumanId,
        outsiderHumanId,
        foreignHumanId,
      ].map((id) => ({ id, email: `${id}@example.com`, passwordHash: "x" })),
    );
  const workspaceId = randomUUID();
  const foreignWorkspaceId = randomUUID();
  await database.db.transaction(async (tx) => {
    await tx.insert(workspaces).values([
      {
        id: workspaceId,
        kind: WorkspaceKind.enum.shared,
        name: "Team",
        personalOwnerHumanId: null,
      },
      {
        id: foreignWorkspaceId,
        kind: WorkspaceKind.enum.shared,
        name: "Foreign",
        personalOwnerHumanId: null,
      },
    ]);
    await tx.insert(workspaceMemberships).values([
      { id: randomUUID(), workspaceId, humanId: ownerHumanId, isOwner: true },
      { id: randomUUID(), workspaceId, humanId: managerHumanId, isOwner: false },
      { id: randomUUID(), workspaceId, humanId: contributorHumanId, isOwner: false },
      { id: randomUUID(), workspaceId, humanId: readerHumanId, isOwner: false },
      {
        id: randomUUID(),
        workspaceId: foreignWorkspaceId,
        humanId: foreignHumanId,
        isOwner: true,
      },
    ]);
  });
  const projectId = randomUUID();
  const secondProjectId = randomUUID();
  const foreignProjectId = randomUUID();
  await database.db.insert(projects).values([
    {
      id: projectId,
      workspaceId,
      name: "Trash project",
      description: "do not leak",
      key: "TRH",
      createdByHumanId: ownerHumanId,
    },
    {
      id: secondProjectId,
      workspaceId,
      name: "Survivor project",
      description: "keep",
      key: "SUR",
      createdByHumanId: ownerHumanId,
    },
    {
      id: foreignProjectId,
      workspaceId: foreignWorkspaceId,
      name: "Foreign project",
      description: "hidden",
      key: "FOR",
      createdByHumanId: foreignHumanId,
    },
  ]);
  await database.db.insert(projectAccessGrants).values([
    {
      id: randomUUID(),
      projectId,
      humanId: managerHumanId,
      level: ProjectAccessLevel.enum.manage,
      grantedByHumanId: ownerHumanId,
    },
    {
      id: randomUUID(),
      projectId,
      humanId: contributorHumanId,
      level: ProjectAccessLevel.enum.contribute,
      grantedByHumanId: ownerHumanId,
    },
    {
      id: randomUUID(),
      projectId,
      humanId: readerHumanId,
      level: ProjectAccessLevel.enum.read,
      grantedByHumanId: ownerHumanId,
    },
  ]);
  return {
    ownerHumanId,
    managerHumanId,
    contributorHumanId,
    readerHumanId,
    outsiderHumanId,
    foreignHumanId,
    workspaceId,
    projectId,
    secondProjectId,
    foreignWorkspaceId,
    foreignProjectId,
  };
}

function humanActor(humanId: string): WorkActor {
  return {
    kind: "human",
    account: {
      humanId,
      email: `${humanId}@example.com`,
      isSystemAdministrator: false,
      emailVerifiedAt: null,
    },
  };
}

function agentIdentity(f: Fixture, level = ProjectAccessLevel.enum.manage): AgentIdentity {
  return {
    agentId: randomUUID(),
    name: "Worker",
    humanId: f.ownerHumanId,
    keyId: randomUUID(),
    workspaceId: f.workspaceId,
    validity: "never",
    projects: [{ projectId: f.projectId, projectName: "Trash project", level }],
  };
}

function agentActor(f: Fixture): WorkActor {
  return { kind: "agent", identity: agentIdentity(f) };
}

function makeService(attachmentSeams?: AttachmentSeams) {
  return createProjectsFeature({
    db: database.db,
    sessionReader: async () => null,
    agentAuthenticator: async () => null,
    sessionGate: async () => true,
    issueSessionGate: async () => false,
    ...(attachmentSeams === undefined ? {} : { attachmentSeams }),
  }).service;
}

function makeAttachments() {
  const { blobs, store } = memoryObjectStore();
  const attached = createAttachmentsFeature({
    db: database.db,
    store,
    maxAttachmentBytes: 1024 * 1024,
    sessionReader: async () => null,
    authenticate: async () => null,
    projectAccessCeiling: async () => new Map(),
    projectAccessAtLeast,
    agentProjectAccess: async () => null,
    log: silentLogger,
  });
  const seams: AttachmentSeams = {
    syncReferences: (tx, input) => attached.service.syncReferences(tx, input),
    listMetadata: (tx, holders) => attached.service.listMetadata(tx, holders),
    purgeForTrash: (tx, holders, projectIds) =>
      attached.service.purgeForTrash(tx, holders, projectIds),
  };
  return { seams, store, blobs };
}

async function insertAttachment(
  f: Fixture,
  store: ObjectStore,
  projectId = f.projectId,
  holder?: { holderType: "issue" | "comment" | "knowledge"; holderId: string },
) {
  const objectId = randomUUID();
  const key = `attachments/${projectId}/${objectId}.bin`;
  const bytes = Buffer.from(`secret attachment ${objectId}`);
  const meta = await store.put(key, bytes, "application/octet-stream");
  await database.db.insert(storedObjects).values({
    id: objectId,
    key,
    status: "active",
    contentType: "application/octet-stream",
    byteSize: meta.byteSize,
    sha256: meta.sha256,
  });
  const attachmentId = randomUUID();
  await database.db.insert(attachments).values({
    id: attachmentId,
    projectId,
    objectId,
    filename: "secret.bin",
    contentType: "application/octet-stream",
    byteSize: bytes.byteLength,
    uploadedByHumanId: f.ownerHumanId,
    unreferencedAt: null,
  });
  if (holder !== undefined) {
    await database.db.insert(attachmentReferences).values({
      id: randomUUID(),
      attachmentId,
      ...holder,
    });
  }
  return { attachmentId, objectId };
}

async function kindOf(promise: Promise<unknown>): Promise<string | undefined> {
  return promise.then(
    () => undefined,
    (error: unknown) => (error instanceof ProjectsError ? error.kind : undefined),
  );
}

function first<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("expected a row");
  return row;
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

async function makeApp(identity: AgentIdentity) {
  const accounts = createAccountsFeature({
    db: database.db,
    setupSecret: "s",
    publicUrl: "http://orrery.test",
  });
  const feature = createProjectsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    agentAuthenticator: async (request) =>
      request.headers.get("authorization") === "Bearer agent-key" ? identity : null,
    sessionGate: async () => true,
    issueSessionGate: async () => false,
  });
  return createApp({
    features: [accounts, feature],
    publicUrl: "http://orrery.test",
    log: silentLogger,
  });
}

async function backdateIssue(issueId: string, days = 31) {
  await database.db.execute(
    sql`update issues set deleted_at = statement_timestamp() - interval '${sql.raw(String(days))} days' where id = ${issueId}`,
  );
}

describe("manual trash purge", () => {
  it("registers no manual purge tool on the agent MCP surface", () => {
    const names = projectTools.map((tool) => tool.name);
    expect(names.some((name) => name.includes("purge"))).toBe(false);
  });

  it("purges a trashed issue only for a human Manage, scrubbing children and attachments", async () => {
    const f = await seed();
    const { seams, store } = makeAttachments();
    const service = makeService(seams);
    const manager = humanActor(f.managerHumanId);
    const contributor = humanActor(f.contributorHumanId);
    const reader = humanActor(f.readerHumanId);
    const outsider = humanActor(f.outsiderHumanId);

    const issue = await service.createIssue(manager, f.projectId, {
      title: "Purge me",
      body: "secret body",
    });
    const child = await service.createIssue(manager, f.projectId, {
      title: "Child",
      parentIssueId: issue.id,
    });
    const comment = await service.createComment(manager, issue.id, { body: "secret comment" });
    await service.addIssueLink(manager, issue.id, {
      url: "https://example.com/secret",
      title: "secret link",
      kind: "doc",
    });
    const attachment = await insertAttachment(f, store, f.projectId, {
      holderType: "comment",
      holderId: comment.id,
    });

    expect(await kindOf(service.purgeIssue(manager, issue.id))).toBe("issue_not_found");
    expect(
      first(await database.db.select().from(issues).where(eq(issues.id, issue.id))).purgedAt,
    ).toBeNull();
    expect(await kindOf(service.purgeIssue(agentActor(f), issue.id))).toBe(
      "insufficient_project_access",
    );
    expect(await kindOf(service.purgeIssue(contributor, issue.id))).toBe(
      "insufficient_project_access",
    );
    expect(await kindOf(service.purgeIssue(reader, issue.id))).toBe("insufficient_project_access");
    expect(await kindOf(service.purgeIssue(outsider, issue.id))).toBe("issue_not_found");
    expect(await kindOf(service.purgeIssue(manager, randomUUID()))).toBe("issue_not_found");

    await service.deleteIssue(manager, issue.id);
    const result = await service.purgeIssue(manager, issue.id);
    expect(result).toEqual({ purgedProjects: 0, purgedIssues: 1, purgedKnowledge: 0 });

    const row = first(await database.db.select().from(issues).where(eq(issues.id, issue.id)));
    expect(row).toMatchObject({ title: "[deleted]", body: "", purgedAt: expect.any(Date) });
    expect(row.number).toBe(issue.number);
    expect(row.deletedAt).not.toBeNull();
    expect(
      first(await database.db.select().from(issues).where(eq(issues.id, child.id))).parentIssueId,
    ).toBeNull();
    expect(
      await database.db.select().from(issueComments).where(eq(issueComments.issueId, issue.id)),
    ).toHaveLength(0);
    expect(
      await database.db.select().from(issueLinks).where(eq(issueLinks.issueId, issue.id)),
    ).toHaveLength(0);
    expect(
      await database.db
        .select()
        .from(attachments)
        .where(eq(attachments.id, attachment.attachmentId)),
    ).toHaveLength(0);
    expect(
      await database.db
        .select()
        .from(attachmentReferences)
        .where(eq(attachmentReferences.holderId, comment.id)),
    ).toHaveLength(0);
    const object = first(
      await database.db
        .select()
        .from(storedObjects)
        .where(eq(storedObjects.id, attachment.objectId)),
    );
    expect(object).toMatchObject({ status: "deleted", deletedAt: expect.any(Date) });

    expect(await kindOf(service.purgeIssue(manager, issue.id))).toBe("issue_purged");
  });

  it("purges a trashed knowledge entry only for a human Manage and releases its attachment", async () => {
    const f = await seed();
    const { seams, store } = makeAttachments();
    const service = makeService(seams);
    const manager = humanActor(f.managerHumanId);
    const contributor = humanActor(f.contributorHumanId);
    const reader = humanActor(f.readerHumanId);
    const outsider = humanActor(f.outsiderHumanId);

    const entry = await service.createKnowledge(manager, f.projectId, {
      title: "Purge me",
      body: "secret body",
      tags: ["secret-tag", "internal"],
    });
    const attachment = await insertAttachment(f, store, f.projectId, {
      holderType: "knowledge",
      holderId: entry.id,
    });

    expect(await kindOf(service.purgeKnowledge(manager, entry.id))).toBe(
      "knowledge_entry_not_found",
    );
    expect(await kindOf(service.purgeKnowledge(agentActor(f), entry.id))).toBe(
      "insufficient_project_access",
    );
    expect(await kindOf(service.purgeKnowledge(contributor, entry.id))).toBe(
      "insufficient_project_access",
    );
    expect(await kindOf(service.purgeKnowledge(reader, entry.id))).toBe(
      "insufficient_project_access",
    );
    expect(await kindOf(service.purgeKnowledge(outsider, entry.id))).toBe(
      "knowledge_entry_not_found",
    );
    expect(await kindOf(service.purgeKnowledge(manager, randomUUID()))).toBe(
      "knowledge_entry_not_found",
    );

    await service.deleteKnowledge(manager, entry.id);
    const result = await service.purgeKnowledge(manager, entry.id);
    expect(result).toEqual({ purgedProjects: 0, purgedIssues: 0, purgedKnowledge: 1 });

    const row = first(
      await database.db.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, entry.id)),
    );
    expect(row).toMatchObject({
      title: "[deleted]",
      body: "",
      tags: [],
      purgedAt: expect.any(Date),
      deletedByHumanId: f.managerHumanId,
    });
    expect(row.deletedAt).not.toBeNull();
    expect(
      await database.db
        .select()
        .from(attachments)
        .where(eq(attachments.id, attachment.attachmentId)),
    ).toHaveLength(0);
    const object = first(
      await database.db
        .select()
        .from(storedObjects)
        .where(eq(storedObjects.id, attachment.objectId)),
    );
    expect(object).toMatchObject({ status: "deleted", deletedAt: expect.any(Date) });

    expect(await kindOf(service.purgeKnowledge(manager, entry.id))).toBe("knowledge_entry_purged");
  });

  it("empties project trash by scope, defaults to all, and refuses non-managers", async () => {
    const f = await seed();
    const service = makeService();
    const manager = humanActor(f.managerHumanId);
    const contributor = humanActor(f.contributorHumanId);
    const reader = humanActor(f.readerHumanId);
    const outsider = humanActor(f.outsiderHumanId);

    const issueA = await service.createIssue(manager, f.projectId, { title: "Issue A" });
    const issueB = await service.createIssue(manager, f.projectId, { title: "Issue B" });
    const liveIssue = await service.createIssue(manager, f.projectId, { title: "Live issue" });
    const entryA = await service.createKnowledge(manager, f.projectId, {
      title: "Entry A",
      body: "secret",
    });
    const entryB = await service.createKnowledge(manager, f.projectId, {
      title: "Entry B",
      body: "secret",
    });
    const liveEntry = await service.createKnowledge(manager, f.projectId, {
      title: "Live entry",
      body: "keep",
    });
    await service.deleteIssue(manager, issueA.id);
    await service.deleteIssue(manager, issueB.id);
    await service.deleteKnowledge(manager, entryA.id);
    await service.deleteKnowledge(manager, entryB.id);

    expect(await kindOf(service.emptyProjectTrash(agentActor(f), f.projectId))).toBe(
      "insufficient_project_access",
    );
    expect(await kindOf(service.emptyProjectTrash(contributor, f.projectId))).toBe(
      "insufficient_project_access",
    );
    expect(await kindOf(service.emptyProjectTrash(reader, f.projectId))).toBe(
      "insufficient_project_access",
    );
    expect(await kindOf(service.emptyProjectTrash(outsider, f.projectId))).toBe(
      "project_not_found",
    );
    expect(await kindOf(service.emptyProjectTrash(manager, randomUUID()))).toBe(
      "project_not_found",
    );

    const issuesOnly = await service.emptyProjectTrash(manager, f.projectId, {
      scope: "issues",
    });
    expect(issuesOnly).toEqual({ purgedProjects: 0, purgedIssues: 2, purgedKnowledge: 0 });
    expect(
      first(
        await database.db.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, entryA.id)),
      ).purgedAt,
    ).toBeNull();

    const knowledgeOnly = await service.emptyProjectTrash(manager, f.projectId, {
      scope: "knowledge",
    });
    expect(knowledgeOnly).toEqual({ purgedProjects: 0, purgedIssues: 0, purgedKnowledge: 2 });

    const issueC = await service.createIssue(manager, f.projectId, { title: "Issue C" });
    const entryC = await service.createKnowledge(manager, f.projectId, {
      title: "Entry C",
      body: "secret",
    });
    await service.deleteIssue(manager, issueC.id);
    await service.deleteKnowledge(manager, entryC.id);
    const defaultAll = await service.emptyProjectTrash(manager, f.projectId);
    expect(defaultAll).toEqual({ purgedProjects: 0, purgedIssues: 1, purgedKnowledge: 1 });

    expect(await kindOf(service.purgeIssue(manager, liveIssue.id))).toBe("issue_not_found");
    expect(
      first(await database.db.select().from(issues).where(eq(issues.id, liveIssue.id))).purgedAt,
    ).toBeNull();
    expect(await kindOf(service.purgeKnowledge(manager, liveEntry.id))).toBe(
      "knowledge_entry_not_found",
    );
    expect(
      first(
        await database.db
          .select()
          .from(knowledgeEntries)
          .where(eq(knowledgeEntries.id, liveEntry.id)),
      ).purgedAt,
    ).toBeNull();
  });

  it("purges a trashed project and empties workspace project trash for owners only", async () => {
    const f = await seed();
    const service = makeService();
    const owner = humanActor(f.ownerHumanId);
    const manager = humanActor(f.managerHumanId);
    const contributor = humanActor(f.contributorHumanId);
    const reader = humanActor(f.readerHumanId);
    const outsider = humanActor(f.outsiderHumanId);

    const issue = await service.createIssue(owner, f.projectId, { title: "Secret issue" });
    const entry = await service.createKnowledge(owner, f.projectId, {
      title: "Secret entry",
      body: "secret",
    });

    expect(await kindOf(service.purgeProject(owner, f.projectId))).toBe("project_not_found");
    expect(
      first(await database.db.select().from(projects).where(eq(projects.id, f.projectId))).purgedAt,
    ).toBeNull();
    expect(await kindOf(service.purgeProject(agentActor(f), f.projectId))).toBe(
      "agents_cannot_delete_projects",
    );
    for (const actor of [manager, contributor, reader]) {
      expect(await kindOf(service.purgeProject(actor, f.projectId))).toBe(
        "workspace_owner_required",
      );
    }
    expect(await kindOf(service.purgeProject(outsider, f.projectId))).toBe("project_not_found");
    expect(await kindOf(service.purgeProject(owner, f.foreignProjectId))).toBe("project_not_found");
    expect(await kindOf(service.purgeProject(owner, randomUUID()))).toBe("project_not_found");

    await service.deleteProject(owner, f.projectId);
    const result = await service.purgeProject(owner, f.projectId);
    expect(result).toEqual({ purgedProjects: 1, purgedIssues: 1, purgedKnowledge: 1 });
    const project = first(
      await database.db.select().from(projects).where(eq(projects.id, f.projectId)),
    );
    expect(project).toMatchObject({
      name: "[deleted]",
      description: "",
      purgedAt: expect.any(Date),
    });
    const purgedIssue = first(
      await database.db.select().from(issues).where(eq(issues.id, issue.id)),
    );
    expect(purgedIssue).toMatchObject({
      title: "[deleted]",
      body: "",
      deletedByHumanId: f.ownerHumanId,
      purgedAt: expect.any(Date),
    });
    expect(purgedIssue.deletedAt).not.toBeNull();
    const purgedEntry = first(
      await database.db.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, entry.id)),
    );
    expect(purgedEntry).toMatchObject({
      title: "[deleted]",
      body: "",
      deletedByHumanId: f.ownerHumanId,
      purgedAt: expect.any(Date),
    });
    expect(await kindOf(service.purgeProject(owner, f.projectId))).toBe("project_purged");

    expect(await kindOf(service.emptyWorkspaceProjectTrash(agentActor(f), f.workspaceId))).toBe(
      "agents_cannot_delete_projects",
    );
    for (const actor of [manager, contributor, reader, outsider]) {
      const kind = actor === outsider ? "workspace_not_found" : "workspace_owner_required";
      expect(await kindOf(service.emptyWorkspaceProjectTrash(actor, f.workspaceId))).toBe(kind);
    }
    expect(await kindOf(service.emptyWorkspaceProjectTrash(owner, f.foreignWorkspaceId))).toBe(
      "workspace_not_found",
    );
    expect(await service.emptyWorkspaceProjectTrash(owner, f.workspaceId)).toEqual({
      purgedProjects: 0,
      purgedIssues: 0,
      purgedKnowledge: 0,
    });

    await service.createIssue(owner, f.secondProjectId, { title: "Survivor issue" });
    await service.deleteProject(owner, f.secondProjectId);
    const emptied = await service.emptyWorkspaceProjectTrash(owner, f.workspaceId);
    expect(emptied).toEqual({ purgedProjects: 1, purgedIssues: 1, purgedKnowledge: 0 });
    expect(
      first(await database.db.select().from(projects).where(eq(projects.id, f.secondProjectId)))
        .purgedAt,
    ).not.toBeNull();
    expect(
      first(await database.db.select().from(projects).where(eq(projects.id, f.foreignProjectId)))
        .purgedAt,
    ).toBeNull();
  });

  it("scrubs a purged project's descendants, attachments, labels, grants and stored objects", async () => {
    const f = await seed();
    const { seams, store } = makeAttachments();
    const service = makeService(seams);
    const owner = humanActor(f.ownerHumanId);
    const issue = await service.createIssue(owner, f.projectId, {
      title: "Live child",
      body: "secret",
    });
    const entry = await service.createKnowledge(owner, f.projectId, {
      title: "Live entry",
      body: "secret",
    });
    const comment = await service.createComment(owner, issue.id, { body: "secret comment" });
    await service.addIssueLink(owner, issue.id, {
      url: "https://example.com/secret",
      title: "secret link",
      kind: "doc",
    });
    const issueAttachment = await insertAttachment(f, store, f.projectId, {
      holderType: "issue",
      holderId: issue.id,
    });
    const commentAttachment = await insertAttachment(f, store, f.projectId, {
      holderType: "comment",
      holderId: comment.id,
    });
    const knowledgeAttachment = await insertAttachment(f, store, f.projectId, {
      holderType: "knowledge",
      holderId: entry.id,
    });
    const unattached = await insertAttachment(f, store, f.projectId);
    const survivorAttachment = await insertAttachment(f, store, f.secondProjectId);
    const label = await service.createLabel(owner, f.projectId, {
      name: "secret label",
      color: "#123abc",
    });
    await service.attachLabel(owner, issue.id, label.id);

    await service.deleteProject(owner, f.projectId);
    const result = await service.purgeProject(owner, f.projectId);
    expect(result).toEqual({ purgedProjects: 1, purgedIssues: 1, purgedKnowledge: 1 });

    expect(
      await database.db.select().from(issueComments).where(eq(issueComments.issueId, issue.id)),
    ).toHaveLength(0);
    expect(
      await database.db.select().from(issueLinks).where(eq(issueLinks.issueId, issue.id)),
    ).toHaveLength(0);
    expect(
      await database.db.select().from(issueLabels).where(eq(issueLabels.issueId, issue.id)),
    ).toHaveLength(0);
    expect(
      await database.db
        .select()
        .from(projectLabels)
        .where(eq(projectLabels.projectId, f.projectId)),
    ).toHaveLength(0);
    expect(
      await database.db
        .select()
        .from(projectAccessGrants)
        .where(eq(projectAccessGrants.projectId, f.projectId)),
    ).toHaveLength(0);
    expect(
      await database.db.select().from(attachments).where(eq(attachments.projectId, f.projectId)),
    ).toHaveLength(0);
    expect(
      await database.db
        .select()
        .from(attachments)
        .where(eq(attachments.id, survivorAttachment.attachmentId)),
    ).toHaveLength(1);
    expect(
      await database.db
        .select()
        .from(attachmentReferences)
        .where(eq(attachmentReferences.attachmentId, issueAttachment.attachmentId)),
    ).toHaveLength(0);
    expect(
      await database.db
        .select()
        .from(attachmentReferences)
        .where(eq(attachmentReferences.attachmentId, commentAttachment.attachmentId)),
    ).toHaveLength(0);
    expect(
      await database.db
        .select()
        .from(attachmentReferences)
        .where(eq(attachmentReferences.attachmentId, knowledgeAttachment.attachmentId)),
    ).toHaveLength(0);
    for (const released of [issueAttachment, commentAttachment, knowledgeAttachment, unattached]) {
      expect(
        first(
          await database.db
            .select()
            .from(storedObjects)
            .where(eq(storedObjects.id, released.objectId)),
        ),
      ).toMatchObject({ status: "deleted", deletedAt: expect.any(Date) });
    }
    expect(
      first(
        await database.db
          .select()
          .from(storedObjects)
          .where(eq(storedObjects.id, survivorAttachment.objectId)),
      ).status,
    ).toBe("active");
  });

  it("exposes the manual purge REST routes with RFC 9457 Problem responses", async () => {
    const f = await seed();
    const service = makeService();
    const app = await makeApp(agentIdentity(f));
    const ownerCookie = await humanCookie(f.ownerHumanId);
    const managerCookie = await humanCookie(f.managerHumanId);
    const contributorCookie = await humanCookie(f.contributorHumanId);
    const outsiderCookie = await humanCookie(f.outsiderHumanId);

    const issue = await service.createIssue(humanActor(f.managerHumanId), f.projectId, {
      title: "REST issue",
    });
    const entry = await service.createKnowledge(humanActor(f.managerHumanId), f.projectId, {
      title: "REST entry",
      body: "secret",
    });

    const agentIssuePurge = await app.request(`/api/issues/${issue.id}/purge`, {
      method: "POST",
      headers: { authorization: "Bearer agent-key" },
    });
    expect(agentIssuePurge.status).toBe(403);
    expect(await agentIssuePurge.json()).toMatchObject({ code: "insufficient_project_access" });

    const agentKnowledgePurge = await app.request(`/api/knowledge/${entry.id}/purge`, {
      method: "POST",
      headers: { authorization: "Bearer agent-key" },
    });
    expect(agentKnowledgePurge.status).toBe(403);
    expect(await agentKnowledgePurge.json()).toMatchObject({ code: "insufficient_project_access" });

    const contributorIssuePurge = await app.request(`/api/issues/${issue.id}/purge`, {
      method: "POST",
      headers: { cookie: contributorCookie },
    });
    expect(contributorIssuePurge.status).toBe(403);
    expect(await contributorIssuePurge.json()).toMatchObject({
      code: "insufficient_project_access",
    });

    const outsiderKnowledgePurge = await app.request(`/api/knowledge/${entry.id}/purge`, {
      method: "POST",
      headers: { cookie: outsiderCookie },
    });
    expect(outsiderKnowledgePurge.status).toBe(404);
    expect(await outsiderKnowledgePurge.json()).toMatchObject({
      code: "knowledge_entry_not_found",
    });

    const liveIssuePurge = await app.request(`/api/issues/${issue.id}/purge`, {
      method: "POST",
      headers: { cookie: managerCookie },
    });
    expect(liveIssuePurge.status).toBe(404);
    expect(await liveIssuePurge.json()).toMatchObject({ code: "issue_not_found" });

    const liveKnowledgePurge = await app.request(`/api/knowledge/${entry.id}/purge`, {
      method: "POST",
      headers: { cookie: managerCookie },
    });
    expect(liveKnowledgePurge.status).toBe(404);
    expect(await liveKnowledgePurge.json()).toMatchObject({ code: "knowledge_entry_not_found" });

    await service.deleteIssue(humanActor(f.managerHumanId), issue.id);
    await service.deleteKnowledge(humanActor(f.managerHumanId), entry.id);
    const purgedIssue = await app.request(`/api/issues/${issue.id}/purge`, {
      method: "POST",
      headers: { cookie: managerCookie },
    });
    expect(purgedIssue.status).toBe(200);
    expect(PurgeResult.parse(await purgedIssue.json())).toEqual({
      purgedProjects: 0,
      purgedIssues: 1,
      purgedKnowledge: 0,
    });
    const purgedIssueAgain = await app.request(`/api/issues/${issue.id}/purge`, {
      method: "POST",
      headers: { cookie: managerCookie },
    });
    expect(purgedIssueAgain.status).toBe(409);
    expect(await purgedIssueAgain.json()).toMatchObject({ code: "issue_purged" });

    const purgedEntry = await app.request(`/api/knowledge/${entry.id}/purge`, {
      method: "POST",
      headers: { cookie: managerCookie },
    });
    expect(purgedEntry.status).toBe(200);
    expect(PurgeResult.parse(await purgedEntry.json())).toEqual({
      purgedProjects: 0,
      purgedIssues: 0,
      purgedKnowledge: 1,
    });
    const purgedEntryAgain = await app.request(`/api/knowledge/${entry.id}/purge`, {
      method: "POST",
      headers: { cookie: managerCookie },
    });
    expect(purgedEntryAgain.status).toBe(409);
    expect(await purgedEntryAgain.json()).toMatchObject({ code: "knowledge_entry_purged" });

    const emptyIssue = await service.createIssue(humanActor(f.managerHumanId), f.projectId, {
      title: "Empty me",
    });
    const emptyEntry = await service.createKnowledge(humanActor(f.managerHumanId), f.projectId, {
      title: "Empty entry me",
      body: "secret",
    });
    await service.deleteIssue(humanActor(f.managerHumanId), emptyIssue.id);
    await service.deleteKnowledge(humanActor(f.managerHumanId), emptyEntry.id);
    const emptyBodyless = await app.request(`/api/projects/${f.projectId}/trash/empty`, {
      method: "POST",
      headers: { cookie: managerCookie },
    });
    expect(emptyBodyless.status).toBe(200);
    expect(PurgeResult.parse(await emptyBodyless.json())).toEqual({
      purgedProjects: 0,
      purgedIssues: 1,
      purgedKnowledge: 1,
    });

    const emptyBadScope = await app.request(`/api/projects/${f.projectId}/trash/empty`, {
      method: "POST",
      headers: { cookie: managerCookie, "content-type": "application/json" },
      body: JSON.stringify({ scope: "projects" }),
    });
    expect(emptyBadScope.status).toBe(400);

    const agentEmpty = await app.request(`/api/projects/${f.projectId}/trash/empty`, {
      method: "POST",
      headers: { authorization: "Bearer agent-key" },
    });
    expect(agentEmpty.status).toBe(403);
    expect(await agentEmpty.json()).toMatchObject({ code: "insufficient_project_access" });

    const ownerLivePurge = await app.request(`/api/projects/${f.projectId}/purge`, {
      method: "POST",
      headers: { cookie: ownerCookie },
    });
    expect(ownerLivePurge.status).toBe(404);
    expect(await ownerLivePurge.json()).toMatchObject({ code: "project_not_found" });

    const managerProjectPurge = await app.request(`/api/projects/${f.projectId}/purge`, {
      method: "POST",
      headers: { cookie: managerCookie },
    });
    expect(managerProjectPurge.status).toBe(403);
    expect(await managerProjectPurge.json()).toMatchObject({ code: "workspace_owner_required" });

    const ownerForeignPurge = await app.request(`/api/projects/${f.foreignProjectId}/purge`, {
      method: "POST",
      headers: { cookie: ownerCookie },
    });
    expect(ownerForeignPurge.status).toBe(404);
    expect(await ownerForeignPurge.json()).toMatchObject({ code: "project_not_found" });

    const agentProjectPurge = await app.request(`/api/projects/${f.projectId}/purge`, {
      method: "POST",
      headers: { authorization: "Bearer agent-key" },
    });
    expect(agentProjectPurge.status).toBe(403);
    expect(await agentProjectPurge.json()).toMatchObject({ code: "agents_cannot_delete_projects" });

    await service.deleteProject(humanActor(f.ownerHumanId), f.projectId);
    const purgedProject = await app.request(`/api/projects/${f.projectId}/purge`, {
      method: "POST",
      headers: { cookie: ownerCookie },
    });
    expect(purgedProject.status).toBe(200);
    expect(PurgeResult.parse(await purgedProject.json())).toEqual({
      purgedProjects: 1,
      purgedIssues: 0,
      purgedKnowledge: 0,
    });
    const purgedProjectAgain = await app.request(`/api/projects/${f.projectId}/purge`, {
      method: "POST",
      headers: { cookie: ownerCookie },
    });
    expect(purgedProjectAgain.status).toBe(410);
    expect(await purgedProjectAgain.json()).toMatchObject({ code: "project_purged" });

    const managerEmptyWorkspace = await app.request(
      `/api/workspaces/${f.workspaceId}/trash/projects/empty`,
      {
        method: "POST",
        headers: { cookie: managerCookie },
      },
    );
    expect(managerEmptyWorkspace.status).toBe(403);
    expect(await managerEmptyWorkspace.json()).toMatchObject({
      code: "workspace_owner_required",
    });

    const outsiderEmptyWorkspace = await app.request(
      `/api/workspaces/${f.workspaceId}/trash/projects/empty`,
      {
        method: "POST",
        headers: { cookie: outsiderCookie },
      },
    );
    expect(outsiderEmptyWorkspace.status).toBe(404);
    expect(await outsiderEmptyWorkspace.json()).toMatchObject({ code: "workspace_not_found" });

    const agentEmptyWorkspace = await app.request(
      `/api/workspaces/${f.workspaceId}/trash/projects/empty`,
      {
        method: "POST",
        headers: { authorization: "Bearer agent-key" },
      },
    );
    expect(agentEmptyWorkspace.status).toBe(403);
    expect(await agentEmptyWorkspace.json()).toMatchObject({
      code: "agents_cannot_delete_projects",
    });

    await service.deleteProject(humanActor(f.ownerHumanId), f.secondProjectId);
    const emptyWorkspace = await app.request(
      `/api/workspaces/${f.workspaceId}/trash/projects/empty`,
      {
        method: "POST",
        headers: { cookie: ownerCookie },
      },
    );
    expect(emptyWorkspace.status).toBe(200);
    expect(PurgeResult.parse(await emptyWorkspace.json())).toEqual({
      purgedProjects: 1,
      purgedIssues: 0,
      purgedKnowledge: 0,
    });
  });

  it("does not deadlock when manual purge races the background sweep or another purge", async () => {
    const f = await seed();
    const service = makeService();
    const owner = humanActor(f.ownerHumanId);
    const issue = await service.createIssue(owner, f.projectId, { title: "Racing issue" });
    await service.deleteProject(owner, f.projectId);
    await database.db.execute(
      sql`update projects set deleted_at = statement_timestamp() - interval '31 days' where id = ${f.projectId}`,
    );

    let purgePromise: Promise<unknown> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await database.db.transaction(async (tx) => {
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, f.projectId))
          .for("update");
        purgePromise = service.purgeProject(owner, f.projectId);
        const sweep = await Promise.race([
          service.purgeExpiredTrash().then((count) => ({ kind: "finished" as const, count })),
          new Promise<{ kind: "blocked" }>((resolve) => {
            timeout = setTimeout(() => resolve({ kind: "blocked" }), 2_000);
          }),
        ]);
        expect(sweep).toEqual({ kind: "finished", count: 0 });
      });
      await expect(purgePromise).resolves.toEqual({
        purgedProjects: 1,
        purgedIssues: 1,
        purgedKnowledge: 0,
      });
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      await purgePromise?.catch(() => {});
    }
    expect(
      first(await database.db.select().from(issues).where(eq(issues.id, issue.id))).purgedAt,
    ).not.toBeNull();

    const secondProjectId = randomUUID();
    await database.db.insert(projects).values({
      id: secondProjectId,
      workspaceId: f.workspaceId,
      name: "Race twice",
      key: "RC2",
      createdByHumanId: f.ownerHumanId,
    });
    await service.createIssue(owner, secondProjectId, { title: "Second race issue" });
    await service.deleteProject(owner, secondProjectId);
    const raced = await Promise.allSettled([
      service.purgeProject(owner, secondProjectId),
      service.purgeProject(owner, secondProjectId),
    ]);
    const fulfilled = raced.filter((r) => r.status === "fulfilled");
    const rejected = raced.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const rejection = rejected[0];
    if (rejection?.status !== "rejected") throw new Error("expected a rejection");
    const reason: unknown = rejection.reason;
    expect(reason).toBeInstanceOf(ProjectsError);
    if (!(reason instanceof ProjectsError)) throw new Error("expected a ProjectsError");
    expect(reason.kind).toBe("project_purged");
    expect(
      first(await database.db.select().from(projects).where(eq(projects.id, secondProjectId)))
        .purgedAt,
    ).not.toBeNull();

    const thirdProjectId = randomUUID();
    await database.db.insert(projects).values({
      id: thirdProjectId,
      workspaceId: f.workspaceId,
      name: "Sweep race",
      key: "RC3",
      createdByHumanId: f.ownerHumanId,
    });
    const racingIssue = await service.createIssue(owner, thirdProjectId, {
      title: "Race against sweep",
    });
    await service.deleteIssue(owner, racingIssue.id);
    await backdateIssue(racingIssue.id);
    const sweepRace = await Promise.allSettled([
      service.purgeIssue(owner, racingIssue.id),
      service.purgeExpiredTrash(),
    ]);
    expect(sweepRace).toHaveLength(2);
    expect(
      first(await database.db.select().from(issues).where(eq(issues.id, racingIssue.id))).purgedAt,
    ).not.toBeNull();
    const rejectionReasons = sweepRace.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    expect(rejectionReasons.length).toBeLessThanOrEqual(1);
    expect(
      rejectionReasons.every(
        (error) => error instanceof ProjectsError && error.kind === "issue_purged",
      ),
    ).toBe(true);
  });

  it("conforms to the issue_lifecycle spock model across manual trash and purge", async () => {
    const f = await seed();
    const service = makeService();
    const manager = humanActor(f.managerHumanId);
    const issue = await service.createIssue(manager, f.projectId, { title: "Trace me" });
    const trace = createTrace(await observeIssueLifecycle(issue.id));
    await service.deleteIssue(manager, issue.id);
    trace.step("trash", await observeIssueLifecycle(issue.id));
    await service.purgeIssue(manager, issue.id);
    trace.step("purge", await observeIssueLifecycle(issue.id));
    expect(await kindOf(service.purgeIssue(manager, issue.id))).toBe("issue_purged");
    await expect(trace).toConformTo("spec/issue_lifecycle.spock", {
      model: "safe",
      requireFields: [
        "status",
        "needs_input",
        "session",
        "trashed",
        "purged",
        "closed_at",
        "open_visit",
        "requirements_fresh",
        "reservation",
      ],
    });
  });
});

async function observeIssueLifecycle(issueId: string) {
  const row = first(await database.db.select().from(issues).where(eq(issues.id, issueId)));
  const [openVisit] = await database.db
    .select({ requirementsRevisionId: issueReviewVisits.requirementsRevisionId })
    .from(issueReviewVisits)
    .where(and(eq(issueReviewVisits.issueId, issueId), isNull(issueReviewVisits.exitedAt)))
    .limit(1);
  const [latestRevision] = await database.db
    .select({ id: issueRequirementsRevisions.id })
    .from(issueRequirementsRevisions)
    .where(eq(issueRequirementsRevisions.issueId, issueId))
    .orderBy(desc(issueRequirementsRevisions.revision))
    .limit(1);
  const statusMap: Record<string, string> = {
    backlog: "Backlog",
    todo: "Todo",
    in_progress: "InProgress",
    review: "Review",
    done: "Done",
    cancelled: "Cancelled",
  };
  const dispatches = await database.db
    .select({ state: runnerDispatches.state })
    .from(runnerDispatches)
    .where(
      and(
        eq(runnerDispatches.issueId, issueId),
        inArray(runnerDispatches.state, ["pending", "uncertain"]),
      ),
    );
  const reservation = dispatches.some((d) => d.state === "uncertain")
    ? "UncertainReservation"
    : dispatches.some((d) => d.state === "pending")
      ? "PendingReservation"
      : "NoReservation";
  return {
    status: statusMap[row.status] ?? row.status,
    needs_input: row.needsInput,
    session: "NoSession",
    trashed: row.deletedAt !== null,
    purged: row.purgedAt !== null,
    closed_at: row.closedAt !== null,
    open_visit: openVisit !== undefined,
    requirements_fresh:
      openVisit === undefined ||
      (latestRevision !== undefined && latestRevision.id === openVisit.requirementsRevisionId),
    reservation,
  };
}
