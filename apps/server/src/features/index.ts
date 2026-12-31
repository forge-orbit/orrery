import type { Database, DbTransaction } from "../platform/db.ts";
import type { Config } from "../platform/config.ts";
import type { Feature } from "../platform/feature.ts";
import type { Logger } from "../platform/log.ts";
import { createObjectStore, type ObjectStore } from "../platform/storage.ts";
import { createAccountsFeature, accountsRoutes } from "./accounts/index.ts";
import {
  createAttachmentsFeature,
  attachmentsRoutes,
  type AttachmentSeams,
} from "./attachments/index.ts";
import { createAvatarsFeature, avatarsRoutes } from "./avatars/index.ts";
import {
  agentProjectAccessInTransaction,
  createAgentsFeature,
  agentsRoutes,
  revokeMemberWorkspaceKeys,
} from "./agents/index.ts";
import { createDeactivationFeature, deactivationRoutes } from "./deactivation/index.ts";
import type { AgentAuthenticator } from "./agents/index.ts";
import type { IssueSessionGate, WorkSessionGate } from "./projects/index.ts";
import { createHistoryFeature, historyRoutes } from "./history/index.ts";
import { createInboxFeature, inboxRoutes, type InboxFeature } from "./inbox/index.ts";
import { createInvitationsFeature, invitationsRoutes } from "./invitations/index.ts";
import { createMyWorkFeature, myWorkRoutes } from "./my-work/index.ts";
import {
  createNotificationsFeature,
  notificationsRoutes,
  type NotifyActivity,
} from "./notifications/index.ts";
import { createOwnershipFeature, ownershipRoutes } from "./ownership/index.ts";
import {
  createProjectsFeature,
  projectAccessAtLeast,
  projectsRoutes,
  type ReadReviewQueueEvidence,
} from "./projects/index.ts";
import { createRecoveryFeature, recoveryRoutes } from "./recovery/index.ts";
import {
  cancelReviewAttempts,
  cancelReviewAttemptsForProjectHuman,
  cancelReviewAttemptsForProjectsHuman,
  createRunnersFeature,
  enqueueCommandForIssue,
  readReviewInterruptions,
  enqueueCancelForDispatch,
  revokeWorkspaceRunnersForMember,
  restoreFixDispatchCommandsForIssues,
  scrubFixFeedbackForIssues,
  runnersRoutes,
  type EnqueueIssueCommand,
} from "./runners/index.ts";
import { createRunsFeature, runsRoutes } from "./runs/index.ts";
import { createSearchFeature, searchRoutes } from "./search/index.ts";
import { createSettingsFeature, settingsRoutes } from "./settings/index.ts";
import { createSystemFeature, systemRoutes } from "./system/index.ts";
import { createTransfersFeature, transfersRoutes } from "./transfers/index.ts";
import { createWebhooksFeature, webhooksRoutes } from "./webhooks/index.ts";
import {
  claimInTransaction,
  createSessionsFeature,
  loadReviewQueueEvidence,
  releaseIssueWorkSessions,
  releaseMemberWorkSessions,
  sessionsRoutes,
} from "./work-sessions/index.ts";
import { createWorkspacesFeature, workspacesRoutes } from "./workspaces/index.ts";

export interface CreateFeaturesOptions {
  /**
   * #408: enables the private, integration-only Review acceptance path. The
   * production server and every public entry point never set it, so review
   * delegation stays closed until the rollout gate opens.
   */
  integrationReviewAttempts?: boolean | undefined;
}

export function createFeatures(
  database: Database,
  config: Config,
  log: Logger,
  storage: ObjectStore = createObjectStore(config),
  options: CreateFeaturesOptions = {},
): Feature[] {
  const accounts = createAccountsFeature({
    db: database.db,
    setupSecret: config.BOOTSTRAP_SECRET,
    publicUrl: config.PUBLIC_URL,
  });

  const settings = createSettingsFeature({
    db: database.db,
    publicUrl: config.PUBLIC_URL,
    encryptionKey: config.ORRERY_ENCRYPTION_KEY,
    sessionReader: accounts.sessionReader,
    markEmailVerified: accounts.markEmailVerified,
    log,
  });

  let authenticateAgent: AgentAuthenticator | undefined;
  const agentAuthenticator: AgentAuthenticator = (request) => {
    if (authenticateAgent === undefined) throw new Error("agent authenticator is not wired");
    return authenticateAgent(request);
  };

  const webhooks = createWebhooksFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    authenticate: agentAuthenticator,
    encryptionKey: config.ORRERY_ENCRYPTION_KEY,
    allowPrivateUrls: config.ORRERY_WEBHOOK_ALLOW_PRIVATE_URLS,
    log,
  });

  let sessionGate: WorkSessionGate | undefined;
  const workSessionGate: WorkSessionGate = (tx, agentId, workspaceId, issueId) => {
    if (sessionGate === undefined) throw new Error("work session gate is not wired");
    return sessionGate(tx, agentId, workspaceId, issueId);
  };
  let trashSessionGate: IssueSessionGate | undefined;
  const issueSessionGate: IssueSessionGate = (tx, issueId) => {
    if (trashSessionGate === undefined) throw new Error("trash session gate is not wired");
    return trashSessionGate(tx, issueId);
  };

  let questionLeaseDeadline:
    | ((tx: DbTransaction, issueId: string) => Promise<Date | null>)
    | undefined;
  let questionHasDue: ((tx: DbTransaction, issueId: string) => Promise<boolean>) | undefined;
  let questionEvaluateDeadline: ((tx: DbTransaction, issueId: string) => Promise<void>) | undefined;
  const leaseDeadline = (tx: DbTransaction, issueId: string): Promise<Date | null> => {
    if (questionLeaseDeadline === undefined) throw new Error("question deadline is not wired");
    return questionLeaseDeadline(tx, issueId);
  };
  const hasDueQuestion = (tx: DbTransaction, issueId: string): Promise<boolean> => {
    if (questionHasDue === undefined) throw new Error("question deadline probe is not wired");
    return questionHasDue(tx, issueId);
  };
  const evaluateDeadline = (tx: DbTransaction, issueId: string): Promise<void> => {
    if (questionEvaluateDeadline === undefined) throw new Error("question deadline is not wired");
    return questionEvaluateDeadline(tx, issueId);
  };
  // The runner outbox is built after inbox/work-sessions, but their writes must
  // enqueue commands inside their own transaction.
  let wiredRunnerCommand: EnqueueIssueCommand | undefined;
  const enqueueRunnerCommandForIssue: EnqueueIssueCommand = (tx, input) => {
    if (wiredRunnerCommand === undefined) throw new Error("runner command outbox is not wired");
    return wiredRunnerCommand(tx, input);
  };
  // #199: work sessions end before the runners feature exists, so stream
  // rollup is resolved lazily from the same seam style as the command outbox.
  let wiredSessionRollup: ((sessionId: string) => Promise<void>) | undefined;
  const rollUpEndedSession = async (sessionId: string): Promise<void> => {
    if (wiredSessionRollup === undefined) return; // thin tests without runners
    await wiredSessionRollup(sessionId);
  };
  let dueQuestionIssueIds: (() => Promise<string[]>) | undefined;
  const sweepDueQuestions = (): Promise<string[]> => {
    if (dueQuestionIssueIds === undefined) throw new Error("question deadline is not wired");
    return dueQuestionIssueIds();
  };
  // Notifications is built after projects, but issue and comment writes must
  // deliver mention notifications inside their own transaction.
  let wiredNotifyActivity: NotifyActivity | undefined;
  const notifyActivity: NotifyActivity = (tx, input) => {
    if (wiredNotifyActivity === undefined) throw new Error("mention notifications are not wired");
    return wiredNotifyActivity(tx, input);
  };
  // Attachments is built after projects (it needs the project access gate), but
  // saving a holder must sync references inside that holder's transaction.
  let wiredAttachmentSeams: AttachmentSeams | undefined;
  const attachmentSeams: AttachmentSeams = {
    syncReferences: (tx, input) => {
      if (wiredAttachmentSeams === undefined) throw new Error("attachment sync is not wired");
      return wiredAttachmentSeams.syncReferences(tx, input);
    },
    listMetadata: (tx, holders) => {
      if (wiredAttachmentSeams === undefined) throw new Error("attachment metadata is not wired");
      return wiredAttachmentSeams.listMetadata(tx, holders);
    },
    purgeForTrash: (tx, holders, projectIds) => {
      if (wiredAttachmentSeams === undefined) throw new Error("attachment purge is not wired");
      return wiredAttachmentSeams.purgeForTrash(tx, holders, projectIds);
    },
  };
  // #414: queue evidence is derived by work-sessions from the #413 status
  // rules, but projects is built first, so it resolves the reader lazily like
  // the review interruption seam above.
  let wiredReviewQueueEvidence: ReadReviewQueueEvidence | undefined;
  const readReviewQueueEvidence: ReadReviewQueueEvidence = (tx, issueIds) => {
    if (wiredReviewQueueEvidence === undefined) {
      throw new Error("review queue evidence is not wired");
    }
    return wiredReviewQueueEvidence(tx, issueIds);
  };
  const projects = createProjectsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    agentAuthenticator,
    sessionGate: workSessionGate,
    issueSessionGate,
    releaseIssueWorkSessions,
    readReviewInterruptions,
    readReviewQueueEvidence,
    cancelReviewAttempts,
    cancelReviewAttemptsForProjectHuman,
    cancelReviewAttemptsForProjectsHuman,
    cancelReviewDispatch: (commandTx, input, cancelOptions) =>
      enqueueCancelForDispatch(commandTx, input, cancelOptions),
    scrubFixFeedback: scrubFixFeedbackForIssues,
    restoreFixDispatchCommands: restoreFixDispatchCommandsForIssues,

    evaluateQuestionDeadline: evaluateDeadline,
    onActivity: webhooks.enqueueForActivity,
    notifyActivity,
    attachmentSeams,
    log,
  });
  const agents = createAgentsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    projectAccessCeiling: (tx, workspaceId, humanId, projectIds) =>
      projects.projectAccessCeiling(tx, workspaceId, humanId, projectIds),
    projectAccessAtLeast,
    apiKeyRateLimits: {
      generalPerMinute: config.ORRERY_API_KEY_RATE_LIMIT_PER_MIN,
      safetyPerMinute: config.ORRERY_API_KEY_SAFETY_LIMIT_PER_MIN,
    },
    log,
  });
  authenticateAgent = agents.authenticator;

  const search = createSearchFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    projectAccessCeiling: (tx, workspaceId, humanId, projectIds) =>
      projects.projectAccessCeiling(tx, workspaceId, humanId, projectIds),
    projectAccessAtLeast,
  });

  const avatars = createAvatarsFeature({
    db: database.db,
    store: storage,
    sessionReader: accounts.sessionReader,
    authenticate: agentAuthenticator,
    log,
  });

  const attachments = createAttachmentsFeature({
    db: database.db,
    store: storage,
    maxAttachmentBytes: config.ORRERY_MAX_ATTACHMENT_BYTES,
    sessionReader: accounts.sessionReader,
    authenticate: agentAuthenticator,
    projectAccessCeiling: (tx, workspaceId, humanId, projectIds) =>
      projects.projectAccessCeiling(tx, workspaceId, humanId, projectIds),
    projectAccessAtLeast,
    agentProjectAccess: (tx, identity, workspaceId, projectId) =>
      agentProjectAccessInTransaction(
        tx,
        (t, wid, hid, pids) => projects.projectAccessCeiling(t, wid, hid, pids),
        projectAccessAtLeast,
        identity,
        workspaceId,
        projectId,
      ),
    log,
  });
  wiredAttachmentSeams = {
    syncReferences: (tx, input) => attachments.service.syncReferences(tx, input),
    listMetadata: (tx, holders) => attachments.service.listMetadata(tx, holders),
    purgeForTrash: (tx, holders, projectIds) =>
      attachments.service.purgeForTrash(tx, holders, projectIds),
  };

  const notifications = createNotificationsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    authenticate: agentAuthenticator,
    isSmtpConfigured: () => settings.smtpConfigured(),
    deliver: settings.deliver,
    publicUrl: config.PUBLIC_URL,
    log,
  });
  wiredNotifyActivity = notifications.notifyActivity;

  const sessions = createSessionsFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    authenticate: agentAuthenticator,
    projectAccessCeiling: (tx, workspaceId, humanId, projectIds) =>
      projects.projectAccessCeiling(tx, workspaceId, humanId, projectIds),
    projectAccessAtLeast,
    listIssues: (actor, projectId) => projects.service.listIssues(actor, projectId),
    questionLeaseDeadline: leaseDeadline,
    hasDueQuestion,
    evaluateQuestionDeadline: evaluateDeadline,
    dueQuestionIssueIds: sweepDueQuestions,
    notifyActivity: notifications.notifyActivity,
    onActivity: webhooks.enqueueForActivity,
    onRunnerCommand: enqueueRunnerCommandForIssue,
    onSessionEnd: rollUpEndedSession,
    readReviewInterruptions,
    cancelReviewAttempts,
    log,
  });
  sessionGate = (tx, agentId, workspaceId, issueId) =>
    sessions.agentHoldsSession(tx, agentId, workspaceId, issueId);
  wiredReviewQueueEvidence = loadReviewQueueEvidence;

  trashSessionGate = (tx, issueId) => sessions.issueHasLiveSession(tx, issueId);

  const inbox = createInboxFeature({
    db: database.db,
    sessionReader: accounts.sessionReader,
    authenticate: agentAuthenticator,
    projectAccessCeiling: (tx, workspaceId, humanId, projectIds) =>
      projects.projectAccessCeiling(tx, workspaceId, humanId, projectIds),
    projectAccessAtLeast,
    deliver: settings.deliver,
    log,
    notifyActivity: notifications.notifyActivity,
    onActivity: webhooks.enqueueForActivity,
    onRunnerCommand: enqueueRunnerCommandForIssue,
  });
  questionLeaseDeadline = (tx, issueId) => inbox.questionDeadline(tx, issueId);
  questionHasDue = (tx, issueId) => inbox.hasDueQuestion(tx, issueId);
  questionEvaluateDeadline = (tx, issueId) => inbox.evaluateDeadline(tx, issueId);
  dueQuestionIssueIds = () => inbox.findDueQuestionIssueIds();

  const runners = createRunnersFeature({
    db: database.db,
    sql: database.sql,
    store: storage,
    log,
    sessionReader: accounts.sessionReader,
    publicUrl: config.PUBLIC_URL,
    projectAccessCeiling: (tx, workspaceId, humanId, projectIds) =>
      projects.projectAccessCeiling(tx, workspaceId, humanId, projectIds),
    projectAccessAtLeast,
    integrationReviewAttempts: options.integrationReviewAttempts ?? false,
    reviewInspectionEnabled: config.ORRERY_REVIEW_INSPECTION,
    reviewVerificationEnabled: config.ORRERY_REVIEW_VERIFICATION,
    sendBackRedispatchEnabled: config.ORRERY_SEND_BACK_REDISPATCH,
    notifyActivity: notifications.notifyActivity,
    onActivity: webhooks.enqueueForActivity,
    attachmentSeams,
    hasDueQuestion,
    evaluateQuestionDeadline: evaluateDeadline,
    claimWorkSession: (tx, identity, input) =>
      claimInTransaction(tx, identity, input, {
        projectAccessCeiling: (t, wid, hid, pids) =>
          projects.projectAccessCeiling(t, wid, hid, pids),
        projectAccessAtLeast,
        hasDueQuestion,
        evaluateQuestionDeadline: evaluateDeadline,
        notifyActivity: notifications.notifyActivity,
        onActivity: webhooks.enqueueForActivity,
      }),
  });
  wiredRunnerCommand = enqueueCommandForIssue;
  wiredSessionRollup = async (sessionId) => {
    await runners.service.rollUpSession(sessionId);
  };

  return [
    createSystemFeature({
      ping: database.ping,
      checkStorage: () => storage.checkHealth(),
      reviewInspectionEnabled: config.ORRERY_REVIEW_INSPECTION,
      reviewVerificationEnabled: config.ORRERY_REVIEW_VERIFICATION,
      sendBackRedispatchEnabled: config.ORRERY_SEND_BACK_REDISPATCH,
    }),
    accounts,
    avatars,
    attachments,

    createDeactivationFeature({
      db: database.db,
      sessionReader: accounts.sessionReader,
      notifyActivity: notifications.notifyActivity,
      onActivity: webhooks.enqueueForActivity,
    }),

    createOwnershipFeature({
      db: database.db,
      sessionReader: accounts.sessionReader,
      deliver: settings.deliver,
      log,
    }),
    settings,

    createRecoveryFeature({
      db: database.db,
      accounts: {
        accountByEmail: (email, tx) => accounts.accountByEmail(email, tx),
        hashPassword: (password) => accounts.hashPassword(password),
        setPasswordHash: (humanId, passwordHash, tx) =>
          accounts.setPasswordHash(humanId, passwordHash, tx),
        invalidateBrowserSessions: (humanId, tx) => accounts.invalidateBrowserSessions(humanId, tx),
      },
      deliver: settings.deliver,
      publicUrl: config.PUBLIC_URL,
      log,
    }),

    createInvitationsFeature({
      db: database.db,
      publicUrl: config.PUBLIC_URL,
      sessionReader: accounts.sessionReader,
      emailRegistered: accounts.emailRegistered,
      createInvitedHuman: accounts.createInvitedHuman,
      markEmailVerified: accounts.markEmailVerified,
      deliver: settings.deliver,
      log,
    }),
    createWorkspacesFeature({
      db: database.db,
      publicUrl: config.PUBLIC_URL,
      sessionReader: accounts.sessionReader,
      createInvitedHuman: accounts.createInvitedHuman,
      markEmailVerified: accounts.markEmailVerified,
      deliver: settings.deliver,
      revokeMemberProjectAccess: (tx, workspaceId, humanId, actorHumanId, revocationOptions) =>
        projects.revokeMemberProjectAccess(
          tx,
          workspaceId,
          humanId,
          actorHumanId,
          revocationOptions,
        ),
      revokeMemberWorkspaceKeys: (tx, workspaceId, humanId, actorHumanId, revocationOptions) =>
        revokeMemberWorkspaceKeys(tx, workspaceId, humanId, actorHumanId, revocationOptions),
      releaseMemberWorkSessions: (tx, workspaceId, humanId, revocationOptions) =>
        releaseMemberWorkSessions(tx, workspaceId, humanId, {
          ...revocationOptions,
          notifyActivity: notifications.notifyActivity,
          onActivity: webhooks.enqueueForActivity,
          onCancelReviewDispatch: (commandTx, input, cancelOptions) =>
            enqueueCancelForDispatch(commandTx, input, cancelOptions),
          cancelReason: "member_removed",
        }),
      revokeMemberWorkspaceRunners: (tx, workspaceId, humanId, revocationOptions) =>
        revokeWorkspaceRunnersForMember(tx, workspaceId, humanId, {
          ...revocationOptions,
          notifyActivity: notifications.notifyActivity,
          onActivity: webhooks.enqueueForActivity,
        }),
      applyInvitationGrants: (tx, workspaceId, humanId, grantedByHumanId, offered) =>
        projects.applyInvitationGrants(tx, workspaceId, humanId, grantedByHumanId, offered),
      log,
    }),
    projects,
    agents,
    search,
    webhooks,

    createHistoryFeature({
      db: database.db,
      sessionReader: accounts.sessionReader,
      projectAccessCeiling: (tx, workspaceId, humanId, projectIds) =>
        projects.projectAccessCeiling(tx, workspaceId, humanId, projectIds),
    }),

    createRunsFeature({
      db: database.db,
      sessionReader: accounts.sessionReader,
      authenticate: agentAuthenticator,
      log,
    }),
    sessions,
    inbox,
    notifications,

    createMyWorkFeature({
      db: database.db,
      sessionReader: accounts.sessionReader,
      projectAccessCeiling: (tx, workspaceId, humanId, projectIds) =>
        projects.projectAccessCeiling(tx, workspaceId, humanId, projectIds),
      projectAccessAtLeast,
    }),

    createTransfersFeature({
      db: database.db,
      sessionReader: accounts.sessionReader,
      notifyActivity: notifications.notifyActivity,
      onActivity: webhooks.enqueueForActivity,
    }),
    runners,
  ];
}

/** Narrow the feature registry in tests when a feature needs its typed seam. */
export function findInboxFeature(features: readonly Feature[]): InboxFeature | undefined {
  return features.find((feature): feature is InboxFeature => feature.name === "inbox");
}

export const routes = [
  ...systemRoutes,
  ...accountsRoutes,
  ...avatarsRoutes,
  ...attachmentsRoutes,
  ...deactivationRoutes,
  ...ownershipRoutes,
  ...agentsRoutes,
  ...settingsRoutes,
  ...recoveryRoutes,
  ...invitationsRoutes,
  ...workspacesRoutes,
  ...projectsRoutes,
  ...historyRoutes,
  ...runsRoutes,
  ...searchRoutes,
  ...sessionsRoutes,
  ...inboxRoutes,
  ...notificationsRoutes,
  ...myWorkRoutes,
  ...transfersRoutes,
  ...webhooksRoutes,
  ...runnersRoutes,
];
