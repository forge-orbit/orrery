import { randomUUID } from "node:crypto";
import {
  NotificationKind,
  QuestionStatus,
  type NotificationPreferences,
  type NotificationsResponse,
  type UpdateNotificationPreferencesRequest,
} from "@orrery/contract";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { z } from "zod";
import {
  agents,
  humanNotificationPreferences,
  humans,
  instanceSettings,
  issues,
  notifications,
  projectAccessGrants,
  projects,
  questions,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import type { DbTransaction } from "../../platform/db.ts";
import { errorNameAndCode } from "../../platform/errors.ts";
import { lockRows } from "../../platform/locks.ts";
import type { Logger } from "../../platform/log.ts";
import type { WorkActor } from "../projects/index.ts";
import { renderEmail, type OutgoingMail } from "../settings/index.ts";

export type NotificationsErrorKind =
  | "not_signed_in"
  | "agents_cannot_use_notifications"
  | "invalid_cursor"
  | "notification_not_found";

const messages: Record<NotificationsErrorKind, string> = {
  not_signed_in: "Sign in as a human to read notifications.",
  agents_cannot_use_notifications: "Only humans may use notifications.",
  invalid_cursor: "The pagination cursor is invalid.",
  notification_not_found: "No such notification is accessible to the caller.",
};

export class NotificationsError extends Error {
  readonly kind: NotificationsErrorKind;

  constructor(kind: NotificationsErrorKind) {
    super(messages[kind]);
    this.name = "NotificationsError";
    this.kind = kind;
  }
}

export interface NotificationsDeps {
  db: PostgresJsDatabase;
  isSmtpConfigured?: () => Promise<boolean>;
  deliver?: (mail: OutgoingMail) => Promise<void>;
  publicUrl?: string;
  log?: Logger;
}

export interface DailyDigestTickResult {
  delivered: number;
  skipped: number;
  failed: number;
}

export interface ActivityNotificationInput {
  activityId: string;
  projectId: string;
  issueId: string;
  kind: NotificationKind;
  summary: string;
  actorHumanId?: string | null;
  actorAgentId?: string | null;
  /** Handles struck from a Markdown body; only Humans with live Read access are notified. */
  mentionHandles?: readonly string[];
  /**
   * Explicit result recipients (#410: requester and current assignee). When
   * supplied these replace the default assignee/owner/creator audience; every
   * recipient is still live-filtered for active account and project Read.
   */
  recipientHumanIds?: readonly string[];
}

/**
 * Writes the notifications for a project activity inside the very same transaction that
 * wrote the activity row. Every feature that records a notifiable activity calls this.
 */
export type NotifyActivity = (tx: DbTransaction, input: ActivityNotificationInput) => Promise<void>;

export interface ListNotificationsInput {
  unreadOnly?: boolean;
  limit?: number;
  cursor?: string | null;
}

export interface NotificationsService {
  createForActivity: NotifyActivity;
  list(actor: WorkActor | null, input?: ListNotificationsInput): Promise<NotificationsResponse>;
  markRead(actor: WorkActor | null, notificationId: string): Promise<void>;
  markAllRead(actor: WorkActor | null): Promise<number>;
  prune(): Promise<number>;
  preferences(actor: WorkActor | null): Promise<NotificationPreferences>;
  updatePreferences(
    actor: WorkActor | null,
    input: UpdateNotificationPreferencesRequest,
  ): Promise<NotificationPreferences>;
  runDailyDigest(now?: Date): Promise<DailyDigestTickResult>;
}

const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  notifyOnQuestion: true,
  notifyOnHandoff: true,
  dailyDigestEnabled: false,
  dailyDigestHourUtc: 8,
  lastDigestUtcDate: null,
  lastDigestSentAt: null,
};

type PreferencesRunner = PostgresJsDatabase | DbTransaction;

function toNotificationPreferences(
  row: typeof humanNotificationPreferences.$inferSelect,
): NotificationPreferences {
  return {
    notifyOnQuestion: row.notifyOnQuestion,
    notifyOnHandoff: row.notifyOnHandoff,
    dailyDigestEnabled: row.dailyDigestEnabled,
    dailyDigestHourUtc: row.dailyDigestHourUtc,
    lastDigestUtcDate: row.lastDigestUtcDate,
    lastDigestSentAt: row.lastDigestSentAt?.toISOString() ?? null,
  };
}

/**
 * Read a human's alert choices, resolving the lazy default row when none was
 * stored. This is a plain read: callers may run it inside a transaction after
 * acquiring row locks, so it must never take a lock of its own.
 */
export async function readNotificationPreferences(
  runner: PreferencesRunner,
  humanId: string,
): Promise<NotificationPreferences> {
  const [row] = await runner
    .select()
    .from(humanNotificationPreferences)
    .where(eq(humanNotificationPreferences.humanId, humanId))
    .limit(1);
  return row === undefined ? DEFAULT_NOTIFICATION_PREFERENCES : toNotificationPreferences(row);
}

const Cursor = z.object({ createdAt: z.iso.datetime(), id: z.string().min(1) });
type Cursor = z.infer<typeof Cursor>;

const encodeCursor = (row: { createdAtCursor: string; id: string }): string =>
  Buffer.from(JSON.stringify({ createdAt: row.createdAtCursor, id: row.id }), "utf8").toString(
    "base64url",
  );

function decodeCursor(value: string): Cursor {
  try {
    return Cursor.parse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown);
  } catch {
    throw new NotificationsError("invalid_cursor");
  }
}

function requireHumanId(actor: WorkActor | null): string {
  if (actor === null) throw new NotificationsError("not_signed_in");
  if (actor.kind === "agent") throw new NotificationsError("agents_cannot_use_notifications");
  return actor.account.humanId;
}

async function callerIsActive(tx: DbTransaction, humanId: string): Promise<boolean> {
  const [caller] = await tx
    .select({ id: humans.id })
    .from(humans)
    .where(and(eq(humans.id, humanId), isNull(humans.deactivatedAt)))
    .limit(1);
  return caller !== undefined;
}

/**
 * Live Read access resolved in SQL through the notification's current project and workspace:
 * a personal-workspace owner, or an active (non-suspended) shared-workspace owner/member with
 * a project grant. Project transfers are reflected immediately because the join uses the
 * project's current workspace_id; there is no denormalized workspace id to go stale.
 */
const projectAccessSql = (
  humanId: string | SQLWrapper,
  levels: readonly ("read" | "contribute" | "manage")[],
) => {
  const levelList = sql.raw(levels.map((level) => `'${level}'`).join(", "));
  return sql`${projects.deletedAt} is null and exists (
    select 1 from ${workspaces}
    where ${workspaces.id} = ${projects.workspaceId}
      and (
        ${workspaces.personalOwnerHumanId} = ${humanId}
        or exists (
          select 1 from ${workspaceMemberships}
          where ${workspaceMemberships.workspaceId} = ${workspaces.id}
            and ${workspaceMemberships.humanId} = ${humanId}
            and ${workspaceMemberships.suspendedAt} is null
            and (
              ${workspaceMemberships.isOwner} = true
              or exists (
                select 1 from ${projectAccessGrants}
                where ${projectAccessGrants.projectId} = ${projects.id}
                  and ${projectAccessGrants.humanId} = ${humanId}
                  and ${projectAccessGrants.level} in (${levelList})
              )
            )
        )
      )
  )`;
};

const readableAccess = (humanId: string | SQLWrapper) =>
  projectAccessSql(humanId, ["read", "contribute", "manage"]);

const actionableAccess = (humanId: string | SQLWrapper) =>
  projectAccessSql(humanId, ["contribute", "manage"]);

const createForActivity: NotifyActivity = async (tx, input) => {
  const [issue] = await tx
    .select({
      assigneeHumanId: issues.assigneeHumanId,
      createdByHumanId: issues.createdByHumanId,
    })
    .from(issues)
    .where(eq(issues.id, input.issueId))
    .limit(1);
  if (issue === undefined) return;

  const isMention = input.kind === "issue_mentioned";
  const mentionedIds = new Set<string>();
  if (input.mentionHandles !== undefined && input.mentionHandles.length > 0) {
    const handles = [...new Set(input.mentionHandles.map((handle) => handle.toLowerCase()))];
    const mentioned = await tx
      .select({ id: humans.id })
      .from(humans)
      .where(and(inArray(sql`lower(${humans.handle})`, handles), isNull(humans.deactivatedAt)));
    for (const { id } of mentioned) mentionedIds.add(id);
  }

  const recipients = new Set<string>();
  if (input.recipientHumanIds !== undefined) {
    for (const humanId of input.recipientHumanIds) recipients.add(humanId);
  } else {
    if (!isMention && input.actorAgentId !== null && input.actorAgentId !== undefined) {
      const [owner] = await tx
        .select({ humanId: agents.humanId })
        .from(agents)
        .where(eq(agents.id, input.actorAgentId))
        .limit(1);
      if (owner !== undefined) recipients.add(owner.humanId);
    }
    // An `issue_mentioned` notification is only for the handles actually written:
    // an unmentioned assignee must never receive one.
    if (!isMention && issue.assigneeHumanId !== null) {
      recipients.add(issue.assigneeHumanId);
    }
    // A handoff with no human assignee also notifies the issue's human creator (if any).
    if (
      input.kind === "handoff" &&
      issue.assigneeHumanId === null &&
      issue.createdByHumanId !== null
    ) {
      recipients.add(issue.createdByHumanId);
    }
    for (const humanId of mentionedIds) recipients.add(humanId);
  }

  // Never notify the human who caused the event, even when they mentioned themselves.
  // An agent's owner is not auto-added for a mention, so an explicit @mention of that
  // owner is delivered; for all other events the owner remains a recipient as before.
  if (input.actorHumanId !== null && input.actorHumanId !== undefined) {
    recipients.delete(input.actorHumanId);
  }
  if (recipients.size === 0) return;

  const live = await tx
    .select({ id: humans.id })
    .from(humans)
    .innerJoin(projects, eq(projects.id, input.projectId))
    .where(
      and(
        inArray(humans.id, [...recipients]),
        isNull(humans.deactivatedAt),
        readableAccess(humans.id),
      ),
    );
  if (live.length === 0) return;

  let deliverable = live;
  if (input.kind === "needs_input" || input.kind === "handoff") {
    const preferenceColumn =
      input.kind === "needs_input"
        ? humanNotificationPreferences.notifyOnQuestion
        : humanNotificationPreferences.notifyOnHandoff;
    const suppressed = await tx
      .select({ humanId: humanNotificationPreferences.humanId })
      .from(humanNotificationPreferences)
      .where(
        and(
          inArray(
            humanNotificationPreferences.humanId,
            live.map(({ id }) => id),
          ),
          eq(preferenceColumn, false),
        ),
      );
    if (suppressed.length > 0) {
      const suppressedIds = new Set(suppressed.map((row) => row.humanId));
      deliverable = live.filter(({ id }) => !suppressedIds.has(id));
    }
  }
  if (deliverable.length === 0) return;

  await tx
    .insert(notifications)
    .values(
      deliverable.map(({ id: humanId }) => ({
        id: randomUUID(),
        humanId,
        projectId: input.projectId,
        issueId: input.issueId,
        activityId: input.activityId,
        kind: input.kind,
        summary: input.summary,
        createdAt: sql`statement_timestamp()`,
      })),
    )
    .onConflictDoNothing();
};

const DAILY_DIGEST_BATCH_SIZE = 100;
const DIGEST_SECTION_LIMIT = 50;

type DigestClock = SQL;

function digestClock(now: Date | undefined): DigestClock {
  return now === undefined ? sql`statement_timestamp()` : sql`${now.toISOString()}::timestamptz`;
}

const utcDateExpr = (clock: DigestClock) => sql`(${clock} at time zone 'UTC')::date`;
const utcHourExpr = (clock: DigestClock) =>
  sql`extract(hour from (${clock} at time zone 'UTC'))::int`;
const utcDateTextExpr = (clock: DigestClock) =>
  sql<string>`to_char(${clock} at time zone 'UTC', 'YYYY-MM-DD')`;

function effectiveQuestionStatusSql(clock: DigestClock) {
  return sql<string>`case
    when ${questions.status} = ${QuestionStatus.enum.open}
      and ${questions.responseDeadlineAt} <= ${clock}
      then case when coalesce(${issues.fallbackPolicyOverride}, ${projects.fallbackPolicy}) = 'fallback_allowed'
        then ${QuestionStatus.enum.fallback_used}
        else ${QuestionStatus.enum.paused}
      end
    else ${questions.status}
  end`;
}

interface DigestQuestion {
  id: string;
  identifier: string;
  projectName: string;
  issueTitle: string;
  question: string;
  proposedFallback: string;
  responseDeadlineAt: Date;
}

interface DigestReviewIssue {
  id: string;
  identifier: string;
  projectName: string;
  title: string;
  priority: string;
  needsInput: boolean;
  assignedToHuman: boolean;
  updatedAt: Date;
}

interface DigestUnreadNotification {
  id: string;
  kind: string;
  summary: string;
  issueIdentifier: string;
  issueTitle: string;
  projectName: string;
  createdAt: Date;
}

interface DigestSummary {
  questions: DigestQuestion[];
  reviewIssues: DigestReviewIssue[];
  unreadNotifications: DigestUnreadNotification[];
}

async function loadDigestSummary(
  tx: DbTransaction,
  humanId: string,
  clock: DigestClock,
): Promise<DigestSummary> {
  const effectiveStatus = effectiveQuestionStatusSql(clock);
  const questionRows = await tx
    .select({
      id: questions.id,
      projectKey: projects.key,
      projectName: projects.name,
      issueNumber: issues.number,
      issueTitle: issues.title,
      question: questions.question,
      proposedFallback: questions.proposedFallback,
      responseDeadlineAt: questions.responseDeadlineAt,
    })
    .from(questions)
    .innerJoin(issues, eq(issues.id, questions.issueId))
    .innerJoin(projects, eq(projects.id, questions.projectId))
    .where(
      and(
        eq(questions.workspaceId, projects.workspaceId),
        inArray(questions.status, [QuestionStatus.enum.open, QuestionStatus.enum.paused]),
        sql`${effectiveStatus} in (${QuestionStatus.enum.open}, ${QuestionStatus.enum.paused})`,
        isNull(issues.deletedAt),
        actionableAccess(humanId),
      ),
    )
    .orderBy(desc(questions.createdAt), desc(questions.id))
    .limit(DIGEST_SECTION_LIMIT);

  const reviewRows = await tx
    .select({
      id: issues.id,
      projectKey: projects.key,
      projectName: projects.name,
      issueNumber: issues.number,
      title: issues.title,
      priority: issues.priority,
      needsInput: issues.needsInput,
      assigneeHumanId: issues.assigneeHumanId,
      updatedAt: issues.updatedAt,
    })
    .from(issues)
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .where(and(eq(issues.status, "review"), isNull(issues.deletedAt), readableAccess(humanId)))
    .orderBy(asc(issues.updatedAt), asc(issues.id))
    .limit(DIGEST_SECTION_LIMIT);

  const notificationRows = await tx
    .select({
      id: notifications.id,
      kind: notifications.kind,
      summary: notifications.summary,
      createdAt: notifications.createdAt,
      projectKey: projects.key,
      projectName: projects.name,
      issueNumber: issues.number,
      issueTitle: issues.title,
    })
    .from(notifications)
    .innerJoin(issues, eq(issues.id, notifications.issueId))
    .innerJoin(projects, eq(projects.id, notifications.projectId))
    .where(
      and(
        eq(notifications.humanId, humanId),
        isNull(notifications.readAt),
        isNull(issues.deletedAt),
        readableAccess(humanId),
      ),
    )
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(DIGEST_SECTION_LIMIT);

  return {
    questions: questionRows.map((row) => ({
      id: row.id,
      identifier: `${row.projectKey}-${row.issueNumber}`,
      projectName: row.projectName,
      issueTitle: row.issueTitle,
      question: row.question,
      proposedFallback: row.proposedFallback,
      responseDeadlineAt: row.responseDeadlineAt,
    })),
    reviewIssues: reviewRows.map((row) => ({
      id: row.id,
      identifier: `${row.projectKey}-${row.issueNumber}`,
      projectName: row.projectName,
      title: row.title,
      priority: row.priority,
      needsInput: row.needsInput,
      assignedToHuman: row.assigneeHumanId === humanId,
      updatedAt: row.updatedAt,
    })),
    unreadNotifications: notificationRows.map((row) => ({
      id: row.id,
      kind: row.kind,
      summary: row.summary,
      issueIdentifier: `${row.projectKey}-${row.issueNumber}`,
      issueTitle: row.issueTitle,
      projectName: row.projectName,
      createdAt: row.createdAt,
    })),
  };
}

function digestItemCount(summary: DigestSummary): number {
  return (
    summary.questions.length + summary.reviewIssues.length + summary.unreadNotifications.length
  );
}

function composeDailyDigest(
  recipient: { email: string; displayName: string | null },
  summary: DigestSummary,
  digestDate: string,
  publicUrl: string | undefined,
): OutgoingMail {
  const total = digestItemCount(summary);
  const itemLabel = `${total} item${total === 1 ? "" : "s"} waiting`;
  const subject = `Orrery daily summary: ${itemLabel}`;
  const lines: string[] = [`Daily summary for ${digestDate} (UTC)`, ""];
  const paragraphs: string[] = [];

  if (summary.questions.length > 0) {
    lines.push(`Open questions waiting on you (${summary.questions.length}):`);
    for (const question of summary.questions) {
      lines.push(
        `- ${question.identifier} ${question.issueTitle} (${question.projectName}): ${question.question} — proposed fallback: ${question.proposedFallback} (deadline ${question.responseDeadlineAt.toISOString()})`,
      );
    }
    lines.push("");
    paragraphs.push(
      `Open questions (${summary.questions.length}): ${summary.questions
        .map(
          (question) =>
            `${question.identifier} ${question.issueTitle}: ${question.question} (fallback: ${question.proposedFallback})`,
        )
        .join("; ")}`,
    );
  }

  if (summary.reviewIssues.length > 0) {
    lines.push(`Review queue (${summary.reviewIssues.length}):`);
    for (const issue of summary.reviewIssues) {
      lines.push(
        `- ${issue.identifier} ${issue.title} (${issue.projectName}) — priority ${issue.priority}${issue.needsInput ? ", needs input" : ""}${issue.assignedToHuman ? ", assigned to you" : ""}`,
      );
    }
    lines.push("");
    paragraphs.push(
      `Review queue (${summary.reviewIssues.length}): ${summary.reviewIssues
        .map(
          (issue) =>
            `${issue.identifier} ${issue.title} (${issue.projectName})${issue.assignedToHuman ? " [assigned to you]" : ""}`,
        )
        .join("; ")}`,
    );
  }

  if (summary.unreadNotifications.length > 0) {
    lines.push(`Unread notifications (${summary.unreadNotifications.length}):`);
    for (const notification of summary.unreadNotifications) {
      lines.push(
        `- [${notification.kind}] ${notification.summary} — ${notification.issueIdentifier} ${notification.issueTitle} (${notification.projectName})`,
      );
    }
    lines.push("");
    paragraphs.push(
      `Unread notifications (${summary.unreadNotifications.length}): ${summary.unreadNotifications
        .map(
          (notification) =>
            `[${notification.kind}] ${notification.summary} (${notification.issueIdentifier})`,
        )
        .join("; ")}`,
    );
  }

  lines.push(
    "You receive this summary because daily digest is enabled in your Orrery notification preferences.",
  );
  const html = renderEmail({
    preheader: `You have ${itemLabel} in Orrery.`,
    heading: "Your daily Orrery summary",
    paragraphs:
      paragraphs.length > 0 ? paragraphs : ["There are no pending items in your Orrery summary."],
    ...(publicUrl === undefined ? {} : { action: { label: "Open Orrery", url: publicUrl } }),
    footnote:
      "You receive this summary because daily digest is enabled in your Orrery notification preferences. Turn it off in notification preferences at any time.",
  });
  return { to: recipient.email, subject, text: lines.join("\n"), html };
}

export function createNotificationsService(deps: NotificationsDeps): NotificationsService {
  const { db } = deps;
  const isSmtpConfigured =
    deps.isSmtpConfigured ??
    (async () => {
      const [row] = await db.select({ id: instanceSettings.id }).from(instanceSettings).limit(1);
      return row !== undefined;
    });
  const deliver =
    deps.deliver ??
    (async () => {
      throw new Error("mail delivery is not wired");
    });

  const notificationColumns = {
    id: notifications.id,
    kind: notifications.kind,
    summary: notifications.summary,
    readAt: notifications.readAt,
    createdAt: notifications.createdAt,
    createdAtCursor: sql<string>`to_char(${notifications.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    projectId: projects.id,
    projectKey: projects.key,
    projectName: projects.name,
    workspaceId: projects.workspaceId,
    issueId: issues.id,
    issueNumber: issues.number,
    issueTitle: issues.title,
  };

  return {
    createForActivity,

    async list(actor, input = {}) {
      const humanId = requireHumanId(actor);
      const limit = input.limit ?? 50;
      const cursor =
        input.cursor === null || input.cursor === undefined || input.cursor === ""
          ? null
          : decodeCursor(input.cursor);
      return db.transaction(
        async (tx) => {
          if (!(await callerIsActive(tx, humanId))) {
            return { items: [], unreadCount: 0, nextCursor: null };
          }
          const conditions = [
            eq(notifications.humanId, humanId),
            isNull(issues.deletedAt),
            readableAccess(humanId),
          ];
          if (input.unreadOnly === true) conditions.push(isNull(notifications.readAt));
          if (cursor !== null) {
            const at = sql`${cursor.createdAt}::timestamptz`;
            conditions.push(
              sql`(${notifications.createdAt} < ${at} or (${notifications.createdAt} = ${at} and ${notifications.id} < ${cursor.id}))`,
            );
          }
          const rows = await tx
            .select(notificationColumns)
            .from(notifications)
            .innerJoin(issues, eq(issues.id, notifications.issueId))
            .innerJoin(projects, eq(projects.id, notifications.projectId))
            .where(and(...conditions))
            .orderBy(desc(notifications.createdAt), desc(notifications.id))
            .limit(limit + 1);
          const [count] = await tx
            .select({ value: sql<number>`count(*)::int` })
            .from(notifications)
            .innerJoin(issues, eq(issues.id, notifications.issueId))
            .innerJoin(projects, eq(projects.id, notifications.projectId))
            .where(
              and(
                eq(notifications.humanId, humanId),
                isNull(notifications.readAt),
                isNull(issues.deletedAt),
                readableAccess(humanId),
              ),
            );
          const page = rows.slice(0, limit);
          const last = page.at(-1);
          return {
            items: page.map((row) => ({
              id: row.id,
              kind: NotificationKind.parse(row.kind),
              summary: row.summary,
              readAt: row.readAt?.toISOString() ?? null,
              createdAt: row.createdAt.toISOString(),
              project: {
                id: row.projectId,
                key: row.projectKey,
                name: row.projectName,
                workspaceId: row.workspaceId,
              },
              issue: {
                id: row.issueId,
                number: row.issueNumber,
                identifier: `${row.projectKey}-${row.issueNumber}`,
                title: row.issueTitle,
              },
            })),
            unreadCount: count?.value ?? 0,
            nextCursor: rows.length > limit && last !== undefined ? encodeCursor(last) : null,
          };
        },
        { accessMode: "read only" },
      );
    },

    async markRead(actor, notificationId) {
      const humanId = requireHumanId(actor);
      await db.transaction(async (tx) => {
        if (!(await callerIsActive(tx, humanId))) {
          throw new NotificationsError("notification_not_found");
        }
        const [row] = await tx
          .select({ id: notifications.id })
          .from(notifications)
          .innerJoin(issues, eq(issues.id, notifications.issueId))
          .innerJoin(projects, eq(projects.id, notifications.projectId))
          .where(
            and(
              eq(notifications.id, notificationId),
              eq(notifications.humanId, humanId),
              isNull(issues.deletedAt),
              readableAccess(humanId),
            ),
          )
          .limit(1);
        if (row === undefined) throw new NotificationsError("notification_not_found");
        await tx
          .update(notifications)
          .set({ readAt: sql`coalesce(${notifications.readAt}, statement_timestamp())` })
          .where(eq(notifications.id, notificationId));
      });
    },

    async markAllRead(actor) {
      const humanId = requireHumanId(actor);
      return db.transaction(async (tx) => {
        if (!(await callerIsActive(tx, humanId))) return 0;
        const accessible = tx
          .select({ id: notifications.id })
          .from(notifications)
          .innerJoin(issues, eq(issues.id, notifications.issueId))
          .innerJoin(projects, eq(projects.id, notifications.projectId))
          .where(
            and(
              eq(notifications.humanId, humanId),
              isNull(notifications.readAt),
              isNull(issues.deletedAt),
              readableAccess(humanId),
            ),
          );
        const updated = await tx
          .update(notifications)
          .set({ readAt: sql`statement_timestamp()` })
          .where(
            and(
              eq(notifications.humanId, humanId),
              isNull(notifications.readAt),
              inArray(notifications.id, accessible),
            ),
          )
          .returning({ id: notifications.id });
        return updated.length;
      });
    },

    async prune() {
      return db.transaction(async (tx) => {
        const removed = await tx
          .delete(notifications)
          .where(
            or(
              lt(notifications.readAt, sql`statement_timestamp() - interval '90 days'`),
              lt(notifications.createdAt, sql`statement_timestamp() - interval '180 days'`),
            ),
          )
          .returning({ id: notifications.id });
        return removed.length;
      });
    },

    async preferences(actor) {
      const humanId = requireHumanId(actor);
      return db.transaction(
        async (tx) => {
          if (!(await callerIsActive(tx, humanId))) {
            throw new NotificationsError("not_signed_in");
          }
          return readNotificationPreferences(tx, humanId);
        },
        { accessMode: "read only" },
      );
    },

    async updatePreferences(actor, input) {
      const humanId = requireHumanId(actor);
      return db.transaction(async (tx) => {
        if (!(await callerIsActive(tx, humanId))) {
          throw new NotificationsError("not_signed_in");
        }
        const [row] = await tx
          .insert(humanNotificationPreferences)
          .values({
            humanId,
            ...(input.notifyOnQuestion === undefined
              ? {}
              : { notifyOnQuestion: input.notifyOnQuestion }),
            ...(input.notifyOnHandoff === undefined
              ? {}
              : { notifyOnHandoff: input.notifyOnHandoff }),
            ...(input.dailyDigestEnabled === undefined
              ? {}
              : { dailyDigestEnabled: input.dailyDigestEnabled }),
            ...(input.dailyDigestHourUtc === undefined
              ? {}
              : { dailyDigestHourUtc: input.dailyDigestHourUtc }),
            updatedAt: sql`statement_timestamp()`,
          })
          .onConflictDoUpdate({
            target: humanNotificationPreferences.humanId,
            set: {
              ...(input.notifyOnQuestion === undefined
                ? {}
                : { notifyOnQuestion: input.notifyOnQuestion }),
              ...(input.notifyOnHandoff === undefined
                ? {}
                : { notifyOnHandoff: input.notifyOnHandoff }),
              ...(input.dailyDigestEnabled === undefined
                ? {}
                : { dailyDigestEnabled: input.dailyDigestEnabled }),
              ...(input.dailyDigestHourUtc === undefined
                ? {}
                : { dailyDigestHourUtc: input.dailyDigestHourUtc }),
              updatedAt: sql`statement_timestamp()`,
            },
          })
          .returning();
        if (row === undefined) throw new Error("failed to persist notification preferences");
        return toNotificationPreferences(row);
      });
    },

    async runDailyDigest(now) {
      if (!(await isSmtpConfigured())) return { delivered: 0, skipped: 0, failed: 0 };
      const clock = digestClock(now);
      let delivered = 0;
      let skipped = 0;
      let failed = 0;
      let afterHumanId: string | undefined;
      for (;;) {
        const batch = await db.transaction(async (tx) => {
          const conditions = [
            isNull(humans.deactivatedAt),
            eq(humanNotificationPreferences.dailyDigestEnabled, true),
            sql`${utcHourExpr(clock)} >= ${humanNotificationPreferences.dailyDigestHourUtc}`,
            or(
              isNull(humanNotificationPreferences.lastDigestUtcDate),
              sql`${humanNotificationPreferences.lastDigestUtcDate} < ${utcDateExpr(clock)}`,
            ),
          ];
          if (afterHumanId !== undefined) {
            conditions.push(sql`${humanNotificationPreferences.humanId} > ${afterHumanId}`);
          }
          const eligible = await lockRows(
            tx,
            tx
              .select({
                humanId: humanNotificationPreferences.humanId,
                email: humans.email,
                displayName: humans.displayName,
                digestDate: utcDateTextExpr(clock),
              })
              .from(humanNotificationPreferences)
              .innerJoin(humans, eq(humans.id, humanNotificationPreferences.humanId))
              .where(and(...conditions))
              .orderBy(asc(humanNotificationPreferences.humanId))
              .limit(DAILY_DIGEST_BATCH_SIZE),
            humanNotificationPreferences,
            { strength: "update", skipLocked: true, orderById: false },
          );
          let batchSkipped = 0;
          const pending: OutgoingMail[] = [];
          for (const person of eligible) {
            const summary = await loadDigestSummary(tx, person.humanId, clock);
            if (digestItemCount(summary) === 0) {
              batchSkipped += 1;
              continue;
            }
            const claimed = await tx
              .update(humanNotificationPreferences)
              .set({
                lastDigestUtcDate: sql`${utcDateExpr(clock)}`,
                lastDigestSentAt: sql`statement_timestamp()`,
              })
              .where(
                and(
                  eq(humanNotificationPreferences.humanId, person.humanId),
                  eq(humanNotificationPreferences.dailyDigestEnabled, true),
                  or(
                    isNull(humanNotificationPreferences.lastDigestUtcDate),
                    sql`${humanNotificationPreferences.lastDigestUtcDate} < ${utcDateExpr(clock)}`,
                  ),
                ),
              )
              .returning({ humanId: humanNotificationPreferences.humanId });
            if (claimed.length === 0) {
              batchSkipped += 1;
              continue;
            }
            pending.push(composeDailyDigest(person, summary, person.digestDate, deps.publicUrl));
          }
          return { eligible, batchSkipped, pending };
        });
        skipped += batch.batchSkipped;
        for (const mail of batch.pending) {
          try {
            await deliver(mail);
            delivered += 1;
          } catch (error) {
            failed += 1;
            deps.log?.warn("daily summary digest delivery failed", errorNameAndCode(error));
          }
        }
        const lastHumanId = batch.eligible.at(-1)?.humanId;
        if (lastHumanId === undefined) break;
        afterHumanId = lastHumanId;
      }
      return { delivered, skipped, failed };
    },
  };
}
