import { randomBytes, randomUUID } from "node:crypto";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  humanNotificationPreferences,
  humans,
  instanceSettings,
  issues,
  notifications,
  projectAccessGrants,
  projectActivity,
  projects,
  questions,
  runs,
  workSessions,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import { createDb, type Database } from "../../platform/db.ts";
import { createLogger } from "../../platform/log.ts";
import { migrate } from "../../platform/migrate.ts";
import { tokenHash } from "../../platform/tokens.ts";
import { createAccountsFeature } from "../accounts/index.ts";
import type { OutgoingMail } from "../settings/index.ts";
import { createSettingsFeature } from "../settings/index.ts";
import { createNotificationsFeature } from "./index.ts";

const SETUP_SECRET = "correct horse battery staple digest";
const PUBLIC_URL = "http://orrery.test";
const silentLogger = createLogger("error");

let pg: StartedPostgreSqlContainer;
let database: Database;
let notificationsFeature: ReturnType<typeof createNotificationsFeature>;
let delivered: OutgoingMail[] = [];
let deliverGate: Promise<void> | undefined;
let deliverStarted: (() => void) | undefined;
let failDelivery = false;

type Human = { id: string; email: string; handle: string };
type Workspace = { id: string };
type Project = { id: string; workspaceId: string; key: string; name: string };
type Issue = Project & { issueId: string; number: number; title: string };

let nextIssueNumber = 1;

beforeAll(async () => {
  pg = await new PostgreSqlContainer("postgres:18").start();
  database = createDb(pg.getConnectionUri());
  const migrationsDir = new URL("../../../../../db/migrations", import.meta.url).pathname;
  await migrate(database.sql, migrationsDir);

  const accounts = createAccountsFeature({
    db: database.db,
    setupSecret: SETUP_SECRET,
    publicUrl: PUBLIC_URL,
  });
  const settings = createSettingsFeature({
    db: database.db,
    publicUrl: PUBLIC_URL,
    encryptionKey: undefined,
    sessionReader: accounts.sessionReader,
    markEmailVerified: async () => {},
    log: silentLogger,
  });
  notificationsFeature = createNotificationsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    authenticate: async () => null,
    isSmtpConfigured: () => settings.smtpConfigured(),
    deliver: async (mail) => {
      delivered.push(mail);
      deliverStarted?.();
      if (deliverGate !== undefined) await deliverGate;
      if (failDelivery) throw new Error("simulated SMTP failure");
    },
    publicUrl: PUBLIC_URL,
    log: silentLogger,
  });
}, 120_000);

afterAll(async () => {
  await database?.sql.end();
  await pg?.stop();
});

afterEach(async () => {
  delivered = [];
  deliverGate = undefined;
  deliverStarted = undefined;
  failDelivery = false;
  await database.db.transaction(async (tx) => {
    await tx.execute(sql`delete from notifications`);
    await tx.execute(sql`delete from project_activity`);
    await tx.execute(sql`delete from questions`);
    await tx.execute(sql`delete from work_sessions`);
    await tx.execute(sql`delete from runs`);
    await tx.execute(sql`delete from agents`);
    await tx.execute(sql`delete from project_access_grants`);
    await tx.execute(sql`delete from issues`);
    await tx.execute(sql`delete from projects`);
    await tx.execute(sql`delete from workspace_memberships`);
    await tx.execute(sql`delete from workspaces`);
    await tx.execute(sql`delete from human_notification_preferences`);
    await tx.execute(sql`delete from instance_settings`);
    await tx.execute(sql`delete from humans`);
  });
});

async function insertHuman(label: string, options: { deactivated?: boolean } = {}): Promise<Human> {
  const suffix = randomUUID().slice(0, 8);
  const [row] = await database.db
    .insert(humans)
    .values({
      id: randomUUID(),
      email: `${label}-${suffix}@orrery.test`,
      handle: `h-${suffix}`,
      passwordHash: tokenHash(randomBytes(16).toString("hex")),
      emailVerifiedAt: new Date(),
      deactivatedAt: options.deactivated === true ? new Date() : null,
    })
    .returning();
  if (row === undefined) throw new Error("human not inserted");
  return { id: row.id, email: row.email, handle: row.handle ?? `h-${suffix}` };
}

async function insertSharedWorkspace(owner: Human): Promise<Workspace> {
  const id = randomUUID();
  await database.db.transaction(async (tx) => {
    await tx.insert(workspaces).values({
      id,
      kind: "shared",
      name: `Digest team ${id.slice(0, 8)}`,
    });
    await tx.insert(workspaceMemberships).values({
      id: randomUUID(),
      workspaceId: id,
      humanId: owner.id,
      isOwner: true,
    });
  });
  return { id };
}

async function insertPersonalWorkspace(owner: Human): Promise<Workspace> {
  const id = randomUUID();
  await database.db.insert(workspaces).values({
    id,
    kind: "personal",
    name: `Digest personal ${id.slice(0, 8)}`,
    personalOwnerHumanId: owner.id,
  });
  return { id };
}

async function addMember(
  workspaceId: string,
  humanId: string,
  options: { isOwner?: boolean; suspendedAt?: Date | null } = {},
) {
  await database.db.insert(workspaceMemberships).values({
    id: randomUUID(),
    workspaceId,
    humanId,
    isOwner: options.isOwner ?? false,
    suspendedAt: options.suspendedAt ?? null,
  });
}

async function insertProject(
  workspace: Workspace,
  createdBy: Human,
  name: string,
  options: { deleted?: boolean; fallbackPolicy?: "require_human" | "fallback_allowed" } = {},
): Promise<Project> {
  const id = randomUUID();
  const key = `D${id.replaceAll("-", "").slice(0, 8).toUpperCase()}`;
  await database.db.insert(projects).values({
    id,
    workspaceId: workspace.id,
    name,
    key,
    createdByHumanId: createdBy.id,
    fallbackPolicy: options.fallbackPolicy ?? "require_human",
    deletedAt: options.deleted === true ? new Date() : null,
    deletedByHumanId: options.deleted === true ? createdBy.id : null,
  });
  return { id, workspaceId: workspace.id, key, name };
}

async function grant(
  project: Project,
  humanId: string,
  level: "read" | "contribute" | "manage",
  grantedBy: Human,
) {
  await database.db.insert(projectAccessGrants).values({
    id: randomUUID(),
    projectId: project.id,
    humanId,
    level,
    grantedByHumanId: grantedBy.id,
  });
}

async function insertIssue(
  project: Project,
  author: Human,
  options: {
    title: string;
    status?: "backlog" | "todo" | "in_progress" | "review" | "done" | "cancelled";
    assignee?: Human;
    needsInput?: boolean;
    deleted?: boolean;
    updatedAt?: Date;
  },
): Promise<Issue> {
  const id = randomUUID();
  const number = nextIssueNumber++;
  const status = options.status ?? "todo";
  const timestamp = options.updatedAt ?? new Date();
  await database.db.insert(issues).values({
    id,
    projectId: project.id,
    number,
    title: options.title,
    body: "",
    status,
    priority: "none",
    sortOrder: number,
    needsInput: options.needsInput ?? false,
    assigneeHumanId: options.assignee?.id ?? null,
    createdByHumanId: author.id,
    updatedByHumanId: author.id,
    createdAt: timestamp,
    updatedAt: timestamp,
    closedAt: status === "done" || status === "cancelled" ? timestamp : null,
    deletedAt: options.deleted === true ? timestamp : null,
    deletedByHumanId: options.deleted === true ? author.id : null,
  });
  return { ...project, issueId: id, number, title: options.title };
}

async function insertQuestion(
  project: Project,
  issue: Issue,
  owner: Human,
  questionText: string,
  options: {
    proposedFallback?: string;
    status?: "open" | "paused" | "fallback_used";
    createdAt?: Date;
    deadline?: Date;
  } = {},
) {
  const agentId = randomUUID();
  await database.db.insert(agents).values({
    id: agentId,
    humanId: owner.id,
    name: `digest-agent-${agentId.slice(0, 8)}`,
  });
  const runId = randomUUID();
  await database.db.insert(runs).values({
    id: runId,
    agentId,
    workspaceId: project.workspaceId,
    status: "active",
  });
  const sessionId = randomUUID();
  const createdAt = options.createdAt ?? new Date("2026-01-01T00:00:00.000Z");
  await database.db.insert(workSessions).values({
    id: sessionId,
    agentId,
    runId,
    workspaceId: project.workspaceId,
    issueId: issue.issueId,
    status: "active",
    leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    createdAt,
    updatedAt: createdAt,
  });
  const status = options.status ?? "open";
  await database.db.insert(questions).values({
    id: randomUUID(),
    issueId: issue.issueId,
    projectId: project.id,
    workspaceId: project.workspaceId,
    agentId,
    runId,
    sessionId,
    question: questionText,
    proposedFallback: options.proposedFallback ?? "Use the default",
    status,
    responseDeadlineAt: options.deadline ?? new Date("2099-01-01T00:00:00.000Z"),
    createdAt,
    resolvedAt: status === "open" ? null : createdAt,
  });
}

async function insertNotification(
  project: Project,
  issue: Issue,
  recipient: Human,
  author: Human,
  summary: string,
  options: { readAt?: Date | null; createdAt?: Date } = {},
) {
  const activityId = randomUUID();
  const createdAt = options.createdAt ?? new Date();
  await database.db.insert(projectActivity).values({
    id: activityId,
    projectId: project.id,
    issueId: issue.issueId,
    type: "issue_edited",
    actorHumanId: author.id,
    summary: "Activity for a digest notification",
    createdAt,
  });
  await database.db.insert(notifications).values({
    id: randomUUID(),
    humanId: recipient.id,
    projectId: project.id,
    issueId: issue.issueId,
    activityId,
    kind: "issue_mentioned",
    summary,
    readAt: options.readAt ?? null,
    createdAt,
  });
}

async function insertPreferences(
  human: Human,
  options: {
    enabled?: boolean;
    hour?: number;
    lastDigestUtcDate?: string | null;
    lastDigestSentAt?: Date | null;
  } = {},
) {
  await database.db.insert(humanNotificationPreferences).values({
    humanId: human.id,
    dailyDigestEnabled: options.enabled ?? true,
    dailyDigestHourUtc: options.hour ?? 8,
    lastDigestUtcDate: options.lastDigestUtcDate ?? null,
    lastDigestSentAt: options.lastDigestSentAt ?? null,
  });
}

async function configureSmtp(owner: Human) {
  await database.db.insert(instanceSettings).values({
    id: true,
    smtpHost: "smtp.orrery.test",
    smtpPort: 587,
    smtpSecurity: "starttls",
    smtpUsername: null,
    smtpPasswordEncrypted: null,
    smtpFrom: "digest@orrery.test",
    updatedByHumanId: owner.id,
  });
}

async function preferencesOf(human: Human) {
  const [row] = await database.db
    .select()
    .from(humanNotificationPreferences)
    .where(eq(humanNotificationPreferences.humanId, human.id));
  return row;
}

async function pendingNotificationFor(human: Human, label: string) {
  const workspace = await insertPersonalWorkspace(human);
  const project = await insertProject(workspace, human, `${label} project`);
  const issue = await insertIssue(project, human, {
    title: `${label} issue`,
    status: "todo",
  });
  await insertNotification(project, issue, human, human, `${label} notification`);
  return { workspace, project, issue };
}

describe("daily summary digest worker", () => {
  it("sends one digest with open questions, Review queue handoffs, and unread notifications and claims the UTC day", async () => {
    const owner = await insertHuman("digest-owner");
    const member = await insertHuman("digest-member");
    await configureSmtp(owner);
    const workspace = await insertSharedWorkspace(owner);
    await addMember(workspace.id, member.id);
    const project = await insertProject(workspace, owner, "Digest readable project");
    await grant(project, member.id, "contribute", owner);
    await insertPreferences(member, { hour: 8 });

    const reviewIssue = await insertIssue(project, owner, {
      title: "Review the export",
      status: "review",
      assignee: member,
      needsInput: false,
    });
    const questionIssue = await insertIssue(project, owner, {
      title: "Choose a migration path",
      status: "in_progress",
    });
    await insertQuestion(project, questionIssue, owner, "Which database should we use?", {
      proposedFallback: "Postgres 18",
    });
    await insertNotification(
      project,
      reviewIssue,
      member,
      owner,
      "You were mentioned on the export review",
    );

    const now = new Date("2026-01-02T10:00:00.000Z");
    const result = await notificationsFeature.runDailyDigest(now);
    expect(result).toEqual({ delivered: 1, skipped: 0, failed: 0 });
    expect(delivered).toHaveLength(1);
    const mail = delivered[0]!;
    expect(mail.to).toBe(member.email);
    expect(mail.subject).toMatch(/daily summary/i);
    expect(mail.text).toContain("Which database should we use?");
    expect(mail.text).toContain("Postgres 18");
    expect(mail.text).toContain("Review the export");
    expect(mail.text).toContain(`${project.key}-${reviewIssue.number}`);
    expect(mail.text).toContain("You were mentioned on the export review");
    expect(mail.html).toContain("Which database should we use?");

    const preferences = await preferencesOf(member);
    expect(preferences?.lastDigestUtcDate).toBe("2026-01-02");
    expect(preferences?.lastDigestSentAt).toBeInstanceOf(Date);
    expect(preferences?.lastDigestSentAt).not.toBeNull();

    const duplicate = await notificationsFeature.runDailyDigest(
      new Date("2026-01-02T23:00:00.000Z"),
    );
    expect(duplicate).toEqual({ delivered: 0, skipped: 0, failed: 0 });
    expect(delivered).toHaveLength(1);
  });

  it("filters digest sections by live Read access and non-trashed projects and issues", async () => {
    const owner = await insertHuman("access-owner");
    const reader = await insertHuman("access-reader");
    await configureSmtp(owner);
    const workspace = await insertSharedWorkspace(owner);
    await addMember(workspace.id, reader.id);
    await insertPreferences(reader, { hour: 8 });

    const readable = await insertProject(workspace, owner, "Readable project");
    await grant(readable, reader.id, "read", owner);
    const readableReview = await insertIssue(readable, owner, {
      title: "Readable review item",
      status: "review",
    });
    const readableQuestionIssue = await insertIssue(readable, owner, {
      title: "Readable question issue",
      status: "in_progress",
    });
    await insertQuestion(readable, readableQuestionIssue, owner, "Readable open question");
    await insertNotification(
      readable,
      readableReview,
      reader,
      owner,
      "Readable unread notification",
    );

    const personal = await insertPersonalWorkspace(reader);
    const personalProject = await insertProject(personal, reader, "Personal project");
    await insertIssue(personalProject, reader, {
      title: "Personal review item",
      status: "review",
    });

    const ungranted = await insertProject(workspace, owner, "Ungranted project");
    const hiddenReview = await insertIssue(ungranted, owner, {
      title: "Hidden review item",
      status: "review",
    });
    const hiddenQuestionIssue = await insertIssue(ungranted, owner, {
      title: "Hidden question issue",
      status: "in_progress",
    });
    await insertQuestion(ungranted, hiddenQuestionIssue, owner, "Hidden open question");
    await insertNotification(ungranted, hiddenReview, reader, owner, "Hidden unread notification");

    const trashedProject = await insertProject(workspace, owner, "Trashed project", {
      deleted: true,
    });
    await grant(trashedProject, reader.id, "read", owner);
    const trashedProjectIssue = await insertIssue(trashedProject, owner, {
      title: "Trashed project review",
      status: "review",
    });
    await insertNotification(
      trashedProject,
      trashedProjectIssue,
      reader,
      owner,
      "Trashed project notification",
    );
    const trashedProjectQuestionIssue = await insertIssue(trashedProject, owner, {
      title: "Trashed project question issue",
      status: "in_progress",
    });
    await insertQuestion(
      trashedProject,
      trashedProjectQuestionIssue,
      owner,
      "Trashed project question",
    );

    const trashedIssue = await insertIssue(readable, owner, {
      title: "Trashed issue review",
      status: "review",
      deleted: true,
    });
    await insertNotification(readable, trashedIssue, reader, owner, "Trashed issue notification");
    const trashedQuestionIssue = await insertIssue(readable, owner, {
      title: "Trashed issue question issue",
      status: "in_progress",
      deleted: true,
    });
    await insertQuestion(readable, trashedQuestionIssue, owner, "Trashed issue question");

    const suspendedWorkspace = await insertSharedWorkspace(owner);
    await addMember(suspendedWorkspace.id, reader.id);
    const suspendedProject = await insertProject(
      suspendedWorkspace,
      owner,
      "Suspended workspace project",
    );
    await grant(suspendedProject, reader.id, "contribute", owner);
    await database.db
      .update(workspaceMemberships)
      .set({ suspendedAt: new Date() })
      .where(
        and(
          eq(workspaceMemberships.workspaceId, suspendedWorkspace.id),
          eq(workspaceMemberships.humanId, reader.id),
        ),
      );
    await insertIssue(suspendedProject, owner, {
      title: "Suspended workspace review",
      status: "review",
    });

    const result = await notificationsFeature.runDailyDigest(new Date("2026-01-02T10:00:00.000Z"));
    expect(result).toEqual({ delivered: 1, skipped: 0, failed: 0 });
    expect(delivered).toHaveLength(1);
    const text = delivered[0]!.text;
    expect(text).not.toContain("Readable open question");
    expect(text).toContain("Readable review item");
    expect(text).toContain("Readable unread notification");
    expect(text).toContain("Personal review item");
    for (const hidden of [
      "Hidden open question",
      "Hidden review item",
      "Hidden unread notification",
      "Trashed project review",
      "Trashed project notification",
      "Trashed project question",
      "Trashed issue review",
      "Trashed issue notification",
      "Trashed issue question",
      "Suspended workspace review",
    ]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("never includes deactivated humans or humans with dailyDigestEnabled false", async () => {
    const owner = await insertHuman("toggle-owner");
    await configureSmtp(owner);
    const deactivated = await insertHuman("deactivated", { deactivated: true });
    await insertPreferences(deactivated, { hour: 8 });
    await pendingNotificationFor(deactivated, "Deactivated");
    const disabled = await insertHuman("disabled");
    await insertPreferences(disabled, { enabled: false, hour: 0 });
    await pendingNotificationFor(disabled, "Disabled");

    const result = await notificationsFeature.runDailyDigest(new Date("2026-01-02T10:00:00.000Z"));
    expect(result).toEqual({ delivered: 0, skipped: 0, failed: 0 });
    expect(delivered).toHaveLength(0);
    expect((await preferencesOf(deactivated))?.lastDigestUtcDate).toBeNull();
    expect((await preferencesOf(disabled))?.lastDigestUtcDate).toBeNull();
  });

  it("no-ops before claiming preferences when SMTP is unconfigured", async () => {
    const owner = await insertHuman("unconfigured-owner");
    const human = await insertHuman("unconfigured-recipient");
    await insertPreferences(human, { hour: 8 });
    await pendingNotificationFor(human, "Unconfigured");

    const result = await notificationsFeature.runDailyDigest(new Date("2026-01-02T10:00:00.000Z"));
    expect(result).toEqual({ delivered: 0, skipped: 0, failed: 0 });
    expect(delivered).toHaveLength(0);
    const preferences = await preferencesOf(human);
    expect(preferences?.lastDigestUtcDate).toBeNull();
    expect(preferences?.lastDigestSentAt).toBeNull();
    void owner;
  });

  it("skips empty digests without changing digest timestamps", async () => {
    const owner = await insertHuman("empty-owner");
    await configureSmtp(owner);
    const human = await insertHuman("empty-human");
    await insertPreferences(human, { hour: 8 });
    const personal = await insertPersonalWorkspace(human);
    const fallbackProject = await insertProject(personal, human, "Fallback project", {
      fallbackPolicy: "fallback_allowed",
    });
    const todoIssue = await insertIssue(fallbackProject, human, {
      title: "Only todo work",
      status: "todo",
    });
    await insertNotification(fallbackProject, todoIssue, human, human, "Already read", {
      readAt: new Date("2026-01-01T12:00:00.000Z"),
    });
    const questionIssue = await insertIssue(fallbackProject, human, {
      title: "Fallback resolved issue",
      status: "in_progress",
    });
    await insertQuestion(fallbackProject, questionIssue, human, "Deadline already passed", {
      status: "open",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      deadline: new Date("2026-01-01T01:00:00.000Z"),
    });

    const result = await notificationsFeature.runDailyDigest(new Date("2026-01-02T10:00:00.000Z"));
    expect(result).toEqual({ delivered: 0, skipped: 1, failed: 0 });
    expect(delivered).toHaveLength(0);
    const preferences = await preferencesOf(human);
    expect(preferences?.lastDigestUtcDate).toBeNull();
    expect(preferences?.lastDigestSentAt).toBeNull();
  });

  it("claims the UTC day before calling deliver so concurrent ticks never duplicate", async () => {
    const owner = await insertHuman("concurrent-owner");
    const human = await insertHuman("concurrent-human");
    await configureSmtp(owner);
    await insertPreferences(human, { hour: 8 });
    await pendingNotificationFor(human, "Concurrent");

    let started!: () => void;
    const deliverStartedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    deliverStarted = started;
    let releaseDelivery!: () => void;
    deliverGate = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });

    const now = new Date("2026-01-02T10:00:00.000Z");
    const firstTick = notificationsFeature.runDailyDigest(now);
    await deliverStartedPromise;
    expect(delivered).toHaveLength(1);
    const claimedBeforeDeliver = await preferencesOf(human);
    expect(claimedBeforeDeliver?.lastDigestUtcDate).toBe("2026-01-02");
    expect(claimedBeforeDeliver?.lastDigestSentAt).not.toBeNull();

    const overlapping = await Promise.all([
      notificationsFeature.runDailyDigest(now),
      notificationsFeature.runDailyDigest(now),
    ]);
    expect(overlapping).toEqual([
      { delivered: 0, skipped: 0, failed: 0 },
      { delivered: 0, skipped: 0, failed: 0 },
    ]);
    expect(delivered).toHaveLength(1);
    releaseDelivery();
    expect(await firstTick).toEqual({ delivered: 1, skipped: 0, failed: 0 });
  });

  it("skips preference rows locked by another transaction and sends after the lock is released", async () => {
    const owner = await insertHuman("locked-owner");
    const human = await insertHuman("locked-human");
    await configureSmtp(owner);
    await insertPreferences(human, { hour: 8 });
    await pendingNotificationFor(human, "Locked");

    let lockAcquired!: () => void;
    const locked = new Promise<void>((resolve) => {
      lockAcquired = resolve;
    });
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const holder = database.sql.begin(async (tx) => {
      await tx`
        select human_id from human_notification_preferences
        where human_id = ${human.id}
        for update
      `;
      lockAcquired();
      await lockGate;
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await locked;
      const skipped = await Promise.race([
        notificationsFeature.runDailyDigest(new Date("2026-01-02T10:00:00.000Z")),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("digest tick blocked on locked row")), 1000);
        }),
      ]);
      expect(skipped).toEqual({ delivered: 0, skipped: 0, failed: 0 });
      expect(delivered).toHaveLength(0);
      expect((await preferencesOf(human))?.lastDigestUtcDate).toBeNull();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      releaseLock();
      await holder;
    }

    const sent = await notificationsFeature.runDailyDigest(new Date("2026-01-02T10:00:00.000Z"));
    expect(sent).toEqual({ delivered: 1, skipped: 0, failed: 0 });
    expect(delivered).toHaveLength(1);
    expect((await preferencesOf(human))?.lastDigestUtcDate).toBe("2026-01-02");
  });

  it("deduplicates by UTC calendar date so a delayed Day 1 never drifts Day 2 delivery", async () => {
    const owner = await insertHuman("date-owner");
    const human = await insertHuman("date-human");
    await configureSmtp(owner);
    await insertPreferences(human, { hour: 8 });
    await pendingNotificationFor(human, "Calendar");

    const day1Delayed = await notificationsFeature.runDailyDigest(
      new Date("2026-03-01T15:30:00.000Z"),
    );
    expect(day1Delayed).toEqual({ delivered: 1, skipped: 0, failed: 0 });
    expect((await preferencesOf(human))?.lastDigestUtcDate).toBe("2026-03-01");

    const day1Late = await notificationsFeature.runDailyDigest(
      new Date("2026-03-01T23:00:00.000Z"),
    );
    expect(day1Late).toEqual({ delivered: 0, skipped: 0, failed: 0 });

    const day2TooEarly = await notificationsFeature.runDailyDigest(
      new Date("2026-03-02T07:59:00.000Z"),
    );
    expect(day2TooEarly).toEqual({ delivered: 0, skipped: 0, failed: 0 });
    expect((await preferencesOf(human))?.lastDigestUtcDate).toBe("2026-03-01");

    const day2OnTime = await notificationsFeature.runDailyDigest(
      new Date("2026-03-02T08:00:00.000Z"),
    );
    expect(day2OnTime).toEqual({ delivered: 1, skipped: 0, failed: 0 });
    expect(delivered).toHaveLength(2);
    expect((await preferencesOf(human))?.lastDigestUtcDate).toBe("2026-03-02");
  });

  it("keeps the UTC-day claim when mail delivery fails so the day is never retried", async () => {
    const owner = await insertHuman("failure-owner");
    const human = await insertHuman("failure-human");
    await configureSmtp(owner);
    await insertPreferences(human, { hour: 8 });
    await pendingNotificationFor(human, "Failure");
    failDelivery = true;

    const now = new Date("2026-01-02T10:00:00.000Z");
    const failed = await notificationsFeature.runDailyDigest(now);
    expect(failed).toEqual({ delivered: 0, skipped: 0, failed: 1 });
    expect(delivered).toHaveLength(1);
    expect((await preferencesOf(human))?.lastDigestUtcDate).toBe("2026-01-02");

    const retry = await notificationsFeature.runDailyDigest(now);
    expect(retry).toEqual({ delivered: 0, skipped: 0, failed: 0 });
    expect(delivered).toHaveLength(1);
  });

  it("starts and stops the background worker cleanly", async () => {
    expect(notificationsFeature.stop).toBeTypeOf("function");
    notificationsFeature.startBackgroundTasks?.();
    notificationsFeature.startBackgroundTasks?.();
    await notificationsFeature.stop?.();
    notificationsFeature.startBackgroundTasks?.();
    await notificationsFeature.stop?.();
  });
});
