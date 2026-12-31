// #415: browser acceptance through the REAL production Runner CLI, real
// server/Postgres and disposable Git checkouts. Requires a running stack with
// ORRERY_REVIEW_INSPECTION=true and bubblewrap installed (the CI e2e job sets
// both). No request interception or simulated Runner is used in this path.
import { randomUUID } from "node:crypto";
import { expect, request, test, type APIRequestContext, type Page } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD, recordSecret } from "./admin.ts";
import { startReviewRunnerFixture, type ReviewRunnerFixture } from "./review-runner.ts";

const configuredUrl = process.env.ORRERY_URL;
if (!configuredUrl) throw new Error("Set ORRERY_URL to a running Orrery");
const baseUrl: string = configuredUrl;

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
const text = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value === "") throw new Error(`missing ${what}`);
  return value;
};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : undefined;
const secret = (prefix: string): string =>
  `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

let admin: APIRequestContext;
let fixture: ReviewRunnerFixture | undefined;

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  await recordSecret(ADMIN_PASSWORD);
  admin = await request.newContext({ baseURL: baseUrl });
  const login = await admin.post("/api/auth/login", {
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(login.status()).toBe(200);
  const state = await admin.storageState();
  for (const cookie of state.cookies) await recordSecret(cookie.value);
});

test.afterAll(async () => {
  if (fixture !== undefined) {
    await fixture.stop();
    await fixture.cleanup();
  }
  await admin?.dispose();
});

async function ensureFixture(): Promise<ReviewRunnerFixture> {
  if (fixture === undefined) {
    fixture = await startReviewRunnerFixture(admin, baseUrl);
  }
  return fixture;
}

async function signIn(page: Page) {
  await recordSecret(ADMIN_PASSWORD);
  await page.goto("/signin");
  await page.getByLabel("Email").fill(ADMIN_EMAIL);
  await page.getByLabel("Password").fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText(`Signed in as ${ADMIN_EMAIL}.`)).toBeVisible();
  for (const cookie of await page.context().cookies()) await recordSecret(cookie.value);
}

async function createReviewIssue(
  current: ReviewRunnerFixture,
  title: string,
  body: string,
): Promise<string> {
  const created = await admin.post(`/api/projects/${current.projectId}/issues`, {
    data: { title, body },
  });
  expect(created.status(), await created.text()).toBe(201);
  const issueId = text(field(await created.json(), "id"), "issue id");
  const moved = await admin.patch(`/api/issues/${issueId}`, { data: { status: "review" } });
  expect(moved.status(), await moved.text()).toBe(200);
  return issueId;
}

async function addComment(issueId: string, body: string): Promise<void> {
  const response = await admin.post(`/api/issues/${issueId}/comments`, { data: { body } });
  expect(response.status(), await response.text()).toBe(201);
}

async function commentsOf(issueId: string): Promise<string[]> {
  const response = await admin.get(`/api/issues/${issueId}/comments`);
  expect(response.status()).toBe(200);
  return list(await response.json()).map((comment) => text(field(comment, "body"), "comment body"));
}

async function reportsOf(issueId: string): Promise<Array<Record<string, unknown>>> {
  const response = await admin.get(`/api/issues/${issueId}/review-reports`);
  if (response.status() === 404) return [];
  expect(response.status()).toBe(200);
  return list(await response.json()).map((report) => recordOf(report) ?? {});
}

async function attemptsOf(issueId: string): Promise<Array<Record<string, unknown>>> {
  const response = await admin.get(`/api/issues/${issueId}/review-attempts`);
  if (response.status() === 404) return [];
  expect(response.status()).toBe(200);
  return list(await response.json()).map((attempt) => recordOf(attempt) ?? {});
}

async function waitForAttemptState(
  issueId: string,
  state: string,
  timeout = 30_000,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const attempts = await attemptsOf(issueId);
        return attempts[0]?.state;
      },
      { timeout },
    )
    .toBe(state);
}

async function previewAndConfirm(
  page: Page,
  current: ReviewRunnerFixture,
  issueId: string,
): Promise<void> {
  await page.goto(`/issues/${issueId}`);
  await expect(page.locator('[data-review-preflight="eligible"]')).toBeVisible({
    timeout: 30_000,
  });
  await page.getByLabel("Base revision").fill(current.baseCommit);
  await page.getByLabel("Head revision").fill(current.headCommit);
  await page.locator("[data-review-preflight-preview]").click();
  const resolved = page.locator(
    '[data-review-preflight-item][data-review-preflight-status="resolved"]',
  );
  await expect(resolved).toBeVisible({ timeout: 30_000 });
  await expect(resolved.locator("[data-review-preflight-pair]")).toContainText(
    `${current.baseCommit}..${current.headCommit}`,
  );
  await expect(resolved.locator("[data-review-preflight-summary]")).toContainText(/1 changed file/);
  await expect(resolved.locator("[data-review-preflight-files]")).toContainText("feature.txt");
  await resolved.locator("[data-review-preflight-confirm]").click();
  await expect(resolved.locator("[data-review-preflight-confirmed]")).toBeVisible({
    timeout: 15_000,
  });
  const confirmation = page.locator("[data-review-delegation-confirmation]");
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText(
    `${current.baseCommit.slice(0, 7)}..${current.headCommit.slice(0, 7)}`,
  );
}

async function ensureReviewerSelection(page: Page, current: ReviewRunnerFixture): Promise<void> {
  const ready = page.locator('[data-review-delegation="ready"]');
  if (await ready.isVisible().catch(() => false)) return;
  const harness = page.getByRole("combobox", { name: "Reviewer Harness" });
  await harness.click();
  await page.getByRole("option", { name: current.harnessDisplayName, exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Reviewer model" })).toContainText(
    current.modelLabel,
  );
  await expect(ready).toBeVisible();
}

async function delegateReview(page: Page, current: ReviewRunnerFixture, issueId: string) {
  await ensureReviewerSelection(page, current);
  await page.locator("[data-review-delegation-trigger]").click();
  const dialog = page.locator("[data-review-delegation-dialog]");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(current.harnessDisplayName);
  await expect(dialog).toContainText(current.modelLabel);
  await expect(dialog).toContainText("Tests not run");
  await expect(dialog).toContainText(`Base ${current.baseCommit}`);
  await expect(dialog).toContainText(`Head ${current.headCommit}`);
  const dispatchResponse = page.waitForResponse(
    (response) =>
      response.url().includes(`/api/issues/${issueId}/dispatches`) &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Confirm and delegate review", exact: true }).click();
  const response = await dispatchResponse;
  expect(response.status(), await response.text()).toBe(201);
  await expect(dialog).toBeHidden();
}

async function waitForReportCount(page: Page, count: number): Promise<void> {
  await expect(page.locator("[data-review-report]")).toHaveCount(count, { timeout: 60_000 });
}

test("a real Runner publishes a report; browser links, notification, editable sendback and retention work", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const current = await ensureFixture();
  const title = `Real runner review ${randomUUID().slice(0, 6)}`;
  const discussion = secret("SECRET_DISCUSSION");
  const issueId = await createReviewIssue(
    current,
    title,
    "Check the pinned change. Keep the review independent.",
  );
  await addComment(issueId, discussion);

  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await signIn(page);
    await previewAndConfirm(page, current, issueId);
    await delegateReview(page, current, issueId);
    await waitForReportCount(page, 1);

    const reportLocator = page.locator("[data-review-report]").first();
    await expect(reportLocator).toHaveAttribute("data-review-report-mode", "inspect");
    await expect(reportLocator).toHaveAttribute(
      "data-review-report-recommendation",
      "request_changes",
    );
    await expect(reportLocator).toContainText("Tests not run");
    await expect(reportLocator).toContainText("stub-finding");
    await expect(reportLocator).toContainText(title);
    await expect(reportLocator).toContainText(current.headCommit);
    await expect(reportLocator).toContainText(discussion);
    await expect(page.locator("[data-issue-status]")).toHaveAttribute(
      "data-issue-status",
      "review",
    );

    const reports = await reportsOf(issueId);
    expect(reports).toHaveLength(1);
    const report = reports[0]!;
    const reportId = text(report.id, "report id");
    expect(report.recommendation).toBe("request_changes");
    expect(report.reviewer).toMatchObject({
      harness: current.harnessId,
      model: current.modelId,
    });
    expect(report.findings).toHaveLength(1);
    expect(list(report.findings)[0]).toMatchObject({
      id: "stub-finding",
      severity: "minor",
      path: "feature.txt",
      line: 1,
    });
    const attempts = await attemptsOf(issueId);
    expect(attempts[0]).toMatchObject({
      state: "reported",
      recommendation: "request_changes",
      reportId,
    });

    // Notification link: async #review-history target mounts and scrolls.
    await page.setViewportSize({ width: 1000, height: 420 });
    await page.goto("/notifications");
    const notification = page
      .locator('[data-notification-row][data-notification-kind="review_result"]')
      .filter({ hasText: title })
      .first();
    await expect(notification).toBeVisible({ timeout: 15_000 });
    await notification.getByRole("link").click();
    await expect(page).toHaveURL(new RegExp(`/issues/${issueId}#review-history$`));
    const historyAnchor = page.locator("#review-history");
    await expect(historyAnchor).toBeVisible();
    await expect(historyAnchor).toBeInViewport();

    // Queue link: evidence, current recommendation and delegate-review hash.
    await page.goto(`/workspaces/${current.workspaceId}/review`);
    const row = page.locator(`[data-review-row][data-review-issue-id="${issueId}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    const evidence = row.locator('[data-review-evidence="row"]');
    await expect(evidence).toHaveAttribute("data-review-queue-latest-attempt", "reported");
    await expect(evidence).toHaveAttribute("data-review-queue-current-recommendations", "1");
    await expect(row.locator("[data-review-report-link]")).toHaveCount(1);
    await row.getByRole("button", { name: "Send back" }).click();
    const draft = page.getByRole("dialog");
    await draft.getByRole("button", { name: /Insert stub-finding/ }).click();
    await expect(draft.getByRole("textbox", { name: /^Feedback/ })).toHaveValue(/stub-finding/);
    await page.keyboard.press("Escape");
    await draft.getByRole("button", { name: "Keep editing" }).click();
    await expect(draft.getByRole("textbox", { name: /^Feedback/ })).toHaveValue(/stub-finding/);
    await page.keyboard.press("Escape");
    await draft.getByRole("button", { name: "Discard changes", exact: true }).click();
    await expect(draft).toBeHidden();
    await row
      .locator("[data-review-row-main]")
      .getByText(/^[A-Z]+-\d+$/)
      .click();
    const inspector = page.locator(`[data-review-inspector-content="${issueId}"]`);
    await expect(inspector).toContainText("Tests not run");
    await inspector.locator("[data-review-delegate-link]").click();
    await expect(page).toHaveURL(new RegExp(`/issues/${issueId}#delegate-review$`));
    const delegateAnchor = page.locator("#delegate-review");
    await expect(delegateAnchor).toBeVisible();
    await expect(delegateAnchor).toBeInViewport();

    // Finding link: a direct async anchor to a report-local finding scrolls.
    await page.goto(`/issues/${issueId}#review-${reportId}-finding-stub-finding`);
    const findingAnchor = page.locator(`#review-${reportId}-finding-stub-finding`);
    await expect(findingAnchor).toBeVisible({ timeout: 15_000 });
    await expect(findingAnchor).toBeInViewport();
    await expect(findingAnchor).toContainText("stub-finding");

    // Editable send back quotes the real report finding, allows edits, and
    // moves the issue to Todo without touching the report.
    await page.goto(`/issues/${issueId}`);
    await expect(page.locator("[data-review-report]")).toHaveAttribute(
      "data-review-report",
      reportId,
    );
    await page.locator("[data-issue-send-back]").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("[data-review-finding-picker]")).toBeVisible();
    await dialog.getByRole("button", { name: /Insert stub-finding/ }).click();
    const feedback = dialog.getByRole("textbox", { name: /^Feedback/ });
    const quote = await feedback.inputValue();
    expect(quote).toContain(`#review-${reportId}-finding-stub-finding`);
    expect(quote).toContain("The pinned comparison deserves a human check");
    expect(quote).toContain("Suggested action:");
    const edited = `${quote}\n\nPlease address this before re-requesting review ${randomUUID().slice(0, 6)}.`;
    await feedback.fill(edited);
    await dialog.getByRole("button", { name: "Send back", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.locator("[data-issue-status]")).toHaveAttribute("data-issue-status", "todo");
    const comments = await commentsOf(issueId);
    expect(comments.at(-1)).toBe(edited);
    expect(comments.at(-1)).toContain(`#review-${reportId}-finding-stub-finding`);
    expect(await reportsOf(issueId)).toHaveLength(1);
    await page.reload();
    await expect(page.locator(`[data-review-report="${reportId}"]`)).toContainText("stub-finding");
  } finally {
    await context.close();
  }
});

test("repeated independent real-runner reports keep opposing recommendations and expose disagreement", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const current = await ensureFixture();
  const title = `Disagreement review ${randomUUID().slice(0, 6)}`;
  const issueId = await createReviewIssue(current, title, "Review the pinned comparison.");

  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await signIn(page);
    await previewAndConfirm(page, current, issueId);
    await delegateReview(page, current, issueId);
    await waitForReportCount(page, 1);
    await expect(page.locator("[data-review-report]").first()).toContainText(title);

    // A later discussion comment switches the deterministic harness behavior
    // without changing requirements, so both reports stay current.
    await addComment(issueId, "REVIEW_BEHAVIOR:approve");
    await ensureReviewerSelection(page, current);
    await delegateReview(page, current, issueId);
    await waitForReportCount(page, 2);

    const reports = await reportsOf(issueId);
    expect(reports).toHaveLength(2);
    const recommendations = reports
      .map((report) => text(report.recommendation, "recommendation"))
      .toSorted((a, b) => a.localeCompare(b));
    expect(recommendations).toEqual(["recommend_approval", "request_changes"]);
    const approval = reports.find((report) => report.recommendation === "recommend_approval")!;
    const changes = reports.find((report) => report.recommendation === "request_changes")!;
    expect(approval.id).not.toBe(changes.id);
    expect(text(approval.summary, "approval summary")).toContain(title);
    expect(text(changes.summary, "changes summary")).toContain(title);
    expect(list(changes.findings)).toHaveLength(1);
    expect(list(approval.findings)).toHaveLength(0);

    await expect(page.locator("[data-review-disagreement]")).toHaveAttribute(
      "data-review-disagreement",
      "true",
    );
    await expect(page.locator("[data-review-reviewers-disagree]")).toBeVisible();
    await expect(page.locator("[data-review-disagreement-message]")).toContainText(
      "Current reviewers disagree",
    );
    await expect(
      page.locator('[data-review-report-recommendation="recommend_approval"]'),
    ).toBeVisible();
    await expect(
      page.locator('[data-review-report-recommendation="request_changes"]'),
    ).toBeVisible();

    await page.goto(`/workspaces/${current.workspaceId}/review`);
    const row = page.locator(`[data-review-row][data-review-issue-id="${issueId}"]`);
    await expect(row).toBeVisible({ timeout: 15_000 });
    const evidence = row.locator('[data-review-evidence="row"]');
    await expect(evidence).toHaveAttribute("data-review-queue-disagree", "true");
    await expect(evidence).toHaveAttribute("data-review-queue-current-recommendations", "2");
    await expect(row.locator("[data-review-disagree-token]")).toBeVisible();
    await expect(row.locator("[data-review-report-link]")).toHaveCount(2);
  } finally {
    await context.close();
  }
});

test("interrupting a held real-runner attempt cancels it and leaves the issue in Todo", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const current = await ensureFixture();
  const issueId = await createReviewIssue(
    current,
    `Held review ${randomUUID().slice(0, 6)}`,
    "REVIEW_BEHAVIOR:hold",
  );
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await signIn(page);
    await previewAndConfirm(page, current, issueId);
    await delegateReview(page, current, issueId);
    await waitForAttemptState(issueId, "running");
    await page.reload();
    const warning = page.locator('[data-review-interruption="running"]');
    await expect(warning).toBeVisible({ timeout: 15_000 });
    await expect(warning).toContainText("A review is in progress");
    await page.getByRole("button", { name: "Close issue", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("cancel one review");
    await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
    await page.goto(`/workspaces/${current.workspaceId}/review`);
    const held = page.locator(`[data-review-row][data-review-issue-id="${issueId}"]`);
    await held.getByRole("button", { name: "Accept", exact: true }).click();
    await expect(page.getByRole("dialog")).toContainText("cancel one review");
    await page.keyboard.press("Escape");
    await held.getByRole("checkbox").click();
    await page.getByRole("button", { name: "Accept selected (1)" }).click();
    await expect(page.getByRole("dialog")).toContainText("Held review");
    await page.keyboard.press("Escape");
    await waitForAttemptState(issueId, "running");
    await page.goto(`/issues/${issueId}`);
    await expect(warning).toBeVisible();

    await page.locator("[data-issue-send-back]").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('[data-review-interruption="running"]')).toBeVisible();
    await expect(dialog).toContainText("Acting now will cancel it");
    await dialog
      .getByRole("textbox", { name: /^Feedback/ })
      .fill("Stop the stalled review and keep working.");
    await dialog.getByRole("button", { name: "Send back and cancel review", exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.locator("[data-issue-status]")).toHaveAttribute("data-issue-status", "todo");
    await expect.poll(async () => (await attemptsOf(issueId))[0]?.state).toBe("cancelled");
    expect(await reportsOf(issueId)).toHaveLength(0);
    const comments = await commentsOf(issueId);
    expect(comments.at(-1)).toBe("Stop the stalled review and keep working.");
    await page.reload();
    await expect(page.locator('[data-review-latest-attempt="cancelled"]')).toBeVisible();
    await expect
      .poll(async () => {
        const fleet = await admin.get(`/api/workspaces/${current.workspaceId}/runners`);
        if (fleet.status() !== 200) return undefined;
        const body: unknown = await fleet.json();
        const runners = list(field(body, "hosts")).flatMap((host) => list(field(host, "runners")));
        return field(
          runners.find((runner) => field(runner, "id") === current.runnerId),
          "presence",
        );
      })
      .toBe("online");
  } finally {
    await context.close();
  }
});

test("Review keeps delegation unavailable until a comparison is confirmed, Todo keeps Delegate to Runner, and the delegate deep link scrolls", async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const current = await ensureFixture();
  const issueId = await createReviewIssue(
    current,
    `Unavailable review ${randomUUID().slice(0, 6)}`,
    "Waiting for a confirmed comparison.",
  );
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await signIn(page);
    await page.goto(`/issues/${issueId}`);
    await expect(page.locator("[data-review-delegation]")).toHaveAttribute(
      "data-review-delegation",
      "unavailable",
    );
    await expect(page.locator("[data-review-delegation-next-step]")).toContainText(
      "Preview and confirm a comparison",
    );
    await expect(page.locator("[data-review-delegation-trigger]")).toBeDisabled();
    await expect(page.locator("[data-delegate-trigger]")).toHaveCount(0);

    const todo = await admin.post(`/api/projects/${current.projectId}/issues`, {
      data: { title: `Todo delegate ${randomUUID().slice(0, 6)}` },
    });
    expect(todo.status(), await todo.text()).toBe(201);
    const todoId = text(field(await todo.json(), "id"), "todo issue id");
    await page.goto(`/issues/${todoId}`);
    await expect(page.locator("[data-delegate-trigger]")).toBeVisible();
    await expect(page.locator("[data-review-delegation]")).toHaveCount(0);

    // The fragment target mounts after async data loading and scrolls itself.
    await page.setViewportSize({ width: 1000, height: 420 });
    await page.goto(`/issues/${issueId}#delegate-review`);
    const delegateAnchor = page.locator("#delegate-review");
    await expect(delegateAnchor).toBeVisible({ timeout: 15_000 });
    await expect(delegateAnchor).toBeInViewport();
  } finally {
    await context.close();
  }
});

test("production-runner reports survive Trash/restore then purge with the issue and workspace", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const current = await ensureFixture();
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await signIn(page);
    const title = `Retention review ${randomUUID().slice(0, 6)}`;
    const issueId = await createReviewIssue(current, title, "Check retention of the report.");
    await previewAndConfirm(page, current, issueId);
    await delegateReview(page, current, issueId);
    await waitForReportCount(page, 1);
    expect(await reportsOf(issueId)).toHaveLength(1);

    const trashed = await admin.delete(`/api/issues/${issueId}`);
    expect(trashed.status(), await trashed.text()).toBe(204);
    expect((await admin.get(`/api/issues/${issueId}/review-reports`)).status()).toBe(404);
    expect((await admin.get(`/api/issues/${issueId}/review-attempts`)).status()).toBe(404);
    const hiddenNotifications = await admin.get("/api/notifications");
    expect(hiddenNotifications.status()).toBe(200);
    expect(
      list(field(await hiddenNotifications.json(), "items")).filter(
        (item) => field(recordOf(field(item, "issue")), "id") === issueId,
      ),
    ).toHaveLength(0);

    const restored = await admin.post(`/api/issues/${issueId}/restore`, { data: {} });
    expect(restored.status(), await restored.text()).toBe(200);
    expect(await reportsOf(issueId)).toHaveLength(1);
    await page.goto(`/issues/${issueId}`);
    await expect(page.locator("[data-review-report]").first()).toContainText("stub-finding");

    expect((await admin.delete(`/api/issues/${issueId}`)).status()).toBe(204);
    const purged = await admin.post(`/api/issues/${issueId}/purge`, { data: {} });
    expect(purged.status(), await purged.text()).toBe(200);
    expect((await admin.get(`/api/issues/${issueId}/review-reports`)).status()).toBe(404);

    // A second production report is still present when the whole workspace is
    // deleted from the browser Danger Zone.
    const workspaceIssueTitle = `Workspace purge review ${randomUUID().slice(0, 6)}`;
    const workspaceIssue = await createReviewIssue(
      current,
      workspaceIssueTitle,
      "Report retained until workspace deletion.",
    );
    await page.goto(`/issues/${workspaceIssue}`);
    await previewAndConfirm(page, current, workspaceIssue);
    await delegateReview(page, current, workspaceIssue);
    await waitForReportCount(page, 1);
    expect(await reportsOf(workspaceIssue)).toHaveLength(1);

    await current.stop();
    await page.goto(`/workspaces/${current.workspaceId}?tab=settings`);
    await expect(
      page.getByRole("heading", { level: 1, name: current.workspaceName }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Danger Zone" })).toBeVisible();
    await page.getByRole("button", { name: "Delete workspace", exact: true }).click();
    const deleteDialog = page.getByRole("dialog");
    await expect(
      deleteDialog.getByRole("heading", { name: `Delete "${current.workspaceName}"?` }),
    ).toBeVisible();
    await deleteDialog.getByLabel("Type the workspace name to confirm").fill(current.workspaceName);
    await deleteDialog.getByRole("button", { name: "Delete workspace", exact: true }).click();
    await expect(page).toHaveURL(/\/workspaces\/[0-9a-f-]+$/);
    await expect
      .poll(async () => (await admin.get(`/api/workspaces/${current.workspaceId}`)).status())
      .toBe(404);
    expect((await admin.get(`/api/projects/${current.projectId}`)).status()).toBe(404);
    expect((await admin.get(`/api/issues/${workspaceIssue}`)).status()).toBe(404);
    expect((await admin.get(`/api/issues/${workspaceIssue}/review-reports`)).status()).toBe(404);
  } finally {
    await context.close();
  }
});
