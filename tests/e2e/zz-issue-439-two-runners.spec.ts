// #439: browser baseline proving two enrolled production CLI runners can work
// on one project with independent temporary Git checkouts, different local
// commits, paused pickup, an eligible auto-claim competitor on separate work,
// an execution hold gate, and restart on the same enrollment. Uses the real
// login, device authorization, server and Postgres with no HTTP interception
// and no skipped prerequisites.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, request, test, type APIRequestContext, type Page } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD, recordSecret } from "./admin.ts";
import {
  startTwoRunnerReviewFixture,
  type ImplRecordEvent,
  type ManagedRunnerHandle,
  type TwoRunnerReviewFixture,
} from "./review-runner.ts";

const configuredUrl = process.env.ORRERY_URL;
if (!configuredUrl) throw new Error("Set ORRERY_URL to a running Orrery");
const baseUrl: string = configuredUrl;

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
const text = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value === "") throw new Error(`missing ${what}`);
  return value;
};
const arrayOf = (value: unknown, what: string): unknown[] => {
  if (!Array.isArray(value)) throw new Error(`expected array for ${what}`);
  return value;
};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : undefined;

let admin: APIRequestContext;
let fixture: TwoRunnerReviewFixture | undefined;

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
  try {
    if (fixture !== undefined) {
      await fixture.cleanup();
    }
  } finally {
    await admin?.dispose();
  }
});

async function ensureFixture(): Promise<TwoRunnerReviewFixture> {
  if (fixture === undefined) {
    fixture = await startTwoRunnerReviewFixture(admin, baseUrl, {
      peer: {
        autoClaim: {
          filter: "unassigned",
          labels: ["ready-for-agent"],
          pollMs: 150,
        },
      },
    });
  }
  return fixture;
}

async function signIn(page: Page): Promise<void> {
  await recordSecret(ADMIN_PASSWORD);
  await page.goto("/signin");
  await page.getByLabel("Email").fill(ADMIN_EMAIL);
  await page.getByLabel("Password").fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText(`Signed in as ${ADMIN_EMAIL}.`)).toBeVisible();
  for (const cookie of await page.context().cookies()) await recordSecret(cookie.value);
}

async function createIssue(
  projectId: string,
  title: string,
  options?: { body?: string; labelIds?: string[] },
): Promise<string> {
  const created = await admin.post(`/api/projects/${projectId}/issues`, {
    data: {
      title,
      ...(options?.body === undefined ? {} : { body: options.body }),
      ...(options?.labelIds === undefined ? {} : { labelIds: options.labelIds }),
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  return text(field(await created.json(), "id"), "issue id");
}

async function createLabel(projectId: string, name: string): Promise<string> {
  const created = await admin.post(`/api/projects/${projectId}/labels`, {
    data: { name, color: "#2d6a4f" },
  });
  expect(created.status(), await created.text()).toBe(201);
  return text(field(await created.json(), "id"), "label id");
}

async function issueStatus(issueId: string): Promise<string> {
  const response = await admin.get(`/api/issues/${issueId}`);
  expect(response.status(), await response.text()).toBe(200);
  return text(field(await response.json(), "status"), "issue status");
}

async function dispatchesOf(issueId: string): Promise<Array<Record<string, unknown>>> {
  const response = await admin.get(`/api/issues/${issueId}/dispatches`);
  expect(response.status(), await response.text()).toBe(200);
  return arrayOf(field(await response.json(), "dispatches"), "dispatches").map(
    (item) => recordOf(item) ?? {},
  );
}

async function sessionsOf(issueId: string): Promise<Array<Record<string, unknown>>> {
  const response = await admin.get(`/api/issues/${issueId}/work-sessions/all`);
  expect(response.status(), await response.text()).toBe(200);
  return arrayOf(await response.json(), "work sessions").map((item) => recordOf(item) ?? {});
}

async function fleetHosts(workspaceId: string): Promise<Array<Record<string, unknown>>> {
  const response = await admin.get(`/api/workspaces/${workspaceId}/runners`);
  expect(response.status(), await response.text()).toBe(200);
  return arrayOf(field(await response.json(), "hosts"), "fleet hosts").map(
    (item) => recordOf(item) ?? {},
  );
}

async function waitForCompleted(
  issueId: string,
  timeout = 60_000,
): Promise<{ dispatch: Record<string, unknown>; session: Record<string, unknown> }> {
  await expect
    .poll(
      async () => {
        const sessions = await sessionsOf(issueId);
        return sessions[0]?.status;
      },
      { timeout },
    )
    .toBe("completed");
  await expect
    .poll(
      async () => {
        const dispatches = await dispatchesOf(issueId);
        return dispatches[0]?.state;
      },
      { timeout },
    )
    .toBe("ended");
  await expect.poll(() => issueStatus(issueId), { timeout }).toBe("review");
  const [dispatch] = await dispatchesOf(issueId);
  const [session] = await sessionsOf(issueId);
  return { dispatch: dispatch ?? {}, session: session ?? {} };
}

async function findRecord(
  runner: ManagedRunnerHandle,
  event: string,
  issueId: string,
  timeout = 30_000,
): Promise<ImplRecordEvent> {
  let matched: ImplRecordEvent | undefined;
  await expect
    .poll(
      async () => {
        const records = await runner.records();
        matched = records.find((item) => item.event === event && item.issueId === issueId);
        return matched !== undefined;
      },
      { timeout },
    )
    .toBe(true);
  if (matched === undefined) throw new Error(`missing ${event} record for ${issueId}`);
  return matched;
}

test("proves two live runners share one project with distinct local commits and confined review intact", async () => {
  test.setTimeout(240_000);
  const current = await ensureFixture();
  const hosts = await fleetHosts(current.workspaceId);
  const runners = hosts.flatMap((host) =>
    list(field(host, "runners")).map((entry) => recordOf(entry) ?? {}),
  );

  const primaryRunner = runners.find((entry) => entry.id === current.primary.runnerId);
  const peerRunner = runners.find((entry) => entry.id === current.peer.runnerId);
  expect(primaryRunner).toBeDefined();
  expect(peerRunner).toBeDefined();
  expect(current.primary.runnerId).not.toBe(current.peer.runnerId);
  expect(current.primary.hostId).not.toBe(current.peer.hostId);
  expect(primaryRunner?.presence).toBe("online");
  expect(peerRunner?.presence).toBe("online");
  expect(primaryRunner?.projectId).toBe(current.projectId);
  expect(peerRunner?.projectId).toBe(current.projectId);
  expect(primaryRunner?.repoFingerprint).not.toBe(peerRunner?.repoFingerprint);

  // Both runners keep confined review inspection intact on review-e2e while
  // advertising impl-e2e without review inspection eligibility.
  for (const runner of [primaryRunner, peerRunner]) {
    const catalog = recordOf(runner?.harnessCatalog);
    const harnesses = list(field(catalog, "harnesses")).map((entry) => recordOf(entry) ?? {});
    const reviewHarness = harnesses.find((entry) => entry.id === current.primary.harnessId);
    const implHarness = harnesses.find((entry) => entry.id === current.primary.implHarnessId);
    expect(field(recordOf(field(reviewHarness?.reviewSupport, "inspection")), "supported")).toBe(
      true,
    );
    expect(
      field(recordOf(field(reviewHarness?.reviewSupport, "inspection")), "denialVerified"),
    ).toBe(true);
    expect(implHarness).toBeDefined();
    expect(field(recordOf(field(implHarness?.reviewSupport, "inspection")), "supported")).not.toBe(
      true,
    );
  }

  // Primary holds an unpushed feature commit on a separate branch distinct from
  // its current HEAD; peer has no remote and lacks that commit completely.
  expect(current.primary.currentBranch()).toBe(current.primaryCurrentBranch);
  expect(current.primary.currentBranch()).not.toBe(current.featureBranch);
  expect(current.primary.headCommit()).toBe(current.primaryHead);
  expect(current.primaryHead).not.toBe(current.featureCommit);
  expect(current.primary.hasCommit(current.featureCommit)).toBe(true);
  expect(current.peer.hasCommit(current.featureCommit)).toBe(false);
  expect(current.peer.hasCommit(current.baseCommit)).toBe(true);
  expect(current.peer.git(["remote"])).toBe("");
});

test("pauses pickup during browser Todo delegation, competes with auto-claim on separate work, and verifies start commit, feedback and follow-up Git contents", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const current = await ensureFixture();
  const readyLabelId = await createLabel(current.projectId, "ready-for-agent");
  const feedbackMarker = `FEEDBACK_MARKER_${randomUUID().slice(0, 8)}`;
  const delegatedIssue = await createIssue(current.projectId, "Delegated ordinary Todo fix", {
    body: "Verify the implementation agent sees the exact start commit and feedback.",
  });

  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    // Pause primary pickup while it stays inside the server's online window.
    await current.primary.pausePickup();
    const pausedRunners = (await fleetHosts(current.workspaceId)).flatMap((host) =>
      arrayOf(field(host, "runners"), "host runners").map((entry) => recordOf(entry) ?? {}),
    );
    expect(pausedRunners.find((entry) => entry.id === current.primary.runnerId)?.presence).toBe(
      "online",
    );

    await signIn(page);
    await page.goto(`/issues/${delegatedIssue}`);
    await expect(page.locator("[data-delegate-trigger]")).toBeEnabled();
    await page.locator("[data-delegate-trigger]").click();
    const dialog = page.getByRole("dialog", { name: "Delegate to Runner" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("combobox", { name: "Runner" }).click();
    await dialog.getByRole("option", { name: new RegExp(current.primary.runnerName) }).click();
    await dialog.getByRole("combobox", { name: /^Agent/ }).click();
    await dialog.getByRole("option", { name: new RegExp(current.primary.agentName) }).click();
    await dialog.getByRole("combobox", { name: "Harness" }).click();
    await dialog
      .getByRole("option", { name: current.primary.implHarnessDisplayName, exact: true })
      .click();
    await dialog.getByRole("textbox", { name: /Prompt/ }).fill(feedbackMarker);
    await dialog.locator("[data-delegate-dispatch]").click();
    await expect(page.getByText("Waiting for the Runner")).toBeVisible();

    const pausedDispatches = await dispatchesOf(delegatedIssue);
    expect(pausedDispatches).toHaveLength(1);
    expect(pausedDispatches[0]?.state).toBe("pending");
    expect(pausedDispatches[0]?.runnerId).toBe(current.primary.runnerId);
    expect(await sessionsOf(delegatedIssue)).toHaveLength(0);

    // An eligible auto-claim competitor runs separate work on peer while
    // primary's delegated issue remains queued and untouched.
    const autoClaimIssue = await createIssue(current.projectId, "Auto-claim competitor work", {
      labelIds: [readyLabelId],
    });
    const peerResult = await waitForCompleted(autoClaimIssue);
    expect(peerResult.dispatch.runnerId).toBe(current.peer.runnerId);
    expect(peerResult.dispatch.state).toBe("ended");
    expect(peerResult.session.status).toBe("completed");

    const peerPrompt = await findRecord(current.peer, "prompt", autoClaimIssue);
    const peerCommitted = await findRecord(current.peer, "committed", autoClaimIssue);
    expect(peerPrompt.startCommit).toBe(current.peerHead);
    expect(peerPrompt.text).toContain(autoClaimIssue);
    const peerCommitSha = text(peerCommitted.commitSha, "peer follow-up commit");
    const peerCommitFile = text(peerCommitted.file, "peer follow-up file");
    expect(peerCommitSha).not.toBe(current.peerHead);
    const peerFileContents = current.peer.git(["show", `${peerCommitSha}:${peerCommitFile}`]);
    expect(peerFileContents).toContain(`issueId: ${autoClaimIssue}`);
    expect(peerFileContents).toContain(`startCommit: ${current.peerHead}`);
    expect(current.primary.hasCommit(peerCommitSha)).toBe(false);

    // Primary's delegated issue is still pending until pickup resumes.
    expect((await dispatchesOf(delegatedIssue))[0]?.state).toBe("pending");
    expect(await sessionsOf(delegatedIssue)).toHaveLength(0);

    // Resume primary on the exact same enrollment and confirm it completes the
    // queued Todo dispatch with the expected start commit, feedback and commit.
    await current.primary.resumePickup();
    const primaryResult = await waitForCompleted(delegatedIssue);
    expect(primaryResult.dispatch.runnerId).toBe(current.primary.runnerId);
    expect(primaryResult.dispatch.state).toBe("ended");
    expect(primaryResult.session.status).toBe("completed");

    const primaryPrompt = await findRecord(current.primary, "prompt", delegatedIssue);
    const primaryCommitted = await findRecord(current.primary, "committed", delegatedIssue);
    expect(primaryPrompt.startCommit).toBe(current.primaryHead);
    expect(primaryPrompt.text).toContain(delegatedIssue);
    expect(primaryPrompt.text).toContain(feedbackMarker);
    expect(primaryPrompt.feedback).toBe(feedbackMarker);
    const primaryCommitSha = text(primaryCommitted.commitSha, "primary follow-up commit");
    const primaryCommitFile = text(primaryCommitted.file, "primary follow-up file");
    expect(primaryCommitSha).not.toBe(current.primaryHead);
    const primaryFileContents = current.primary.git([
      "show",
      `${primaryCommitSha}:${primaryCommitFile}`,
    ]);
    expect(primaryFileContents).toContain(`issueId: ${delegatedIssue}`);
    expect(primaryFileContents).toContain(`startCommit: ${current.primaryHead}`);
    expect(primaryFileContents).toContain(feedbackMarker);
    expect(current.peer.hasCommit(primaryCommitSha)).toBe(false);
    expect(current.peer.hasCommit(current.featureCommit)).toBe(false);
  } finally {
    await context.close();
  }
});

test("holds execution with the gate file until released and restarts a runner on the same enrollment", async () => {
  test.setTimeout(240_000);
  const current = await ensureFixture();

  // Prove the execution hold gate pauses inside session/prompt until released.
  await current.primary.holdExecution();
  try {
    const heldIssue = await createIssue(current.projectId, "Held implementation turn");
    const dispatched = await admin.post(`/api/issues/${heldIssue}/dispatches`, {
      data: {
        runnerId: current.primary.runnerId,
        agentId: current.primary.agentId,
        harness: current.primary.implHarnessId,
      },
    });
    expect(dispatched.status(), await dispatched.text()).toBe(201);

    const held = await findRecord(current.primary, "held", heldIssue);
    expect(held.startCommit).toBe(current.primaryHead);
    expect(await issueStatus(heldIssue)).toBe("in_progress");
    expect((await sessionsOf(heldIssue))[0]?.status).toBe("active");
    expect(
      (await current.primary.records()).some(
        (item) => item.event === "committed" && item.issueId === heldIssue,
      ),
    ).toBe(false);

    await current.primary.releaseExecution();
    const completed = await waitForCompleted(heldIssue);
    expect(completed.dispatch.state).toBe("ended");
    expect(completed.session.status).toBe("completed");
    const committed = await findRecord(current.primary, "committed", heldIssue);
    const heldCommitSha = text(committed.commitSha, "held follow-up commit");
    expect(heldCommitSha).not.toBe(current.primaryHead);
    expect(current.primary.hasCommit(heldCommitSha)).toBe(true);
    expect(current.peer.hasCommit(heldCommitSha)).toBe(false);
  } finally {
    await current.primary.releaseExecution();
  }

  // Prove runner restart keeps the exact same enrollment, host and runner id.
  const peerRunnerId = current.peer.runnerId;
  const peerHostId = current.peer.hostId;
  const credentialBefore = await readFile(current.peer.credentialPath, "utf8");

  await current.peer.restart();
  expect(current.peer.runnerId).toBe(peerRunnerId);
  expect(await readFile(current.peer.credentialPath, "utf8")).toBe(credentialBefore);

  const hosts = await fleetHosts(current.workspaceId);
  const matchingHosts = hosts.filter((host) => field(field(host, "host"), "id") === peerHostId);
  expect(matchingHosts).toHaveLength(1);
  const matchingRunners = list(field(matchingHosts[0], "runners")).filter(
    (entry) => field(entry, "id") === peerRunnerId,
  );
  expect(matchingRunners).toHaveLength(1);
  expect(field(matchingRunners[0], "presence")).toBe("online");

  const afterRestartIssue = await createIssue(current.projectId, "Todo work after peer restart");
  const afterRestartDispatch = await admin.post(`/api/issues/${afterRestartIssue}/dispatches`, {
    data: {
      runnerId: peerRunnerId,
      agentId: current.peer.agentId,
      harness: current.peer.implHarnessId,
    },
  });
  expect(afterRestartDispatch.status(), await afterRestartDispatch.text()).toBe(201);
  const afterResult = await waitForCompleted(afterRestartIssue);
  expect(afterResult.dispatch.runnerId).toBe(peerRunnerId);
  expect(afterResult.session.status).toBe("completed");
  const afterCommitted = await findRecord(current.peer, "committed", afterRestartIssue);
  const afterCommitSha = text(afterCommitted.commitSha, "after-restart commit");
  expect(afterCommitSha).not.toBe(current.peerHead);
  expect(current.peer.hasCommit(afterCommitSha)).toBe(true);
  expect(current.primary.hasCommit(afterCommitSha)).toBe(false);
  expect(current.peer.hasCommit(current.featureCommit)).toBe(false);
});
