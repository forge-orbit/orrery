import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import {
  Agent,
  CreateAgentKeyResponse,
  Problem,
  Workspace,
  WorkspacesResponse,
  type SmtpSettings,
} from "@orrery/contract";
import { eq, inArray, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTrace } from "vitest-spock";
import {
  agentApiKeyProjects,
  agentApiKeyRequests,
  agentApiKeys,
  agentKeyEvents,
  agents,
  attachmentReferences,
  attachments,
  browserSessions,
  dispatchTokens,
  humans,
  issueComments,
  issueDependencies,
  issueLabels,
  issueLinks,
  issues,
  knowledgeEntries,
  notifications,
  projectAccessEvents,
  projectAccessGrants,
  projectActivity,
  projectLabels,
  projectTransferAuthorizations,
  projects,
  questions,
  runChildren,
  runModelChanges,
  runnerCommands,
  runnerDispatches,
  runnerHosts,
  runners,
  runs,
  storedObjects,
  webhookDeliveries,
  webhookProjects,
  webhooks,
  workSessionActivities,
  workSessionStreamChunks,
  workSessions,
  workspaceEvents,
  workspaceInvitationGrants,
  workspaceInvitations,
  workspaceMemberships,
  workspaceOwnershipGuards,
  workspaces,
} from "../../db/schema.ts";
import { createDb, type Database, type DbTransaction } from "../../platform/db.ts";
import { createApp } from "../../platform/http.ts";
import { createLogger, type Logger } from "../../platform/log.ts";
import { migrate } from "../../platform/migrate.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { createAccountsFeature } from "../accounts/index.ts";
import { createAgentsFeature, revokeMemberWorkspaceKeys } from "../agents/index.ts";
import { createInvitationsFeature } from "../invitations/index.ts";
import { createProjectsFeature, type WorkSessionGate } from "../projects/index.ts";
import { revokeWorkspaceRunnersForMember } from "../runners/index.ts";
import { createSettingsFeature } from "../settings/index.ts";
import { createSessionsFeature } from "../work-sessions/index.ts";
import { createWorkspacesFeature } from "./index.ts";

const SECRET = "correct horse battery staple staple";
const OWNER_EMAIL = "delete-owner@example.com";
const OWNER_PASSWORD = "delete-owner-password";
const PUBLIC_URL = "http://orrery.test";
const SMTP: SmtpSettings = {
  host: "smtp.example.test",
  port: 587,
  security: "starttls",
  username: null,
  password: null,
  from: "orrery@example.test",
};
const silentLogger: Logger = createLogger("error");
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const atLeast = (actual: string, required: string) =>
  ["read", "contribute", "manage"].indexOf(actual) >=
  ["read", "contribute", "manage"].indexOf(required);

let pg: StartedPostgreSqlContainer;
let database: Database;
let app: Hono;
let sentMail: { to: string; text: string }[];

const postJson = (path: string, body: unknown, cookie?: string, bearer?: string) =>
  app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify(body),
  });

const getJson = (path: string, cookie?: string, bearer?: string) =>
  app.request(path, {
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
  });

const putJson = (path: string, body: unknown, cookie: string) =>
  app.request(path, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });

const patchJson = (path: string, body: unknown, cookie: string) =>
  app.request(path, {
    method: "PATCH",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(body),
  });

const deletePath = (path: string, cookie?: string, bearer?: string) =>
  app.request(path, {
    method: "DELETE",
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
  });

function idOf(value: unknown, what: string): string {
  const id = typeof value === "object" && value !== null ? Reflect.get(value, "id") : undefined;
  if (typeof id !== "string" || id === "") throw new Error(`missing ${what} id`);
  return id;
}

async function expectProblem(res: Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toBe("application/problem+json");
  expect(Problem.parse(await res.json())).toMatchObject({ status, code });
}

function cookieFrom(res: Response): string {
  const header = res.headers.get("set-cookie");
  if (!header) throw new Error("expected set-cookie header");
  return header.split(";")[0] ?? "";
}

function tokenFrom(text: string): string {
  const match = /token=([A-Za-z0-9_-]+)/.exec(text);
  if (!match?.[1]) throw new Error(`no token found in mail: ${text}`);
  return match[1];
}

async function bootstrapAdmin() {
  const res = await postJson("/api/setup/admin", {
    secret: SECRET,
    email: OWNER_EMAIL,
    password: OWNER_PASSWORD,
  });
  expect(res.status).toBe(201);
  const [admin] = await database.db.select().from(humans).where(eq(humans.email, OWNER_EMAIL));
  if (!admin) throw new Error("missing admin");
  await database.db
    .update(humans)
    .set({ emailVerifiedAt: sql`now()` })
    .where(eq(humans.id, admin.id));
  const login = await postJson("/api/auth/login", {
    email: OWNER_EMAIL,
    password: OWNER_PASSWORD,
  });
  expect(login.status).toBe(200);
  const cookie = cookieFrom(login);
  const smtpRes = await putJson("/api/settings/smtp", SMTP, cookie);
  expect(smtpRes.status).toBe(200);
  return { human: admin, cookie };
}

async function createVerifiedHuman(email: string, isSystemAdministrator = false) {
  const id = randomUUID();
  const handle = email
    .split("@")[0]!
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-");
  await database.db.insert(humans).values({
    id,
    email,
    handle,
    passwordHash: "not-used-directly",
    emailVerifiedAt: new Date(),
    isSystemAdministrator,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    kind: "personal",
    name: "Personal",
    personalOwnerHumanId: id,
  });
  const token = randomBytes(32).toString("base64url");
  await database.db.insert(browserSessions).values({
    id: randomUUID(),
    humanId: id,
    tokenHash: tokenHash(token),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  const [personal] = await database.db
    .select()
    .from(workspaces)
    .where(eq(workspaces.personalOwnerHumanId, id));
  if (!personal) throw new Error("missing personal workspace");
  return {
    humanId: id,
    email,
    cookie: `orrery_session=${token}`,
    personalWorkspaceId: personal.id,
  };
}

async function seedStoredObject(keySuffix: string): Promise<string> {
  const id = randomUUID();
  await database.db.insert(storedObjects).values({
    id,
    key: `test/${id}/${keySuffix}`,
    status: "active",
    contentType: "text/plain",
    byteSize: 128,
    sha256: sha256(`${id}-${keySuffix}`),
  });
  return id;
}

async function holdRows(lock: (tx: DbTransaction) => Promise<unknown>) {
  let acquired!: () => void;
  const ready = new Promise<void>((resolve) => {
    acquired = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holding = database.db.transaction(async (tx) => {
    await lock(tx);
    acquired();
    await released;
  });
  await ready;
  return { release: () => release(), holding };
}

async function waitForLockedPid(queryPattern: string): Promise<number> {
  await expect
    .poll(
      async () => {
        const rows = await database.sql<{ pid: number }[]>`
          select pid
          from pg_stat_activity
          where wait_event_type = 'Lock'
            and query ilike ${queryPattern}
            and pid <> pg_backend_pid()
          order by pid
          limit 1
        `;
        return rows[0]?.pid ?? null;
      },
      { timeout: 10_000, interval: 25 },
    )
    .not.toBeNull();
  const rows = await database.sql<{ pid: number }[]>`
    select pid
    from pg_stat_activity
    where wait_event_type = 'Lock'
      and query ilike ${queryPattern}
      and pid <> pg_backend_pid()
    order by pid
    limit 1
  `;
  const pid = rows[0]?.pid;
  if (pid === undefined) throw new Error(`no locked backend matched ${queryPattern}`);
  return pid;
}

const DELETE_LOCK_KEYS = [
  "LMembership",
  "LWebhook",
  "LProject",
  "LTransferAuth",
  "LIssue",
  "LExternalIssue",
  "LKnowledge",
  "LSession",
  "LAttachment",
] as const;

type DeleteLockKey = (typeof DELETE_LOCK_KEYS)[number];
type DeleteActor = "ADelete";

async function observeDeleteLocks(
  pid: number,
  waitingRelation: string | undefined,
): Promise<Set<DeleteLockKey>> {
  const rows = await database.sql<{ relname: string }[]>`
    select distinct c.relname
    from pg_locks l
    join pg_class c on c.oid = l.relation
    join pg_namespace n on n.oid = c.relnamespace
    where l.pid = ${pid}
      and l.granted
      and l.locktype = 'relation'
      and l.mode <> 'AccessShareLock'
      and n.nspname = 'public'
  `;
  const relations = new Set(
    rows.map((row) => row.relname).filter((relname) => relname !== waitingRelation),
  );
  const held = new Set<DeleteLockKey>();
  if (relations.has("workspace_memberships")) held.add("LMembership");
  if (relations.has("webhooks")) held.add("LWebhook");
  if (relations.has("projects")) held.add("LProject");
  if (relations.has("project_transfer_authorizations")) held.add("LTransferAuth");
  if (relations.has("issues")) {
    held.add("LIssue");
    held.add("LExternalIssue");
  }
  if (relations.has("knowledge_entries")) held.add("LKnowledge");
  if (relations.has("work_sessions")) held.add("LSession");
  if (relations.has("attachments")) held.add("LAttachment");
  return held;
}

function deleteTraceState(
  held: ReadonlySet<DeleteLockKey>,
  dPc: "DIdle" | "DAfterProject" | "DAfterIssue" | "DAfterSession" | "DAfterAttachment" | "DDone",
) {
  const ownerFor = (lock: DeleteLockKey): "None" | { Some: DeleteActor } =>
    held.has(lock) ? { Some: "ADelete" } : "None";
  return {
    owner: DELETE_LOCK_KEYS.map((lock) => [lock, ownerFor(lock)] as const),
    d_pc: dPc,
    c_pc: "CIdle",
    w_pc: "WIdle",
    pp_pc: "PPIdle",
    pk_pc: "PKIdle",
    e_pc: "EIdle",
  };
}

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18").start();
  database = createDb(pg.getConnectionUri());
  const migrationsDir = new URL("../../../../../db/migrations", import.meta.url).pathname;
  await migrate(database.sql, migrationsDir);

  sentMail = [];
  const accounts = createAccountsFeature({
    db: database.db,
    setupSecret: SECRET,
    publicUrl: PUBLIC_URL,
  });
  const settings = createSettingsFeature({
    db: database.db,
    publicUrl: PUBLIC_URL,
    encryptionKey: undefined,
    sessionReader: accounts.sessionReader,
    markEmailVerified: accounts.markEmailVerified,
    sendMail: async (_settings, mail) => {
      sentMail.push({ to: mail.to, text: mail.text });
    },
    log: silentLogger,
  });
  const invitationsFeature = createInvitationsFeature({
    db: database.db,
    publicUrl: PUBLIC_URL,
    sessionReader: accounts.sessionReader,
    emailRegistered: accounts.emailRegistered,
    createInvitedHuman: accounts.createInvitedHuman,
    markEmailVerified: accounts.markEmailVerified,
    deliver: settings.deliver,
    log: silentLogger,
  });
  let gate: WorkSessionGate | undefined;
  const projectsFeature = createProjectsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    agentAuthenticator: async () => null,
    sessionGate: (tx, agentId, workspaceId, issueId) => {
      if (gate === undefined) throw new Error("work session gate is not wired");
      return gate(tx, agentId, workspaceId, issueId);
    },
  });
  const agentsFeature = createAgentsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    projectAccessCeiling: (tx, workspaceId, humanId, projectIds) =>
      projectsFeature.projectAccessCeiling(tx, workspaceId, humanId, projectIds),
    projectAccessAtLeast: atLeast,
  });
  const sessionsFeature = createSessionsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    authenticate: agentsFeature.authenticator,
    projectAccessCeiling: (tx, workspaceId, humanId, projectIds) =>
      projectsFeature.projectAccessCeiling(tx, workspaceId, humanId, projectIds),
    projectAccessAtLeast: atLeast,
    listIssues: (actor, projectId) => projectsFeature.service.listIssues(actor, projectId),
  });
  gate = (tx, agentId, workspaceId, issueId) =>
    sessionsFeature.agentHoldsSession(tx, agentId, workspaceId, issueId);

  const workspacesFeature = createWorkspacesFeature({
    db: database.db,
    publicUrl: PUBLIC_URL,
    sessionReader: accounts.sessionReader,
    createInvitedHuman: accounts.createInvitedHuman,
    markEmailVerified: accounts.markEmailVerified,
    deliver: settings.deliver,
    revokeMemberProjectAccess: (tx, workspaceId, humanId, actorHumanId) =>
      projectsFeature.revokeMemberProjectAccess(tx, workspaceId, humanId, actorHumanId),
    revokeMemberWorkspaceKeys: (tx, workspaceId, humanId, actorHumanId) =>
      revokeMemberWorkspaceKeys(tx, workspaceId, humanId, actorHumanId),
    releaseMemberWorkSessions: (tx, workspaceId, humanId) =>
      sessionsFeature.releaseMemberWorkSessions(tx, workspaceId, humanId),
    revokeMemberWorkspaceRunners: (tx, workspaceId, humanId) =>
      revokeWorkspaceRunnersForMember(tx, workspaceId, humanId),
    applyInvitationGrants: (tx, workspaceId, humanId, grantedByHumanId, offered) =>
      projectsFeature.applyInvitationGrants(tx, workspaceId, humanId, grantedByHumanId, offered),
    log: silentLogger,
  });

  app = createApp({
    features: [
      accounts,
      settings,
      invitationsFeature,
      workspacesFeature,
      projectsFeature,
      agentsFeature,
      sessionsFeature,
    ],
    log: silentLogger,
    publicUrl: PUBLIC_URL,
  });
}, 120_000);

const cleanupTables = [
  "runner_commands",
  "dispatch_tokens",
  "runner_dispatches",
  "runners",
  "runner_device_code_attempts",
  "runner_device_codes",
  "runner_hosts",
  "webhook_deliveries",
  "webhook_projects",
  "webhooks",
  "notifications",
  "attachment_references",
  "attachments",
  "work_session_stream_chunks",
  "work_session_activities",
  "questions",
  "work_sessions",
  "run_children",
  "run_model_changes",
  "runs",
  "agent_key_events",
  "agent_api_key_projects",
  "agent_api_key_rate_windows",
  "agent_api_key_requests",
  "agent_api_keys",
  "agents",
  "project_activity",
  "knowledge_entries",
  "issue_links",
  "issue_comments",
  "issue_dependencies",
  "issue_labels",
  "project_labels",
  "issues",
  "project_access_events",
  "project_access_grants",
  "project_transfer_authorizations",
  "workspace_invitation_grants",
  "workspace_invitations",
  "workspace_events",
  "projects",
  "workspace_memberships",
  "workspace_ownership_guards",
  "workspaces",
  "invitations",
  "account_recovery_events",
  "password_reset_tokens",
  "email_verification_tokens",
  "browser_sessions",
  "instance_settings",
  "instance_setup",
  "humans",
  "stored_objects",
];

afterEach(async () => {
  sentMail.length = 0;
  await database.db.transaction(async (tx) => {
    await tx.execute(
      sql`update issues set parent_issue_id = null where parent_issue_id is not null`,
    );
    for (const table of cleanupTables) {
      await tx.execute(sql.raw(`delete from ${table}`));
    }
  });
});

afterAll(async () => {
  await database?.sql.end();
  await pg?.stop();
});

describe("DELETE /api/workspaces/{workspaceId} (#187)", () => {
  it("enforces auth, owner-only authority, personal workspace protection, and non-enumeration", async () => {
    const owner = await bootstrapAdmin();
    const listRes = await getJson("/api/workspaces", owner.cookie);
    const ownerPersonal = WorkspacesResponse.parse(await listRes.json()).find(
      (ws) => ws.kind === "personal",
    )!;

    const createdRes = await postJson("/api/workspaces", { name: "Shared Auth" }, owner.cookie);
    expect(createdRes.status).toBe(201);
    const shared = Workspace.parse(await createdRes.json());

    const member = await createVerifiedHuman("member-auth@example.com");
    const outsider = await createVerifiedHuman("outsider-auth@example.com");
    const sysAdminOutsider = await createVerifiedHuman("sysadmin-outsider@example.com", true);
    const sysAdminMember = await createVerifiedHuman("sysadmin-member@example.com", true);
    const coOwner = await createVerifiedHuman("co-owner@example.com");

    await database.db.insert(workspaceMemberships).values([
      {
        id: randomUUID(),
        workspaceId: shared.id,
        humanId: member.humanId,
        isOwner: false,
        canCreateProjects: true,
        canInviteMembers: true,
        canRemoveMembers: true,
        canManageMemberPermissions: true,
      },
      {
        id: randomUUID(),
        workspaceId: shared.id,
        humanId: sysAdminMember.humanId,
        isOwner: false,
      },
      {
        id: randomUUID(),
        workspaceId: shared.id,
        humanId: coOwner.humanId,
        isOwner: true,
      },
    ]);

    // Unauthenticated -> 401
    await expectProblem(await deletePath(`/api/workspaces/${shared.id}`), 401, "not_signed_in");

    // Agent API key -> 401
    const agentRes = await postJson("/api/agents", { name: "DeleteBot" }, owner.cookie);
    expect(agentRes.status).toBe(201);
    const agent = Agent.parse(await agentRes.json());
    const keyRes = await postJson(
      "/api/agents/keys",
      { agentId: agent.id, workspaceId: shared.id, projects: [] },
      owner.cookie,
    );
    expect(keyRes.status).toBe(201);
    const { secret } = CreateAgentKeyResponse.parse(await keyRes.json());
    await expectProblem(
      await deletePath(`/api/workspaces/${shared.id}`, undefined, secret),
      401,
      "not_signed_in",
    );

    // Non-owner member (even holding every delegated capability) -> 403
    await expectProblem(
      await deletePath(`/api/workspaces/${shared.id}`, member.cookie),
      403,
      "not_workspace_owner",
    );

    // System admin who is a non-owner member -> 403
    await expectProblem(
      await deletePath(`/api/workspaces/${shared.id}`, sysAdminMember.cookie),
      403,
      "not_workspace_owner",
    );

    // System admin who is NOT a member -> 404
    await expectProblem(
      await deletePath(`/api/workspaces/${shared.id}`, sysAdminOutsider.cookie),
      404,
      "workspace_not_found",
    );

    // Non-member outsider probing shared, personal, or unknown -> 404
    for (const probeId of [shared.id, ownerPersonal.id, randomUUID()]) {
      await expectProblem(
        await deletePath(`/api/workspaces/${probeId}`, outsider.cookie),
        404,
        "workspace_not_found",
      );
    }

    // Own personal workspace -> 404 (never deletable)
    await expectProblem(
      await deletePath(`/api/workspaces/${ownerPersonal.id}`, owner.cookie),
      404,
      "workspace_not_found",
    );
    const stillThere = await getJson(`/api/workspaces/${ownerPersonal.id}`, owner.cookie);
    expect(stillThere.status).toBe(200);

    // Deactivated owner -> 401
    await database.db
      .update(humans)
      .set({ deactivatedAt: new Date() })
      .where(eq(humans.id, coOwner.humanId));
    await expectProblem(
      await deletePath(`/api/workspaces/${shared.id}`, coOwner.cookie),
      401,
      "not_signed_in",
    );
    await database.db
      .update(humans)
      .set({ deactivatedAt: null })
      .where(eq(humans.id, coOwner.humanId));

    // Any single owner among multiple owners can delete without sending emails
    const mailBefore = sentMail.length;
    const deleted = await deletePath(`/api/workspaces/${shared.id}`, coOwner.cookie);
    expect(deleted.status).toBe(204);
    expect(sentMail.length).toBe(mailBefore);

    // Deleted workspace is gone for everyone
    await expectProblem(
      await getJson(`/api/workspaces/${shared.id}`, owner.cookie),
      404,
      "workspace_not_found",
    );

    // Sole owner can also delete (unblocks sole-owner-cannot-leave)
    const soleRes = await postJson("/api/workspaces", { name: "Sole Owner WS" }, owner.cookie);
    expect(soleRes.status).toBe(201);
    const soleWs = Workspace.parse(await soleRes.json());
    const soleDel = await deletePath(`/api/workspaces/${soleWs.id}`, owner.cookie);
    expect(soleDel.status).toBe(204);
  });

  it("blocks deletion (409 workspace_has_active_work) on live sessions or non-ended dispatches, but allows idle runs/runners and expired leases", async () => {
    const owner = await bootstrapAdmin();
    const wsRes = await postJson("/api/workspaces", { name: "Active Work WS" }, owner.cookie);
    expect(wsRes.status).toBe(201);
    const ws = Workspace.parse(await wsRes.json());

    const projRes = await postJson(
      `/api/workspaces/${ws.id}/projects`,
      { name: "Proj Active" },
      owner.cookie,
    );
    expect(projRes.status).toBe(201);
    const projectId = idOf(await projRes.json(), "project");

    const issueRes = await postJson(
      `/api/projects/${projectId}/issues`,
      { title: "Work item" },
      owner.cookie,
    );
    expect(issueRes.status).toBe(201);
    const issueId = idOf(await issueRes.json(), "issue");

    const agentId = randomUUID();
    await database.db.insert(agents).values({
      id: agentId,
      humanId: owner.human.id,
      name: "WorkAgent",
    });
    const runId = randomUUID();
    await database.db.insert(runs).values({
      id: runId,
      agentId,
      workspaceId: ws.id,
      status: "active",
    });

    // 1. Live active work session -> 409
    const liveSessionId = randomUUID();
    await database.db.insert(workSessions).values({
      id: liveSessionId,
      agentId,
      runId,
      workspaceId: ws.id,
      issueId,
      status: "active",
      leaseExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
    });
    await expectProblem(
      await deletePath(`/api/workspaces/${ws.id}`, owner.cookie),
      409,
      "workspace_has_active_work",
    );

    // Expire the lease -> no longer live (even though status is still 'active' and run is still 'active')
    await database.db
      .update(workSessions)
      .set({ leaseExpiresAt: new Date(Date.now() - 60_000) })
      .where(eq(workSessions.id, liveSessionId));

    // 2. Non-ended dispatches (pending, active, uncertain) -> 409 each
    const hostId = randomUUID();
    await database.db.insert(runnerHosts).values({
      id: hostId,
      humanId: owner.human.id,
      displayName: "devbox",
      platform: "linux-x64",
      credentialHash: sha256("host-cred"),
    });
    const runnerId = randomUUID();
    await database.db.insert(runners).values({
      id: runnerId,
      hostId,
      workspaceId: ws.id,
      projectId,
      agentId,
      displayName: "local-runner",
      repoFingerprint: sha256("repo-1"),
      activeSlotCount: 0,
    });

    const pendingDispatchId = randomUUID();
    await database.db.insert(runnerDispatches).values({
      id: pendingDispatchId,
      runnerId,
      workspaceId: ws.id,
      projectId,
      issueId,
      requestedByHumanId: owner.human.id,
      agentId,
      dispatchAttemptId: randomUUID(),
      state: "pending",
    });
    await expectProblem(
      await deletePath(`/api/workspaces/${ws.id}`, owner.cookie),
      409,
      "workspace_has_active_work",
    );

    for (const state of ["active", "uncertain"] as const) {
      await database.db
        .update(runnerDispatches)
        .set({
          state,
          acceptedAt: new Date(),
          runId,
          workSessionId: liveSessionId,
        })
        .where(eq(runnerDispatches.id, pendingDispatchId));
      await expectProblem(
        await deletePath(`/api/workspaces/${ws.id}`, owner.cookie),
        409,
        "workspace_has_active_work",
      );
    }

    // End the dispatch -> now only expired session, idle active run, ended dispatch, and idle runner remain
    await database.db
      .update(runnerDispatches)
      .set({ state: "ended", endedAt: new Date() })
      .where(eq(runnerDispatches.id, pendingDispatchId));

    const deleted = await deletePath(`/api/workspaces/${ws.id}`, owner.cookie);
    expect(deleted.status).toBe(204);

    // Agent identity and runner host survive workspace deletion
    const remainingAgents = await database.db.select().from(agents).where(eq(agents.id, agentId));
    expect(remainingAgents).toHaveLength(1);
    const remainingHosts = await database.db
      .select()
      .from(runnerHosts)
      .where(eq(runnerHosts.id, hostId));
    expect(remainingHosts).toHaveLength(1);
  });

  it("hard-deletes all workspace-scoped rows, marks attachment and stream stored_objects deleted, and preserves other workspaces", async () => {
    const owner = await bootstrapAdmin();
    const member = await createVerifiedHuman("rich-member@example.com");

    const wsRes = await postJson("/api/workspaces", { name: "Rich Cleanup WS" }, owner.cookie);
    const ws = Workspace.parse(await wsRes.json());
    const otherWsRes = await postJson("/api/workspaces", { name: "Survivor WS" }, owner.cookie);
    const otherWs = Workspace.parse(await otherWsRes.json());

    await database.db.insert(workspaceMemberships).values([
      { id: randomUUID(), workspaceId: ws.id, humanId: member.humanId, isOwner: false },
      { id: randomUUID(), workspaceId: otherWs.id, humanId: member.humanId, isOwner: false },
    ]);

    // Active project, trashed project, and purged project in ws
    const pActiveId = idOf(
      await (
        await postJson(`/api/workspaces/${ws.id}/projects`, { name: "Active Proj" }, owner.cookie)
      ).json(),
      "active project",
    );
    const pTrashedId = randomUUID();
    const pPurgedId = randomUUID();
    await database.db.insert(projects).values([
      {
        id: pTrashedId,
        workspaceId: ws.id,
        name: "Trashed Proj",
        key: "TRSH",
        createdByHumanId: owner.human.id,
        deletedAt: new Date(),
        deletedByHumanId: owner.human.id,
      },
      {
        id: pPurgedId,
        workspaceId: ws.id,
        name: "[deleted]",
        key: "PRGD",
        createdByHumanId: owner.human.id,
        deletedAt: new Date(Date.now() - 35 * 86_400_000),
        deletedByHumanId: owner.human.id,
        purgedAt: new Date(),
      },
    ]);

    // Project in Survivor WS + personal workspace issue for cross-workspace refs
    const otherProjId = idOf(
      await (
        await postJson(
          `/api/workspaces/${otherWs.id}/projects`,
          { name: "Survivor Proj" },
          owner.cookie,
        )
      ).json(),
      "survivor project",
    );
    const personalProjId = idOf(
      await (
        await postJson(
          `/api/workspaces/${member.personalWorkspaceId}/projects`,
          { name: "Personal Proj" },
          member.cookie,
        )
      ).json(),
      "personal project",
    );
    const personalIssueId = idOf(
      await (
        await postJson(
          `/api/projects/${personalProjId}/issues`,
          { title: "Personal Issue" },
          member.cookie,
        )
      ).json(),
      "personal issue",
    );

    // Parent + subtask issues, comments, links, labels, dependencies, knowledge
    const parentIssueId = idOf(
      await (
        await postJson(`/api/projects/${pActiveId}/issues`, { title: "Parent Issue" }, owner.cookie)
      ).json(),
      "parent issue",
    );
    const childIssueId = randomUUID();
    await database.db.insert(issues).values({
      id: childIssueId,
      projectId: pActiveId,
      number: 2,
      title: "Child Issue",
      status: "todo",
      sortOrder: 2000,
      createdByHumanId: owner.human.id,
      updatedByHumanId: owner.human.id,
      parentIssueId,
    });
    const labelId = randomUUID();
    await database.db.insert(projectLabels).values({
      id: labelId,
      projectId: pActiveId,
      name: "bug",
      color: "#ff0000",
      createdByHumanId: owner.human.id,
    });
    await database.db.insert(issueLabels).values({ issueId: parentIssueId, labelId });
    await database.db.insert(issueComments).values({
      id: randomUUID(),
      issueId: parentIssueId,
      body: "comment body",
      createdByHumanId: owner.human.id,
    });
    await database.db.insert(issueLinks).values({
      id: randomUUID(),
      issueId: parentIssueId,
      url: "https://example.com/pr/1",
      title: "PR #1",
      kind: "pr",
      createdByHumanId: owner.human.id,
    });
    await database.db.insert(issueDependencies).values([
      {
        id: randomUUID(),
        issueId: childIssueId,
        blockedByIssueId: parentIssueId,
        createdByHumanId: owner.human.id,
      },
      {
        id: randomUUID(),
        issueId: personalIssueId,
        blockedByIssueId: parentIssueId,
        createdByHumanId: owner.human.id,
      },
    ]);
    const knowledgeId = randomUUID();
    await database.db.insert(knowledgeEntries).values({
      id: knowledgeId,
      projectId: pActiveId,
      title: "Runbook",
      body: "Details",
      createdByHumanId: owner.human.id,
      updatedByHumanId: owner.human.id,
    });

    // Attachments & stored_objects (plus an unrelated survivor stored_object)
    const attachmentObjId = await seedStoredObject("doc.txt");
    const streamObjId = await seedStoredObject("stream.jsonl");
    const survivorObjId = await seedStoredObject("survivor.txt");
    const attachmentId = randomUUID();
    await database.db.insert(attachments).values({
      id: attachmentId,
      projectId: pActiveId,
      objectId: attachmentObjId,
      filename: "doc.txt",
      contentType: "text/plain",
      byteSize: 128,
      uploadedByHumanId: owner.human.id,
    });
    await database.db.insert(attachmentReferences).values({
      id: randomUUID(),
      attachmentId,
      holderType: "issue",
      holderId: parentIssueId,
    });
    await database.db.insert(attachments).values({
      id: randomUUID(),
      projectId: personalProjId,
      objectId: survivorObjId,
      filename: "survivor.txt",
      contentType: "text/plain",
      byteSize: 128,
      uploadedByHumanId: member.humanId,
    });

    // Pending invitation + grant
    const invRes = await postJson(
      `/api/workspaces/${ws.id}/invitations`,
      {
        email: "invitee-del@example.com",
        projectGrants: [{ projectId: pActiveId, level: "read" }],
      },
      owner.cookie,
    );
    expect(invRes.status).toBe(201);
    const invToken = tokenFrom(sentMail.at(-1)!.text);

    // Project access grant + event + activity + notification
    await database.db.insert(projectAccessGrants).values({
      id: randomUUID(),
      projectId: pActiveId,
      humanId: member.humanId,
      level: "contribute",
      grantedByHumanId: owner.human.id,
    });
    await database.db.insert(projectAccessEvents).values({
      id: randomUUID(),
      projectId: pActiveId,
      workspaceId: ws.id,
      actorHumanId: owner.human.id,
      subjectHumanId: member.humanId,
      type: "project_access_granted",
      level: "contribute",
      previousLevel: null,
    });
    const actId = randomUUID();
    await database.db.insert(projectActivity).values({
      id: actId,
      projectId: pActiveId,
      type: "issue_created",
      actorHumanId: owner.human.id,
      issueId: parentIssueId,
      summary: "Created parent issue",
    });
    await database.db.insert(notifications).values({
      id: randomUUID(),
      humanId: member.humanId,
      projectId: pActiveId,
      issueId: parentIssueId,
      activityId: actId,
      kind: "issue_mentioned",
      summary: "Mentioned you",
    });

    // Webhook + webhook_projects + webhook_deliveries
    const webhookId = randomUUID();
    await database.db.insert(webhooks).values({
      id: webhookId,
      workspaceId: ws.id,
      url: "https://hooks.example.test/orrery",
      secretEncrypted: "enc-secret",
      allProjects: false,
      allEvents: true,
      createdByHumanId: owner.human.id,
    });
    await database.db.insert(webhookProjects).values({ webhookId, projectId: pActiveId });
    await database.db.insert(webhookDeliveries).values({
      id: randomUUID(),
      webhookId,
      event: "issue_created",
      activityId: actId,
      payload: { test: true },
      status: "delivered",
      deliveredAt: new Date(),
    });

    // Agent + rotated API key chain + key projects + key events
    const agentRes = await postJson("/api/agents", { name: "CleanupAgent" }, owner.cookie);
    const agent = Agent.parse(await agentRes.json());
    const key1Id = randomUUID();
    const key2Id = randomUUID();
    await database.db.insert(agentApiKeys).values([
      {
        id: key1Id,
        agentId: agent.id,
        workspaceId: ws.id,
        createdByHumanId: owner.human.id,
        validity: "30",
        tokenHash: sha256("key-1"),
        expiresAt: new Date(Date.now() + 86_400_000),
      },
      {
        id: key2Id,
        agentId: agent.id,
        workspaceId: ws.id,
        createdByHumanId: owner.human.id,
        validity: "30",
        tokenHash: sha256("key-2"),
        expiresAt: new Date(Date.now() + 86_400_000),
        replacesKeyId: key1Id,
      },
    ]);
    await database.db.insert(agentApiKeyProjects).values({
      id: randomUUID(),
      keyId: key2Id,
      projectId: pActiveId,
      level: "contribute",
    });
    await database.db.insert(agentKeyEvents).values({
      id: randomUUID(),
      keyId: key2Id,
      agentId: agent.id,
      workspaceId: ws.id,
      type: "agent_key_created",
      actorHumanId: owner.human.id,
    });
    await database.db.insert(agentApiKeyRequests).values({
      id: randomUUID(),
      keyId: key2Id,
      agentId: agent.id,
      workspaceId: ws.id,
      transport: "rest",
      operation: "GET /api/agents/me",
      kind: "read",
      statusCode: 200,
      errorCode: null,
      durationMs: 1,
    });

    // Runs + children + model changes + completed work session with stream_object_id + chunks + activities + questions
    const runId = randomUUID();
    const childRunId = randomUUID();
    await database.db.insert(runs).values([
      { id: runId, agentId: agent.id, workspaceId: ws.id, status: "ended", endedAt: new Date() },
      {
        id: childRunId,
        agentId: agent.id,
        workspaceId: ws.id,
        status: "ended",
        endedAt: new Date(),
      },
    ]);
    await database.db.insert(runModelChanges).values({
      id: randomUUID(),
      runId,
      fromModel: "m1",
      toModel: "m2",
    });
    await database.db.insert(runChildren).values({
      id: randomUUID(),
      runId,
      childRunId,
      status: "ended",
      endedAt: new Date(),
    });
    const sessionId = randomUUID();
    await database.db.insert(workSessions).values({
      id: sessionId,
      agentId: agent.id,
      runId,
      workspaceId: ws.id,
      issueId: parentIssueId,
      status: "completed",
      leaseExpiresAt: new Date(Date.now() - 10_000),
      streamObjectId: streamObjId,
      endedAt: new Date(),
    });
    await database.db.insert(workSessionActivities).values({
      id: randomUUID(),
      workSessionId: sessionId,
      runId,
      kind: "status",
      summary: "Done",
    });
    await database.db.insert(workSessionStreamChunks).values({
      workSessionId: sessionId,
      seq: 1,
      kind: "event",
      visibility: "project_readers",
      payload: { seq: 1, kind: "event", visibility: "project_readers", summary: "hello" },
    });
    await database.db.insert(questions).values({
      id: randomUUID(),
      issueId: parentIssueId,
      projectId: pActiveId,
      workspaceId: ws.id,
      agentId: agent.id,
      runId,
      sessionId,
      question: "Proceed?",
      proposedFallback: "Yes",
      status: "answered",
      responseDeadlineAt: new Date(Date.now() + 3600_000),
      answer: "Go ahead",
      answeredByHumanId: owner.human.id,
      answeredAt: new Date(),
      resolvedAt: new Date(),
    });

    // Runner + ended dispatch + dispatch token + runner commands
    const hostId = randomUUID();
    await database.db.insert(runnerHosts).values({
      id: hostId,
      humanId: owner.human.id,
      displayName: "laptop",
      platform: "linux-x64",
      credentialHash: sha256("laptop-cred"),
    });
    const runnerId = randomUUID();
    await database.db.insert(runners).values({
      id: runnerId,
      hostId,
      workspaceId: ws.id,
      projectId: pActiveId,
      agentId: agent.id,
      displayName: "r1",
      repoFingerprint: sha256("repo-rich"),
    });
    const dispatchId = randomUUID();
    const attemptId = randomUUID();
    await database.db.insert(runnerDispatches).values({
      id: dispatchId,
      runnerId,
      workspaceId: ws.id,
      projectId: pActiveId,
      issueId: parentIssueId,
      requestedByHumanId: owner.human.id,
      agentId: agent.id,
      dispatchAttemptId: attemptId,
      state: "ended",
      runId,
      workSessionId: sessionId,
      acceptedAt: new Date(),
      endedAt: new Date(),
    });
    await database.db.insert(dispatchTokens).values({
      id: randomUUID(),
      tokenHash: sha256("dt-1"),
      runnerHostId: hostId,
      runnerId,
      dispatchId,
      dispatchAttemptId: attemptId,
      agentId: agent.id,
      workspaceId: ws.id,
      projectId: pActiveId,
      issueId: parentIssueId,
      runId,
      workSessionId: sessionId,
    });
    await database.db.insert(runnerCommands).values([
      {
        id: randomUUID(),
        runnerId,
        dispatchId,
        dispatchAttemptId: attemptId,
        seq: 1,
        kind: "dispatch",
        payload: {
          dispatchId,
          dispatchAttemptId: attemptId,
          issueId: parentIssueId,
          projectId: pActiveId,
          workspaceId: ws.id,
          agentId: agent.id,
        },
        expiresAt: new Date(Date.now() + 60_000),
      },
      {
        id: randomUUID(),
        runnerId,
        seq: 2,
        kind: "probe_catalog",
        payload: {},
        expiresAt: new Date(Date.now() + 60_000),
      },
    ]);

    // Inbound AND outbound project_transfer_authorizations
    await database.db.insert(projectTransferAuthorizations).values([
      {
        id: randomUUID(),
        projectId: pActiveId,
        sourceWorkspaceId: ws.id,
        destinationWorkspaceId: otherWs.id,
        authorizedByHumanId: owner.human.id,
        tokenHash: sha256("outbound-transfer"),
        status: "pending",
        expiresAt: new Date(Date.now() + 3600_000),
      },
      {
        id: randomUUID(),
        projectId: otherProjId,
        sourceWorkspaceId: otherWs.id,
        destinationWorkspaceId: ws.id,
        authorizedByHumanId: owner.human.id,
        tokenHash: sha256("inbound-transfer"),
        status: "pending",
        expiresAt: new Date(Date.now() + 3600_000),
      },
    ]);

    const mailBefore = sentMail.length;
    const res = await deletePath(`/api/workspaces/${ws.id}`, owner.cookie);
    expect(res.status).toBe(204);
    expect(sentMail.length).toBe(mailBefore);

    // Workspace and all its dependent rows are gone
    expect(await database.db.select().from(workspaces).where(eq(workspaces.id, ws.id))).toEqual([]);
    expect(
      await database.db
        .select()
        .from(workspaceOwnershipGuards)
        .where(eq(workspaceOwnershipGuards.workspaceId, ws.id)),
    ).toEqual([]);
    expect(
      await database.db
        .select()
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, ws.id)),
    ).toEqual([]);
    expect(
      await database.db.select().from(projects).where(eq(projects.workspaceId, ws.id)),
    ).toEqual([]);
    expect(
      await database.db
        .select()
        .from(projectTransferAuthorizations)
        .where(eq(projectTransferAuthorizations.sourceWorkspaceId, ws.id)),
    ).toEqual([]);
    expect(
      await database.db
        .select()
        .from(projectTransferAuthorizations)
        .where(eq(projectTransferAuthorizations.destinationWorkspaceId, ws.id)),
    ).toEqual([]);
    expect(
      await database.db
        .select()
        .from(workspaceEvents)
        .where(eq(workspaceEvents.workspaceId, ws.id)),
    ).toEqual([]);
    expect(
      await database.db
        .select()
        .from(workspaceInvitations)
        .where(eq(workspaceInvitations.workspaceId, ws.id)),
    ).toEqual([]);
    expect(
      await database.db.select().from(agentApiKeys).where(eq(agentApiKeys.workspaceId, ws.id)),
    ).toEqual([]);
    expect(
      await database.db
        .select()
        .from(agentApiKeyRequests)
        .where(eq(agentApiKeyRequests.workspaceId, ws.id)),
    ).toEqual([]);
    expect(
      await database.db.select().from(webhooks).where(eq(webhooks.workspaceId, ws.id)),
    ).toEqual([]);
    expect(await database.db.select().from(runs).where(eq(runs.workspaceId, ws.id))).toEqual([]);
    expect(await database.db.select().from(runners).where(eq(runners.workspaceId, ws.id))).toEqual(
      [],
    );

    // Invitation link is no longer valid
    await expectProblem(
      await getJson(`/api/workspace-invitations/preview?token=${encodeURIComponent(invToken)}`),
      400,
      "invitation_invalid",
    );

    // Released stored_objects are marked deleted; survivor stays active
    const objs = await database.db
      .select()
      .from(storedObjects)
      .where(inArray(storedObjects.id, [attachmentObjId, streamObjId, survivorObjId]));
    const byId = new Map(objs.map((o) => [o.id, o]));
    expect(byId.get(attachmentObjId)).toMatchObject({ status: "deleted" });
    expect(byId.get(attachmentObjId)?.deletedAt).not.toBeNull();
    expect(byId.get(streamObjId)).toMatchObject({ status: "deleted" });
    expect(byId.get(streamObjId)?.deletedAt).not.toBeNull();
    expect(byId.get(survivorObjId)).toMatchObject({ status: "active", deletedAt: null });

    // Other shared workspace, personal workspace, survivor project, personal issue, agent, and host survive
    expect((await getJson(`/api/workspaces/${otherWs.id}`, owner.cookie)).status).toBe(200);
    expect((await getJson(`/api/projects/${otherProjId}`, owner.cookie)).status).toBe(200);
    expect((await getJson(`/api/issues/${personalIssueId}`, member.cookie)).status).toBe(200);
    expect(await database.db.select().from(agents).where(eq(agents.id, agent.id))).toHaveLength(1);
    expect(
      await database.db.select().from(runnerHosts).where(eq(runnerHosts.id, hostId)),
    ).toHaveLength(1);
  });

  it("cleanly handles both source and destination workspace deletion after a project was transferred between workspaces", async () => {
    const owner = await bootstrapAdmin();
    const wSource1 = Workspace.parse(
      await (await postJson("/api/workspaces", { name: "Source 1" }, owner.cookie)).json(),
    );
    const wDest1 = Workspace.parse(
      await (await postJson("/api/workspaces", { name: "Dest 1" }, owner.cookie)).json(),
    );
    const p1Id = idOf(
      await (
        await postJson(
          `/api/workspaces/${wSource1.id}/projects`,
          { name: "Moved P1" },
          owner.cookie,
        )
      ).json(),
      "moved p1",
    );
    const p1IssueId = idOf(
      await (
        await postJson(`/api/projects/${p1Id}/issues`, { title: "P1 Issue" }, owner.cookie)
      ).json(),
      "p1 issue",
    );

    const agentId = randomUUID();
    await database.db.insert(agents).values({
      id: agentId,
      humanId: owner.human.id,
      name: "TransferAgent",
    });
    const oldRunId = randomUUID();
    await database.db.insert(runs).values({
      id: oldRunId,
      agentId,
      workspaceId: wSource1.id,
      status: "ended",
      endedAt: new Date(),
    });
    const oldStreamObj = await seedStoredObject("old-stream.jsonl");
    const oldSessionId = randomUUID();
    await database.db.insert(workSessions).values({
      id: oldSessionId,
      agentId,
      runId: oldRunId,
      workspaceId: wSource1.id,
      issueId: p1IssueId,
      status: "expired",
      leaseExpiresAt: new Date(Date.now() - 60_000),
      streamObjectId: oldStreamObj,
      endedAt: new Date(),
    });
    // Simulate historical post-transfer state: P1 moved to wDest1, questions.workspaceId updated to wDest1,
    // while historical session/run/access_event/webhook_delivery still reference wSource1.
    await database.db.update(projects).set({ workspaceId: wDest1.id }).where(eq(projects.id, p1Id));
    await database.db.update(issues).set({ needsInput: true }).where(eq(issues.id, p1IssueId));
    await database.db.insert(questions).values({
      id: randomUUID(),
      issueId: p1IssueId,
      projectId: p1Id,
      workspaceId: wDest1.id,
      agentId,
      runId: oldRunId,
      sessionId: oldSessionId,
      question: "Paused from old workspace?",
      proposedFallback: "Skip",
      status: "paused",
      responseDeadlineAt: new Date(Date.now() + 60_000),
      resolvedAt: new Date(),
    });
    await database.db.insert(projectAccessEvents).values({
      id: randomUUID(),
      projectId: p1Id,
      workspaceId: wSource1.id,
      actorHumanId: owner.human.id,
      subjectHumanId: owner.human.id,
      type: "project_access_granted",
      level: "manage",
      previousLevel: null,
    });
    const oldActId = randomUUID();
    await database.db.insert(projectActivity).values({
      id: oldActId,
      projectId: p1Id,
      type: "issue_created",
      actorHumanId: owner.human.id,
      issueId: p1IssueId,
      summary: "Created before transfer",
    });
    const oldHookId = randomUUID();
    await database.db.insert(webhooks).values({
      id: oldHookId,
      workspaceId: wSource1.id,
      url: "https://hooks.example.test/old",
      secretEncrypted: "enc",
      createdByHumanId: owner.human.id,
    });
    await database.db.insert(webhookDeliveries).values({
      id: randomUUID(),
      webhookId: oldHookId,
      event: "issue_created",
      activityId: oldActId,
      payload: {},
      status: "failed",
      lastError: "project_transferred",
    });
    const oldInvId = randomUUID();
    await database.db.insert(workspaceInvitations).values({
      id: oldInvId,
      workspaceId: wSource1.id,
      email: "old-inv@example.com",
      status: "accepted",
      tokenHash: sha256("old-inv"),
      invitedByHumanId: owner.human.id,
      expiresAt: new Date(Date.now() + 86_400_000),
      acceptedAt: new Date(),
    });
    await database.db.insert(workspaceInvitationGrants).values({
      id: randomUUID(),
      invitationId: oldInvId,
      projectId: p1Id,
      level: "read",
    });

    // Case A: Delete wSource1 (the old workspace) -> succeeds, P1 survives in wDest1, needsInput cleared
    expect((await deletePath(`/api/workspaces/${wSource1.id}`, owner.cookie)).status).toBe(204);
    expect((await getJson(`/api/projects/${p1Id}`, owner.cookie)).status).toBe(200);
    const [p1IssueAfter] = await database.db
      .select({ needsInput: issues.needsInput })
      .from(issues)
      .where(eq(issues.id, p1IssueId));
    expect(p1IssueAfter?.needsInput).toBe(false);

    // Case B: Now set up a second transfer from wSource2 -> wDest2 and delete wDest2 (the destination)
    const wSource2 = Workspace.parse(
      await (await postJson("/api/workspaces", { name: "Source 2" }, owner.cookie)).json(),
    );
    const wDest2 = Workspace.parse(
      await (await postJson("/api/workspaces", { name: "Dest 2" }, owner.cookie)).json(),
    );
    const p2Id = idOf(
      await (
        await postJson(
          `/api/workspaces/${wSource2.id}/projects`,
          { name: "Moved P2" },
          owner.cookie,
        )
      ).json(),
      "moved p2",
    );
    const p2IssueId = idOf(
      await (
        await postJson(`/api/projects/${p2Id}/issues`, { title: "P2 Issue" }, owner.cookie)
      ).json(),
      "p2 issue",
    );
    const src2RunId = randomUUID();
    await database.db.insert(runs).values({
      id: src2RunId,
      agentId,
      workspaceId: wSource2.id,
      status: "ended",
      endedAt: new Date(),
    });
    await database.db.insert(workSessions).values({
      id: randomUUID(),
      agentId,
      runId: src2RunId,
      workspaceId: wSource2.id,
      issueId: p2IssueId,
      status: "completed",
      leaseExpiresAt: new Date(Date.now() - 60_000),
      endedAt: new Date(),
    });
    const src2ActId = randomUUID();
    await database.db.insert(projectActivity).values({
      id: src2ActId,
      projectId: p2Id,
      type: "issue_created",
      actorHumanId: owner.human.id,
      issueId: p2IssueId,
      summary: "Created in source 2",
    });
    const src2HookId = randomUUID();
    await database.db.insert(webhooks).values({
      id: src2HookId,
      workspaceId: wSource2.id,
      url: "https://hooks.example.test/src2",
      secretEncrypted: "enc",
      createdByHumanId: owner.human.id,
    });
    await database.db.insert(webhookDeliveries).values({
      id: randomUUID(),
      webhookId: src2HookId,
      event: "issue_created",
      activityId: src2ActId,
      payload: {},
      status: "delivered",
      deliveredAt: new Date(),
    });
    await database.db.insert(projectAccessEvents).values({
      id: randomUUID(),
      projectId: p2Id,
      workspaceId: wSource2.id,
      actorHumanId: owner.human.id,
      subjectHumanId: owner.human.id,
      type: "project_access_granted",
      level: "manage",
      previousLevel: null,
    });
    const src2InvId = randomUUID();
    await database.db.insert(workspaceInvitations).values({
      id: src2InvId,
      workspaceId: wSource2.id,
      email: "src2-inv@example.com",
      status: "accepted",
      tokenHash: sha256("src2-inv"),
      invitedByHumanId: owner.human.id,
      expiresAt: new Date(Date.now() + 86_400_000),
      acceptedAt: new Date(),
    });
    await database.db.insert(workspaceInvitationGrants).values({
      id: randomUUID(),
      invitationId: src2InvId,
      projectId: p2Id,
      level: "read",
    });
    await database.db.update(projects).set({ workspaceId: wDest2.id }).where(eq(projects.id, p2Id));

    // Delete wDest2 -> succeeds cleanly without FK violations, and wSource2 + its run survive
    expect((await deletePath(`/api/workspaces/${wDest2.id}`, owner.cookie)).status).toBe(204);
    expect((await getJson(`/api/workspaces/${wSource2.id}`, owner.cookie)).status).toBe(200);
    expect(await database.db.select().from(runs).where(eq(runs.id, src2RunId))).toHaveLength(1);
  });

  it("serializes deleteWorkspace behind lock_workspace_ownership_writes() against concurrent mutations", async () => {
    const owner = await bootstrapAdmin();
    const ws = Workspace.parse(
      await (
        await postJson("/api/workspaces", { name: "Concurrent Lock WS" }, owner.cookie)
      ).json(),
    );

    let releaseLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });

    // Raw sql client is required here: Drizzle cannot hold an open connection
    // across an external barrier or query the pg_stat_activity system catalog.
    const holder = database.sql.begin(async (tx) => {
      await tx`select lock_workspace_ownership_writes()`;
      lockAcquired();
      await lockHeld;
    });
    await acquired;

    const deletePromise = deletePath(`/api/workspaces/${ws.id}`, owner.cookie);
    const renamePromise = patchJson(
      `/api/workspaces/${ws.id}`,
      { name: "Renamed While Deleting" },
      owner.cookie,
    );

    // Wait until at least one waiter is queued on lock_workspace_ownership_writes
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const waiters = await database.sql<{ count: string }[]>`
        select count(*)::text as count
        from pg_stat_activity
        where wait_event_type = 'Lock'
          and query ilike '%lock_workspace_ownership_writes%'
      `;
      if (Number(waiters[0]?.count ?? 0) >= 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    releaseLock();
    await holder;

    const [delRes, renRes] = await Promise.all([deletePromise, renamePromise]);
    expect(delRes.status).toBe(204);
    // Rename either committed first (200) or ran after deletion (404), never 500 or deadlock
    expect([200, 404]).toContain(renRes.status);
  });

  it("conforms to workspace deletion lock-order trace observed from pg_locks (spock trace)", async () => {
    const owner = await bootstrapAdmin();
    const ws = Workspace.parse(
      await (await postJson("/api/workspaces", { name: "Trace Delete WS" }, owner.cookie)).json(),
    );
    const dest = Workspace.parse(
      await (await postJson("/api/workspaces", { name: "Trace Delete Dest" }, owner.cookie)).json(),
    );
    const projectRes = await postJson(
      `/api/workspaces/${ws.id}/projects`,
      { name: "Trace delete project" },
      owner.cookie,
    );
    expect(projectRes.status).toBe(201);
    const projectId = idOf(await projectRes.json(), "project");
    const destProjectRes = await postJson(
      `/api/workspaces/${dest.id}/projects`,
      { name: "Trace destination project" },
      owner.cookie,
    );
    expect(destProjectRes.status).toBe(201);
    const destProjectId = idOf(await destProjectRes.json(), "destination project");
    const workspaceIssueRes = await postJson(
      `/api/projects/${projectId}/issues`,
      { title: "Workspace trace issue" },
      owner.cookie,
    );
    expect(workspaceIssueRes.status).toBe(201);
    const workspaceIssueId = idOf(await workspaceIssueRes.json(), "workspace issue");
    const externalIssueRes = await postJson(
      `/api/projects/${destProjectId}/issues`,
      { title: "External transferred trace issue" },
      owner.cookie,
    );
    expect(externalIssueRes.status).toBe(201);
    const externalIssueId = idOf(await externalIssueRes.json(), "external issue");
    const knowledgeRes = await postJson(
      `/api/projects/${projectId}/knowledge`,
      { title: "Trace knowledge", body: "trace knowledge body" },
      owner.cookie,
    );
    expect(knowledgeRes.status).toBe(201);

    const agentId = randomUUID();
    await database.db.insert(agents).values({
      id: agentId,
      humanId: owner.human.id,
      name: "Trace delete agent",
    });
    const runId = randomUUID();
    await database.db.insert(runs).values({
      id: runId,
      agentId,
      workspaceId: ws.id,
      status: "ended",
      endedAt: new Date(),
    });
    await database.db.insert(workSessions).values([
      {
        id: randomUUID(),
        agentId,
        runId,
        workspaceId: ws.id,
        issueId: workspaceIssueId,
        status: "expired",
        leaseExpiresAt: new Date(Date.now() - 60_000),
        endedAt: new Date(),
      },
      {
        id: randomUUID(),
        agentId,
        runId,
        workspaceId: ws.id,
        issueId: externalIssueId,
        status: "expired",
        leaseExpiresAt: new Date(Date.now() - 60_000),
        endedAt: new Date(),
      },
    ]);

    const objectId = randomUUID();
    await database.db.insert(storedObjects).values({
      id: objectId,
      key: `test/${objectId}/trace.bin`,
      status: "active",
      contentType: "text/plain",
      byteSize: 10,
      sha256: sha256("trace-attachment"),
    });
    await database.db.insert(attachments).values({
      id: randomUUID(),
      projectId,
      objectId,
      filename: "trace.txt",
      contentType: "text/plain",
      byteSize: 10,
      uploadedByHumanId: owner.human.id,
      unreferencedAt: null,
    });
    await database.db.insert(webhooks).values({
      id: randomUUID(),
      workspaceId: ws.id,
      url: "https://example.test/trace-delete",
      secretEncrypted: "test-secret",
      allProjects: true,
      allEvents: true,
      events: [],
      createdByHumanId: owner.human.id,
      updatedByHumanId: owner.human.id,
    });
    await database.db.insert(projectTransferAuthorizations).values({
      id: randomUUID(),
      projectId,
      sourceWorkspaceId: ws.id,
      destinationWorkspaceId: dest.id,
      authorizedByHumanId: owner.human.id,
      tokenHash: tokenHash(randomUUID()),
      status: "pending",
      expiresAt: sql`statement_timestamp() + interval '1 hour'`,
    });

    const issueBarrier = await holdRows((tx) =>
      tx.select({ id: issues.id }).from(issues).for("update"),
    );
    const sessionBarrier = await holdRows((tx) =>
      tx.select({ id: workSessions.id }).from(workSessions).for("update"),
    );
    const attachmentBarrier = await holdRows((tx) =>
      tx.select({ id: attachments.id }).from(attachments).for("update"),
    );
    const storedBarrier = await holdRows((tx) =>
      tx.select({ id: storedObjects.id }).from(storedObjects).for("update"),
    );

    const trace = createTrace(deleteTraceState(new Set(), "DIdle"));
    let deleting: Promise<Response> | undefined;
    try {
      const pendingDelete = Promise.resolve(deletePath(`/api/workspaces/${ws.id}`, owner.cookie));
      deleting = pendingDelete;

      const issuePid = await waitForLockedPid("%issues%for update%");
      trace.step(
        "delete_step_1",
        deleteTraceState(await observeDeleteLocks(issuePid, "issues"), "DAfterProject"),
      );
      issueBarrier.release();
      await issueBarrier.holding;

      const sessionPid = await waitForLockedPid("%work_sessions%for update%");
      trace.step(
        "delete_step_2",
        deleteTraceState(await observeDeleteLocks(sessionPid, "work_sessions"), "DAfterIssue"),
      );
      sessionBarrier.release();
      await sessionBarrier.holding;

      const attachmentPid = await waitForLockedPid("%attachments%for update%");
      trace.step(
        "delete_step_3",
        deleteTraceState(await observeDeleteLocks(attachmentPid, "attachments"), "DAfterSession"),
      );
      attachmentBarrier.release();
      await attachmentBarrier.holding;

      const storedPid = await waitForLockedPid("%stored_objects%for update%");
      trace.step(
        "delete_step_4",
        deleteTraceState(await observeDeleteLocks(storedPid, undefined), "DAfterAttachment"),
      );
      storedBarrier.release();
      await storedBarrier.holding;

      const deleted = await pendingDelete;
      expect(deleted.status).toBe(204);
      trace.step("delete_finish", deleteTraceState(new Set(), "DDone"));

      await expect(trace).toConformTo("spec/workspace_deletion.spock", {
        model: "safe_lock_order",
        requireAllFields: true,
      });
    } finally {
      issueBarrier.release();
      sessionBarrier.release();
      attachmentBarrier.release();
      storedBarrier.release();
      await Promise.allSettled([
        issueBarrier.holding,
        sessionBarrier.holding,
        attachmentBarrier.holding,
        storedBarrier.holding,
        deleting,
      ]);
    }
  });
});
