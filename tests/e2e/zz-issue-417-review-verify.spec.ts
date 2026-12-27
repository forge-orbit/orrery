// #417: verification browser acceptance through the REAL production Runner
// CLI, real server/Postgres, owner-approved checks.json and disposable Git
// checkouts. Requires ORRERY_REVIEW_VERIFICATION=true and bubblewrap/prlimit.
import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

async function createReviewIssue(current: ReviewRunnerFixture, title: string): Promise<string> {
  const created = await admin.post(`/api/projects/${current.projectId}/issues`, {
    data: {
      title,
      body: "Review the pinned change. Verification runs only approved checks.",
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const issueId = text(field(await created.json(), "id"), "issue id");
  const moved = await admin.patch(`/api/issues/${issueId}`, { data: { status: "review" } });
  expect(moved.status(), await moved.text()).toBe(200);
  return issueId;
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
  await resolved.locator("[data-review-preflight-confirm]").click();
  await expect(resolved.locator("[data-review-preflight-confirmed]")).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.locator("[data-review-delegation-confirmation]")).toBeVisible();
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

async function readCheckRoot(current: ReviewRunnerFixture): Promise<string[]> {
  try {
    return await readdir(join(current.stateDir, "review-checks"));
  } catch {
    return [];
  }
}

test("a real Runner executes exactly the confirmed approved checks and keeps trusted evidence separate in the browser", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const current = await ensureFixture();
  expect(current.verificationSupported).toBe(true);
  const issueId = await createReviewIssue(current, `Verify review ${randomUUID().slice(0, 6)}`);
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await signIn(page);
    await previewAndConfirm(page, current, issueId);
    await ensureReviewerSelection(page, current);
    await page.getByRole("radio", { name: "Verify with tests" }).click();
    await expect(page.locator("[data-review-delegation-checks]")).toBeVisible();
    await page.getByRole("checkbox", { name: "Unit tests", exact: true }).click();
    await page.getByRole("checkbox", { name: "Service integration tests", exact: true }).click();
    await expect(page.locator("[data-review-delegation]")).toHaveAttribute(
      "data-review-delegation",
      "ready",
    );
    await page.locator("[data-review-delegation-trigger]").click();
    const dialog = page.locator("[data-review-delegation-dialog]");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Verify with tests");
    await expect(dialog.locator("[data-review-delegation-dialog-check]")).toHaveText([
      /Unit tests/,
      /Service integration tests/,
    ]);
    await expect(
      dialog.locator("[data-review-delegation-dialog-catalog-revision]"),
    ).toHaveAttribute("data-review-delegation-dialog-catalog-revision", current.catalogRevision);
    await expect(dialog.locator('[data-review-delegation-dialog-check="unit"]')).toContainText(
      "network isolated",
    );
    const dispatchResponse = page.waitForResponse(
      (response) =>
        response.url().includes(`/api/issues/${issueId}/dispatches`) &&
        response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Confirm and delegate review", exact: true }).click();
    expect((await dispatchResponse).status()).toBe(201);
    await expect(dialog).toBeHidden();

    await expect(page.locator("[data-review-report]")).toHaveCount(1, { timeout: 60_000 });
    const reportLocator = page.locator("[data-review-report]").first();
    await expect(reportLocator).toHaveAttribute("data-review-report-mode", "verify");
    await expect(reportLocator.locator("[data-review-report-check-ids]")).toHaveAttribute(
      "data-review-report-check-ids",
      "unit,services",
    );
    await expect(reportLocator).toContainText("Unit tests (unit)");
    await expect(reportLocator).toContainText("Service integration tests (services)");
    await expect(reportLocator).toContainText("Runner-observed checks: 1 passed, 1 skipped");
    await expect(reportLocator).toContainText("Skip reason: service unavailable");
    await expect(reportLocator.locator("[data-review-report-check-run]")).toContainText(
      "backend bubblewrap",
    );
    await expect(reportLocator.locator("[data-review-report-check-run]")).toContainText(
      "network isolated",
    );
    await expect(reportLocator).toContainText("trusted Runner separately");

    const reports = await reportsOf(issueId);
    expect(reports).toHaveLength(1);
    const report = reports[0]!;
    expect(report.mode).toBe("verify");
    expect(report.checkIds).toEqual(["unit", "services"]);
    expect(report.testsNotRun).toBe(false);
    expect(report.runnerChecksReported).toBe(true);
    expect(report.observedChecks).toHaveLength(2);
    expect(list(report.observedChecks)[0]).toMatchObject({
      id: "unit",
      status: "passed",
    });
    expect(list(report.observedChecks)[1]).toMatchObject({
      id: "services",
      status: "skipped",
      skipReason: "service_unavailable",
    });
    expect(report.observedCheckRun).toMatchObject({
      backend: "bubblewrap",
      network: "isolated",
    });
    expect(field(recordOf(report.observedCheckRun), "exported")).toBeDefined();
    expect(field(recordOf(report.observedCheckRun), "catalogRevision")).toBe(
      current.catalogRevision,
    );
    const attempts = await attemptsOf(issueId);
    expect(attempts[0]).toMatchObject({
      mode: "verify",
      checkIds: ["unit", "services"],
      catalogRevision: current.catalogRevision,
      state: "reported",
    });
    await expect.poll(() => readCheckRoot(current)).toEqual([]);
  } finally {
    await context.close();
  }
});

test("interrupting verification during an isolated check cancels it, cleans up and records no report", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const current = await ensureFixture();
  const issueId = await createReviewIssue(current, `Slow verify ${randomUUID().slice(0, 6)}`);
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await signIn(page);
    await previewAndConfirm(page, current, issueId);
    await ensureReviewerSelection(page, current);
    await page.getByRole("radio", { name: "Verify with tests" }).click();
    await page.getByRole("checkbox", { name: "Slow bounded check", exact: true }).click();
    await expect(page.locator("[data-review-delegation]")).toHaveAttribute(
      "data-review-delegation",
      "ready",
    );
    await page.locator("[data-review-delegation-trigger]").click();
    const dialog = page.locator("[data-review-delegation-dialog]");
    await expect(dialog).toContainText("Verify with tests");
    await expect(dialog.locator("[data-review-delegation-dialog-check]")).toHaveText([
      /Slow bounded check/,
    ]);
    await page.getByRole("button", { name: "Confirm and delegate review", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect
      .poll(async () => (await attemptsOf(issueId))[0]?.state, { timeout: 30_000 })
      .toBe("running");
    await page.reload();
    const warning = page.locator('[data-review-interruption="running"]');
    await expect(warning).toBeVisible({ timeout: 15_000 });
    await page.locator("[data-issue-send-back]").click();
    const sendBack = page.getByRole("dialog");
    await expect(sendBack).toContainText("Acting now will cancel it");
    await sendBack
      .getByRole("textbox", { name: /^Feedback/ })
      .fill("Stop the slow verification check.");
    await sendBack
      .getByRole("button", { name: "Send back and cancel review", exact: true })
      .click();
    await expect(sendBack).toBeHidden({ timeout: 15_000 });
    await expect
      .poll(async () => (await attemptsOf(issueId))[0]?.state, { timeout: 15_000 })
      .toBe("cancelled");
    expect(await reportsOf(issueId)).toHaveLength(0);
    await expect.poll(() => readCheckRoot(current), { timeout: 15_000 }).toEqual([]);
  } finally {
    await context.close();
  }
});

test("a changed declaration with the same id and label is refused without downgrade", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const current = await ensureFixture();
  const issueId = await createReviewIssue(current, `Changed catalog ${randomUUID().slice(0, 6)}`);
  const checksPath = join(current.configDir, "checks.json");
  const originalChecks = await readFile(checksPath, "utf8");
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await signIn(page);
    await previewAndConfirm(page, current, issueId);
    await ensureReviewerSelection(page, current);
    await page.getByRole("radio", { name: "Verify with tests" }).click();
    await page.getByRole("checkbox", { name: "Unit tests", exact: true }).click();
    await expect(page.locator("[data-review-delegation]")).toHaveAttribute(
      "data-review-delegation",
      "ready",
    );
    await page.locator("[data-review-delegation-trigger]").click();
    const dialog = page.locator("[data-review-delegation-dialog]");
    await expect(dialog).toContainText("Catalog revision");

    // Same id and label, changed args: the Runner's local approved declaration
    // revision no longer matches what the human confirmed.
    const parsed: unknown = JSON.parse(originalChecks);
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error("checks.json fixture is not an object");
    }
    const checksValue = Reflect.get(parsed, "checks");
    if (!Array.isArray(checksValue)) throw new Error("checks.json fixture has no checks array");
    const unit = checksValue.find((entry) => field(entry, "id") === "unit");
    if (typeof unit !== "object" || unit === null) throw new Error("missing unit check fixture");
    expect(field(unit, "label")).toBe("Unit tests");
    Reflect.set(unit, "args", ["review-check-slow.mjs"]);
    await writeFile(checksPath, `${JSON.stringify(parsed, null, 2)}\n`);

    const dispatchResponse = page.waitForResponse(
      (response) =>
        response.url().includes(`/api/issues/${issueId}/dispatches`) &&
        response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Confirm and delegate review", exact: true }).click();
    expect((await dispatchResponse).status()).toBe(201);
    await expect(dialog).toBeHidden();

    await expect
      .poll(async () => (await attemptsOf(issueId))[0]?.state, { timeout: 30_000 })
      .toBe("failed");
    const attempts = await attemptsOf(issueId);
    expect(attempts[0]).toMatchObject({
      mode: "verify",
      checkIds: ["unit"],
      catalogRevision: current.catalogRevision,
      state: "failed",
    });
    expect(await reportsOf(issueId)).toHaveLength(0);
    await expect.poll(() => readCheckRoot(current)).toEqual([]);
  } finally {
    await writeFile(checksPath, originalChecks);
    await context.close();
  }
});

test("an inspection-only Runner cannot accept verification or silently downgrade, while explicit inspection works", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const inspectionOnly = await startReviewRunnerFixture(admin, baseUrl, { checks: false });
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    expect(inspectionOnly.verificationSupported).toBe(false);
    const issueId = await createReviewIssue(
      inspectionOnly,
      `Inspection only ${randomUUID().slice(0, 6)}`,
    );
    await signIn(page);
    await previewAndConfirm(page, inspectionOnly, issueId);
    await ensureReviewerSelection(page, inspectionOnly);
    const verifyRadio = page.getByRole("radio", { name: "Verify with tests" });
    await expect(verifyRadio).toBeDisabled();
    await expect(page.locator("[data-review-delegation-verification-unavailable]")).toBeVisible();

    // Direct API verification dispatch is refused, not converted to inspect.
    const stateResponse = await admin.get(`/api/issues/${issueId}/review-preflight`);
    expect(stateResponse.status()).toBe(200);
    const preflights = list(field(await stateResponse.json(), "preflights")).map(
      (entry) => recordOf(entry) ?? {},
    );
    const confirmed = preflights.find(
      (entry) => typeof field(field(entry, "confirmation"), "id") === "string",
    );
    const confirmationId = text(field(field(confirmed, "confirmation"), "id"), "confirmation id");
    const refused = await admin.post(`/api/issues/${issueId}/dispatches`, {
      data: {
        runnerId: inspectionOnly.runnerId,
        purpose: "review",
        reviewConfirmationId: confirmationId,
        harness: inspectionOnly.harnessId,
        model: inspectionOnly.modelId,
        mode: "verify",
        checkIds: ["unit"],
      },
    });
    expect(refused.status()).toBe(409);
    expect(field(await refused.json(), "code")).toBe("review_verification_unsupported");
    expect(await attemptsOf(issueId)).toHaveLength(0);

    // Explicit inspection remains available and reports Tests not run.
    await page.locator("[data-review-delegation-trigger]").click();
    const dialog = page.locator("[data-review-delegation-dialog]");
    await expect(dialog).toContainText("Inspect · Tests not run");
    await page.getByRole("button", { name: "Confirm and delegate review", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator("[data-review-report]")).toHaveCount(1, { timeout: 60_000 });
    const report = page.locator("[data-review-report]").first();
    await expect(report).toHaveAttribute("data-review-report-mode", "inspect");
    await expect(report).toContainText("Tests not run");
    expect((await attemptsOf(issueId))[0]).toMatchObject({
      mode: "inspect",
      checkIds: [],
    });
  } finally {
    await context.close();
    await inspectionOnly.stop();
    await inspectionOnly.cleanup();
  }
});

test("Runner restart reclaims an abandoned verification sandbox before advertising support", async () => {
  test.setTimeout(120_000);
  const restarted = await startReviewRunnerFixture(admin, baseUrl, { staleCheckRun: true });
  try {
    expect(restarted.verificationSupported).toBe(true);
    const entries = await readCheckRoot(restarted);
    expect(entries).not.toContain("stale-abandoned-run");
  } finally {
    await restarted.stop();
    await restarted.cleanup();
  }
});
