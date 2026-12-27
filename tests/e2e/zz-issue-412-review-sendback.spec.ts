import { randomUUID } from "node:crypto";
import { expect, request, test, type APIRequestContext, type Page } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD, recordSecret } from "./admin.ts";

const configuredUrl = process.env.ORRERY_URL;
if (!configuredUrl) throw new Error("Set ORRERY_URL to a running Orrery");
const baseUrl: string = configuredUrl;
const mailpit = process.env.MAILPIT_URL ?? "http://localhost:8025";
const smtpHost = process.env.MAILPIT_SMTP_HOST ?? "mailpit";
const smtpPort = Number(process.env.MAILPIT_SMTP_PORT ?? "1025");

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
const text = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value === "") throw new Error(`missing ${what}`);
  return value;
};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

interface Fixture {
  workspaceId: string;
  projectId: string;
  adminHumanId: string;
}

let admin: APIRequestContext;
let fixture: Fixture;

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  await recordSecret(ADMIN_PASSWORD);
  admin = await request.newContext({ baseURL: baseUrl });
  const login = await admin.post("/api/auth/login", {
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(login.status()).toBe(200);
  await recordCookies(admin);
  fixture = await seedFixture();
});

test.afterAll(async () => {
  await admin?.dispose();
});

async function recordCookies(context: APIRequestContext) {
  const state = await context.storageState();
  for (const cookie of state.cookies) await recordSecret(cookie.value);
}

async function seedFixture(): Promise<Fixture> {
  const suffix = randomUUID().slice(0, 8);
  const workspace = await admin.post("/api/workspaces", {
    data: { name: `Review send back ${suffix}` },
  });
  expect(workspace.status()).toBe(201);
  const workspaceId = text(field(await workspace.json(), "id"), "workspace id");
  const project = await admin.post(`/api/workspaces/${workspaceId}/projects`, {
    data: { name: `Review send back repo ${suffix}` },
  });
  expect(project.status()).toBe(201);
  const projectBody = await project.json();
  const projectId = text(field(projectBody, "id"), "project id");
  const createdBy = field(projectBody, "createdBy");
  const adminHumanId = text(
    field(createdBy, "humanId") ?? field(createdBy, "id"),
    "admin human id",
  );
  return { workspaceId, projectId, adminHumanId };
}

async function createReviewIssue(title: string): Promise<string> {
  const issue = await admin.post(`/api/projects/${fixture.projectId}/issues`, {
    data: { title, status: "review" },
  });
  expect(issue.status()).toBe(201);
  return text(field(await issue.json(), "id"), "issue id");
}

async function signIn(page: Page, email = ADMIN_EMAIL, password = ADMIN_PASSWORD) {
  await recordSecret(password);
  await page.goto("/signin");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText(`Signed in as ${email}.`)).toBeVisible();
  for (const cookie of await page.context().cookies()) await recordSecret(cookie.value);
}

function reviewReport(issueId: string, reportId: string) {
  return {
    id: reportId,
    issueId,
    dispatchId: `dispatch-${reportId}`,
    workSessionId: `session-${reportId}`,
    snapshot: {
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      reviewVisitId: "visit-1",
      reviewVisitSequence: 2,
      requirementsRevisionId: "rev-1",
      requirementsRevision: 3,
      requirementsTitle: "Quote selected findings",
      requirementsBody: "The issue requirements.",
      discussionCutoffAt: "2026-12-27T10:00:00.000Z",
    },
    mode: "inspect",
    recommendation: "request_changes",
    summary: "One blocker remains before approval.",
    limitations: [],
    findings: [
      {
        id: "blocker-1",
        severity: "blocker",
        evidence: "The report path drops the snapshot.",
        suggestedAction: "Freeze the snapshot in the report row.",
        path: "apps/server/review.ts",
        line: 12,
        link: `#review-${reportId}-finding-blocker-1`,
      },
      {
        id: "nit-2",
        severity: "minor",
        evidence: "The empty state copy is stale.",
        suggestedAction: "Update the empty state copy.",
        link: `#review-${reportId}-finding-nit-2`,
      },
    ],
    reviewer: {
      agentId: "agent-reviewer",
      name: "Reviewer bot",
      harness: "claude",
      model: "sonnet",
    },
    observedChecks: [],
    runnerChecksReported: false,
    testsNotRun: true,
    missingContent: ["Tests not run: inspection mode does not execute repository code."],
    submittedAt: "2026-12-27T11:00:00.000Z",
  };
}

async function routeReviewReports(page: Page, issueId: string, reports: readonly unknown[]) {
  await page.route(`**/api/issues/${issueId}/review-reports`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(reports),
    });
  });
  await page.route(`**/api/issues/${issueId}/review-status`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        issueId,
        currentRequirements: { id: "rev-2", revision: 2 },
        openVisit: {
          id: "visit-2",
          sequence: 2,
          requirementsRevisionId: "rev-2",
          discussionBoundary: "2026-12-27T10:00:00.000Z",
        },
        currentComparison: {
          baseSha: "a".repeat(40),
          headSha: "b".repeat(40),
          source: "confirmation",
        },
        reports: reports.map((report) => ({
          report,
          freshness: {
            state: "current",
            reasons: [],
            sameVisit: true,
            comparisonChanged: false,
            requirementsChanged: false,
            newerDiscussion: false,
            newerCommentCount: 0,
          },
        })),
        latestAttempt: null,
        reviewersDisagree: false,
      }),
    });
  });
}

async function commentBodies(issueId: string): Promise<string[]> {
  const response = await admin.get(`/api/issues/${issueId}/comments`);
  expect(response.status()).toBe(200);
  return list(await response.json()).map((comment) => text(field(comment, "body"), "comment body"));
}

async function mailToken(to: string, subject: string, pattern: RegExp): Promise<string> {
  const matcher = async (): Promise<string | undefined> => {
    const listResponse = await admin.get(`${mailpit}/api/v1/messages`);
    const messages = field(await listResponse.json(), "messages");
    if (!Array.isArray(messages)) return undefined;
    for (const message of messages) {
      if (field(message, "Subject") !== subject) continue;
      const id = field(message, "ID");
      if (typeof id !== "string") continue;
      const detail = await admin.get(`${mailpit}/api/v1/message/${id}`);
      const body: unknown = await detail.json();
      const recipients = field(body, "To");
      if (
        !Array.isArray(recipients) ||
        !recipients.some((entry) => field(entry, "Address") === to)
      ) {
        continue;
      }
      const content = field(body, "Text");
      if (typeof content !== "string") continue;
      const match = pattern.exec(content);
      if (match?.[1] !== undefined) return match[1];
    }
    return undefined;
  };
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const token = await matcher();
    if (token !== undefined) {
      await recordSecret(token);
      return token;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`No "${subject}" email for ${to}`);
}

async function configureMailAndVerifyAdmin() {
  const saved = await admin.put("/api/settings/smtp", {
    data: {
      host: smtpHost,
      port: smtpPort,
      security: "none",
      username: null,
      password: null,
      from: "orrery@orrery.test",
    },
  });
  expect(saved.status()).toBe(200);
  const session = await admin.get("/api/auth/session");
  expect(session.status()).toBe(200);
  if (field(await session.json(), "emailVerified") === true) return;
  const sent = await admin.post("/api/settings/smtp/test");
  expect(sent.status()).toBe(200);
  const token = await mailToken(
    ADMIN_EMAIL,
    "Verify your Orrery email",
    /\/settings\/smtp\?token=([A-Za-z0-9_-]+)/,
  );
  const verified = await admin.post("/api/settings/email-verification", { data: { token } });
  expect(verified.status()).toBe(200);
}

async function createProjectReader(): Promise<{ email: string; password: string }> {
  await configureMailAndVerifyAdmin();
  const email = `review-reader-${randomUUID().slice(0, 8)}@orrery.test`;
  const password = `reader-password-${randomUUID().slice(0, 8)}`;
  await recordSecret(password);
  const invited = await admin.post("/api/invitations/installation", { data: { email } });
  expect(invited.status()).toBe(201);
  const registrationToken = await mailToken(
    email,
    "Your Orrery invitation",
    /\/register\?token=([A-Za-z0-9_-]+)/,
  );
  const readerApi = await request.newContext({ baseURL: baseUrl });
  try {
    const registered = await admin.post("/api/invitations/installation/registration", {
      data: { token: registrationToken, password },
    });
    expect(registered.status()).toBe(200);
    const login = await readerApi.post("/api/auth/login", { data: { email, password } });
    expect(login.status()).toBe(200);
    await recordCookies(readerApi);
    const workspaceInvite = await admin.post(`/api/workspaces/${fixture.workspaceId}/invitations`, {
      data: { email },
    });
    expect(workspaceInvite.status()).toBe(201);
    const workspaceToken = await mailToken(
      email,
      "Your Orrery workspace invitation",
      /\/workspace-invitation\?token=([A-Za-z0-9_-]+)/,
    );
    const accepted = await readerApi.post("/api/workspace-invitations/acceptance", {
      data: { token: workspaceToken },
    });
    expect(accepted.status()).toBe(200);
  } finally {
    await readerApi.dispose();
  }
  const grant = await admin.patch(`/api/projects/${fixture.projectId}/access`, {
    data: { email, level: "read" },
  });
  expect(grant.status()).toBe(200);
  return { email, password };
}

test("quotes selected findings into editable Send back feedback without creating tickets", async ({
  browser,
}) => {
  const issueId = await createReviewIssue("Quote findings into send back");
  const reportId = `report-${randomUUID().slice(0, 8)}`;
  const issuesBefore = await admin.get(`/api/projects/${fixture.projectId}/issues`);
  expect(issuesBefore.status()).toBe(200);
  const issueCountBefore = list(await issuesBefore.json()).length;

  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await routeReviewReports(page, issueId, [reviewReport(issueId, reportId)]);
    await signIn(page);
    await page.goto(`/issues/${issueId}`);
    await page.locator("[data-issue-send-back]").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Review findings")).toBeVisible();

    const blocker = dialog.getByRole("button", { name: /Insert blocker-1/ });
    const nit = dialog.getByRole("button", { name: /Insert nit-2/ });
    const feedback = dialog.getByRole("textbox", { name: /^Feedback/ });
    await blocker.click();
    await expect(feedback).toHaveValue(
      new RegExp(`\\[blocker-1\\]\\(#review-${reportId}-finding-blocker-1\\)`),
    );
    await nit.click();
    const quoted = await feedback.inputValue();
    expect(quoted).toContain(`[nit-2](#review-${reportId}-finding-nit-2)`);
    expect(quoted).toContain("The report path drops the snapshot.");
    expect(quoted).toContain("Suggested action: Freeze the snapshot in the report row.");
    expect(quoted).toContain("Reviewer bot");
    expect(quoted).toContain("visit 2");

    const edited = `${quoted.replace(
      "Freeze the snapshot in the report row.",
      "Keep the snapshot frozen in the report row.",
    )}\n\nPlease also add a regression test.`;
    await feedback.fill(edited);
    await dialog.getByRole("button", { name: "Send back" }).click();

    await expect(dialog).toBeHidden();
    await expect(page.locator('[data-issue-status="todo"]')).toBeVisible();
    const issue = await admin.get(`/api/issues/${issueId}`);
    expect(issue.status()).toBe(200);
    expect(field(await issue.json(), "status")).toBe("todo");
    expect(await commentBodies(issueId)).toEqual([edited]);

    const issuesAfter = await admin.get(`/api/projects/${fixture.projectId}/issues`);
    expect(issuesAfter.status()).toBe(200);
    const afterList = list(await issuesAfter.json());
    expect(afterList).toHaveLength(issueCountBefore);
    expect(afterList.some((entry) => field(entry, "title") === "blocker-1")).toBe(false);
  } finally {
    await context.close();
  }
});

test("refuses a finding quote that would exceed the feedback limit", async ({ browser }) => {
  const issueId = await createReviewIssue("Keep quoted feedback within the limit");
  const reportId = `report-limit-${randomUUID().slice(0, 8)}`;
  const base = reviewReport(issueId, reportId);
  const longEvidence = "E".repeat(3_900);
  const longAction = "A".repeat(3_900);
  const report = {
    ...base,
    findings: [1, 2, 3].map((index) => ({
      id: `large-${index}`,
      severity: "major",
      evidence: longEvidence,
      suggestedAction: longAction,
      path: `src/large-${index}.ts`,
      link: `#review-${reportId}-finding-large-${index}`,
    })),
  };
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await routeReviewReports(page, issueId, [report]);
    await signIn(page);
    await page.goto(`/issues/${issueId}`);
    await page.locator("[data-issue-send-back]").click();
    const dialog = page.getByRole("dialog");
    const feedback = dialog.getByRole("textbox", { name: /^Feedback/ });
    await dialog.getByRole("button", { name: /Insert large-1/ }).click();
    await dialog.getByRole("button", { name: /Insert large-2/ }).click();
    const twoQuotes = await feedback.inputValue();
    await expect(dialog.getByText("This quote exceeds the feedback limit.")).toBeVisible();
    await expect(dialog.getByRole("button", { name: /Insert large-3/ })).toBeDisabled();
    expect(await feedback.inputValue()).toBe(twoQuotes);
    expect(twoQuotes).toContain(`#review-${reportId}-finding-large-1`);
    expect(twoQuotes).not.toContain(`#review-${reportId}-finding-large-3`);
  } finally {
    await context.close();
  }
});

test("keeps plain editable feedback when there are no review findings", async ({ browser }) => {
  const issueId = await createReviewIssue("Send back with free text only");
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await routeReviewReports(page, issueId, []);
    await signIn(page);
    await page.goto(`/issues/${issueId}`);
    await page.locator("[data-issue-send-back]").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("Review findings")).toHaveCount(0);
    const feedback = dialog.getByRole("textbox", { name: /Feedback/ });
    await feedback.fill("Please fix the failing test without findings.");
    await dialog.getByRole("button", { name: "Send back" }).click();
    await expect(dialog).toBeHidden();
    expect(field(await (await admin.get(`/api/issues/${issueId}`)).json(), "status")).toBe("todo");
    expect(await commentBodies(issueId)).toEqual(["Please fix the failing test without findings."]);
  } finally {
    await context.close();
  }
});

test("shows the interruption warning in Send back and handles a stale attempt conflict", async ({
  browser,
}) => {
  const issueId = await createReviewIssue("Interrupt a changed review attempt");
  const contextResponse = await admin.get(`/api/issues/${issueId}/review-context`);
  expect(contextResponse.status()).toBe(200);
  const contextBody = await contextResponse.json();
  const visits = list(field(contextBody, "visits"));
  const openVisit = visits.find((visit) => field(visit, "exitedAt") === null) ?? visits[0];
  const visitId = text(field(openVisit, "id"), "open visit id");
  const baseSha = "c".repeat(40);
  const headSha = "d".repeat(40);
  const staleContext = {
    ...contextBody,
    interruption: {
      issueId,
      visitId,
      attempt: {
        dispatchId: "stale-dispatch",
        dispatchAttemptId: "stale-attempt",
        state: "running",
        visitId,
        requestedByHumanId: fixture.adminHumanId,
        target: { baseSha, headSha },
      },
      warning: "A review is running. Acting now will cancel it.",
    },
  };
  let contextRequests = 0;

  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await routeReviewReports(page, issueId, []);
    await page.route(`**/api/issues/${issueId}/review-context`, async (route) => {
      contextRequests += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(staleContext),
      });
    });
    await signIn(page);
    await page.goto(`/issues/${issueId}`);
    await expect(page.locator('[data-review-interruption="running"]')).toBeVisible();
    const beforeOpenRequests = contextRequests;
    await page.locator("[data-issue-send-back]").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator('[data-review-interruption="running"]')).toBeVisible();
    await expect(dialog).toContainText("A review is running. Acting now will cancel it.");
    const feedback = dialog.getByRole("textbox", { name: /^Feedback/ });
    await feedback.fill("Keep my draft when the attempt is stale.");
    await dialog.getByRole("button", { name: "Send back and cancel review" }).click();

    await expect(dialog.getByText("Could not send back issue")).toBeVisible();
    await expect(dialog).toContainText("no longer matches");
    await expect(dialog).toBeVisible();
    await expect(feedback).toHaveValue("Keep my draft when the attempt is stale.");
    expect(contextRequests).toBeGreaterThan(beforeOpenRequests);
    expect(field(await (await admin.get(`/api/issues/${issueId}`)).json(), "status")).toBe(
      "review",
    );
    expect(await commentBodies(issueId)).toEqual([]);
  } finally {
    await context.close();
  }
});

test("surfaces the conflict's current review attempt in the Send back warning", async ({
  browser,
}) => {
  const issueId = await createReviewIssue("Conflict shows the newer review attempt");
  const contextResponse = await admin.get(`/api/issues/${issueId}/review-context`);
  expect(contextResponse.status()).toBe(200);
  const contextBody = await contextResponse.json();
  const visits = list(field(contextBody, "visits"));
  const openVisit = visits.find((visit) => field(visit, "exitedAt") === null) ?? visits[0];
  const visitId = text(field(openVisit, "id"), "open visit id");
  const newInterruption = {
    issueId,
    visitId,
    attempt: {
      dispatchId: "new-dispatch",
      dispatchAttemptId: "new-attempt",
      state: "running",
      visitId,
      requestedByHumanId: fixture.adminHumanId,
      target: { baseSha: "e".repeat(40), headSha: "f".repeat(40) },
    },
    warning: "A newer review is running. Submitting again will cancel it.",
  };
  let conflictServed = false;
  let contextRequests = 0;

  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await routeReviewReports(page, issueId, []);
    await page.route(`**/api/issues/${issueId}/review-context`, async (route) => {
      contextRequests += 1;
      if (conflictServed) await new Promise((resolve) => setTimeout(resolve, 800));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...contextBody,
          interruption: conflictServed ? newInterruption : null,
        }),
      });
    });
    await page.route(`**/api/issues/${issueId}/send-back`, async (route) => {
      conflictServed = true;
      await route.fulfill({
        status: 409,
        contentType: "application/problem+json",
        body: JSON.stringify({
          type: "about:blank",
          title: "Could not send back issue",
          status: 409,
          detail: "The review changed before this action. Refresh and try again.",
          code: "review_conflict",
          errors: [
            {
              pointer: "/expectedReview",
              detail: "The review visit, target or open attempt no longer matches.",
            },
          ],
          review: { issueId, expected: null, current: newInterruption },
        }),
      });
    });
    await signIn(page);
    await page.goto(`/issues/${issueId}`);
    await page.locator("[data-issue-send-back]").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator("[data-review-interruption]")).toHaveCount(0);
    const feedback = dialog.getByRole("textbox", { name: /Feedback/ });
    await feedback.fill("Keep my draft while the newer review is surfaced.");
    await dialog.getByRole("button", { name: "Send back" }).click();

    await expect(dialog.getByText("Could not send back issue")).toBeVisible();
    const conflictWarning = dialog.locator('[data-review-interruption-dispatch="new-dispatch"]');
    await expect(conflictWarning).toBeVisible();
    await expect(conflictWarning).toContainText(
      "A newer review is running. Submitting again will cancel it.",
    );
    expect(contextRequests).toBeGreaterThan(1);
    await expect(feedback).toHaveValue("Keep my draft while the newer review is surfaced.");
    await expect(conflictWarning).toBeVisible();
    expect(field(await (await admin.get(`/api/issues/${issueId}`)).json(), "status")).toBe(
      "review",
    );
  } finally {
    await context.close();
  }
});

test("a project reader cannot send back and does not see the action", async ({ browser }) => {
  const issueId = await createReviewIssue("Reader cannot decide");
  const reader = await createProjectReader();
  const readerApi = await request.newContext({ baseURL: baseUrl });
  try {
    const login = await readerApi.post("/api/auth/login", {
      data: { email: reader.email, password: reader.password },
    });
    expect(login.status()).toBe(200);
    await recordCookies(readerApi);
    expect((await readerApi.get(`/api/issues/${issueId}/review-reports`)).status()).toBe(200);
    const denied = await readerApi.post(`/api/issues/${issueId}/send-back`, {
      data: { body: "Reader cannot decide" },
    });
    expect(denied.status()).toBe(403);
    expect(denied.headers()["content-type"]).toContain("application/problem+json");
    expect(await denied.json()).toMatchObject({ code: "insufficient_project_access" });
  } finally {
    await readerApi.dispose();
  }

  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await signIn(page, reader.email, reader.password);
    await page.goto(`/issues/${issueId}`);
    await expect(page.getByRole("heading", { name: "Reader cannot decide" })).toBeVisible();
    await expect(page.locator("[data-issue-send-back]")).toHaveCount(0);
    expect(field(await (await admin.get(`/api/issues/${issueId}`)).json(), "status")).toBe(
      "review",
    );
    expect(await commentBodies(issueId)).toEqual([]);
  } finally {
    await context.close();
  }
});
