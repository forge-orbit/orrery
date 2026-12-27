// Requires ORRERY_REVIEW_INSPECTION=true on the running stack (the CI e2e job sets it).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, request, test, type APIRequestContext, type Page } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD, recordSecret } from "./admin.ts";

const configuredUrl = process.env.ORRERY_URL;
if (!configuredUrl) throw new Error("Set ORRERY_URL to a running Orrery");
const baseUrl: string = configuredUrl;

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
const text = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value === "") throw new Error(`missing ${what}`);
  return value;
};
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const HARNESS_ID = "ui-review-harness";
const HARNESS_NAME = "UI Review Harness";
const MODEL_ID = "ui-model-a";
const MODEL_NAME = "UI Model A";

let admin: APIRequestContext;

test.beforeAll(async () => {
  admin = await request.newContext({ baseURL: baseUrl });
  const login = await admin.post("/api/auth/login", {
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(login.status()).toBe(200);
});

test.afterAll(async () => {
  await admin?.dispose();
});

async function signIn(page: Page) {
  await page.goto("/signin");
  await page.getByLabel("Email").fill(ADMIN_EMAIL);
  await page.getByLabel("Password").fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText(`Signed in as ${ADMIN_EMAIL}.`)).toBeVisible();
  for (const cookie of await page.context().cookies()) await recordSecret(cookie.value);
}

function reviewCatalog(probedAt: string) {
  return {
    probedAt,
    reviewSupport: {
      version: 1,
      targetResolution: { version: 1, supported: true },
    },
    harnesses: [
      {
        id: HARNESS_ID,
        displayName: HARNESS_NAME,
        defaultModel: MODEL_ID,
        models: [
          {
            id: MODEL_ID,
            label: MODEL_NAME,
            reasoningDiscovery: "known",
            supportedEfforts: ["low", "high"],
          },
        ],
        probedAt,
        reviewSupport: {
          version: 1,
          inspection: {
            version: 1,
            supported: true,
            mode: "tool_only",
            backend: "bubblewrap",
            network: "isolated",
            denialVerified: true,
          },
        },
      },
    ],
  };
}

interface ReviewFixture {
  workspaceId: string;
  projectId: string;
  issueId: string;
  title: string;
  runnerId: string;
  agentName: string;
  runnerDisplayName: string;
  hostApi: APIRequestContext;
}

async function seedReviewFixture(): Promise<ReviewFixture> {
  const workspace = await admin.post("/api/workspaces", {
    data: { name: `Review ui ${randomUUID().slice(0, 6)}` },
  });
  expect(workspace.status()).toBe(201);
  const workspaceId = text(field(await workspace.json(), "id"), "workspace id");
  const project = await admin.post(`/api/workspaces/${workspaceId}/projects`, {
    data: { name: "Review repo" },
  });
  expect(project.status()).toBe(201);
  const projectId = text(field(await project.json(), "id"), "project id");
  const title = `Review this change ${randomUUID().slice(0, 6)}`;
  const issue = await admin.post(`/api/projects/${projectId}/issues`, {
    data: { title, body: "Check the pinned change." },
  });
  expect(issue.status()).toBe(201);
  const issueId = text(field(await issue.json(), "id"), "issue id");
  const inReview = await admin.patch(`/api/issues/${issueId}`, { data: { status: "review" } });
  expect(inReview.status()).toBe(200);
  const agentName = `ui-reviewer-${randomUUID().slice(0, 6)}`;
  const agent = await admin.post("/api/agents", { data: { name: agentName } });
  expect(agent.status()).toBe(201);
  const agentId = text(field(await agent.json(), "id"), "agent id");

  const verifier = randomBytes(32).toString("hex");
  const device = await admin.post("/api/runners/device-codes", {
    data: {
      hostDisplayName: `review-ui-host-${randomUUID().slice(0, 6)}`,
      platform: "linux-x64",
      verifierHash: sha256(verifier),
    },
  });
  expect(device.status()).toBe(201);
  const deviceBody = await device.json();
  const approved = await admin.post(
    `/api/runners/device-codes/${text(field(deviceBody, "userCode"), "user code")}/approve`,
    { data: {} },
  );
  expect(approved.status()).toBe(200);
  const exchanged = await admin.post("/api/runners/device-codes/token", {
    data: { deviceCode: text(field(deviceBody, "deviceCode"), "device code"), verifier },
  });
  expect(exchanged.status()).toBe(200);
  const exchangeBody = await exchanged.json();
  const credential = text(field(exchangeBody, "credential"), "host credential");
  await recordSecret(credential);
  const hostApi = await request.newContext({
    baseURL: baseUrl,
    extraHTTPHeaders: { authorization: `Bearer ${credential}` },
  });
  const runnerDisplayName = `ui-review-runner-${randomUUID().slice(0, 6)}`;
  const registered = await hostApi.post("/api/runners/register", {
    data: {
      workspaceId,
      projectId,
      agentId,
      displayName: runnerDisplayName,
      repoFingerprint: randomBytes(32).toString("hex"),
      capabilities: [],
      harnessCatalog: reviewCatalog(new Date().toISOString()),
    },
  });
  expect(registered.status()).toBe(201);
  const runnerId = text(field(await registered.json(), "id"), "runner id");
  const beat = await hostApi.post(`/api/runners/${runnerId}/heartbeat`, {
    data: { activeSlotCount: 0 },
  });
  expect(beat.status()).toBe(200);
  return {
    workspaceId,
    projectId,
    issueId,
    title,
    runnerId,
    agentName,
    runnerDisplayName,
    hostApi,
  };
}

/**
 * A real HTTP Runner stand-in for the browser journey: it polls the durable
 * outbox with the host credential, resolves the preview, accepts the review
 * dispatch, records progress and publishes a report with the reviewer token.
 */
function startRunnerLoop(
  fixture: ReviewFixture,
  title: string,
): { stop: () => void; done: Promise<void> } {
  let stopped = false;
  const done = (async () => {
    let afterSeq = 0;
    let handledDispatch = false;
    for (;;) {
      if (stopped || handledDispatch) break;
      const polled = await fixture.hostApi.get(
        `/api/runners/${fixture.runnerId}/commands?afterSeq=${afterSeq}&waitMs=250`,
      );
      if (polled.status() !== 200) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      const body: unknown = await polled.json();
      const commands = field(body, "commands");
      if (!Array.isArray(commands) || commands.length === 0) continue;
      for (const raw of commands) {
        if (typeof raw !== "object" || raw === null) continue;
        const command = Object.fromEntries(Object.entries(raw));
        const seq = field(command, "seq");
        if (typeof seq === "number") afterSeq = Math.max(afterSeq, seq);
        const kind = field(command, "kind");
        const payload = field(command, "payload");
        if (kind === "resolve_review_target") {
          const preflightId = text(field(payload, "preflightId"), "preflight id");
          const result = await fixture.hostApi.post(
            `/api/runners/${fixture.runnerId}/review-preflights/${preflightId}/result`,
            {
              data: {
                state: "resolved",
                baseCommit: BASE,
                headCommit: HEAD,
                fileCount: 1,
                additions: 1,
                deletions: 0,
                files: [
                  {
                    path: "feature.txt",
                    status: "modified",
                    additions: 1,
                    deletions: 0,
                    binary: false,
                  },
                ],
              },
            },
          );
          expect(result.status()).toBe(200);
        }
        if (kind === "dispatch") {
          const dispatchId = text(field(payload, "dispatchId"), "dispatch id");
          const accepted = await fixture.hostApi.post(
            `/api/runners/${fixture.runnerId}/dispatches/${dispatchId}/accept`,
          );
          expect(accepted.status()).toBe(200);
          const acceptance: unknown = await accepted.json();
          const session = field(acceptance, "session");
          const review = field(acceptance, "review");
          const sessionId = text(field(session, "id"), "session id");
          const reviewerToken = text(field(review, "reviewerToken"), "reviewer token");
          await recordSecret(reviewerToken);
          const reviewerApi = await request.newContext({
            baseURL: baseUrl,
            extraHTTPHeaders: { authorization: `Bearer ${reviewerToken}` },
          });
          try {
            const progress = await reviewerApi.post(
              `/api/issues/${fixture.issueId}/work-sessions/progress`,
              {
                data: { sessionId, summary: "Browser fixture is reviewing the pinned comparison." },
              },
            );
            expect(progress.status()).toBe(200);
            const report = await reviewerApi.post(
              `/api/issues/${fixture.issueId}/work-sessions/report`,
              {
                data: {
                  sessionId,
                  recommendation: "request_changes",
                  summary: `Browser review of ${title}`,
                  limitations: ["Tests not run: inspection mode does not execute repository code."],
                  findings: [
                    {
                      id: "browser-finding",
                      severity: "major",
                      evidence: "The pinned change needs an explicit guard.",
                      suggestedAction: "Add the guard before sending back.",
                      path: "feature.txt",
                      line: 1,
                    },
                  ],
                },
              },
            );
            expect(report.status()).toBe(201);
          } finally {
            await reviewerApi.dispose();
          }
          handledDispatch = true;
        }
      }
      if (afterSeq > 0) {
        await fixture.hostApi.post(`/api/runners/${fixture.runnerId}/commands/ack`, {
          data: { upToSeq: afterSeq },
        });
      }
    }
  })();
  return {
    stop: () => {
      stopped = true;
    },
    done,
  };
}

test("a human previews, confirms, delegates a model-explicit review and reads the report", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const fixture = await seedReviewFixture();
  const loop = startRunnerLoop(fixture, fixture.title);
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await signIn(page);
    await page.goto(`/issues/${fixture.issueId}`);
    await expect(page.locator('[data-review-preflight="eligible"]')).toBeVisible();
    await page.getByLabel("Base revision").fill(BASE);
    await page.getByLabel("Head revision").fill(HEAD);
    await page.locator("[data-review-preflight-preview]").click();
    const confirm = page.locator("[data-review-preflight-confirm]");
    await expect(confirm).toBeVisible({ timeout: 15_000 });
    await confirm.click();
    await expect(page.locator("[data-review-delegation-confirmation]")).toBeVisible({
      timeout: 10_000,
    });

    const harness = page.getByRole("combobox", { name: "Reviewer Harness" });
    await harness.click();
    await page.getByRole("option", { name: HARNESS_NAME }).click();
    await expect(page.getByRole("combobox", { name: "Reviewer model" })).toContainText(MODEL_NAME);
    await expect(page.locator('[data-review-delegation="ready"]')).toBeVisible();
    await page.locator("[data-review-delegation-trigger]").click();
    const dialog = page.locator("[data-review-delegation-dialog]");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(HARNESS_NAME);
    await expect(dialog).toContainText(MODEL_NAME);
    await expect(dialog).toContainText("Tests not run");
    const dispatchResponse = page.waitForResponse(
      (response) =>
        response.url().includes(`/api/issues/${fixture.issueId}/dispatches`) &&
        response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Confirm and delegate review" }).click();
    expect((await dispatchResponse).status()).toBe(201);
    await expect(dialog).toBeHidden();

    const report = page.locator("[data-review-report]");
    await expect(report).toBeVisible({ timeout: 20_000 });
    await expect(report).toHaveAttribute("data-review-report-mode", "inspect");
    await expect(report).toHaveAttribute("data-review-report-recommendation", "request_changes");
    await expect(report).toContainText("Tests not run");
    await expect(report).toContainText("browser-finding");
    await expect(report).toContainText(`Browser review of ${fixture.title}`);
    await expect(page.locator("[data-issue-status]")).toHaveAttribute(
      "data-issue-status",
      "review",
    );
    await loop.done;

    // The published report remains readable after the issue leaves Review.
    const accepted = await admin.patch(`/api/issues/${fixture.issueId}`, {
      data: { status: "todo" },
    });
    expect(accepted.status()).toBe(200);
    await page.reload();
    await expect(page.locator("[data-issue-status]")).toHaveAttribute("data-issue-status", "todo");
    await expect(page.locator("[data-review-report]")).toContainText("browser-finding");
  } finally {
    loop.stop();
    await context.close();
    await fixture.hostApi.dispose();
  }
});

test("Review offers Delegate review while Todo keeps the ordinary Delegate to Runner action", async ({
  browser,
}) => {
  const fixture = await seedReviewFixture();
  const context = await browser.newContext({ baseURL: baseUrl });
  const page = await context.newPage();
  try {
    await signIn(page);
    await page.goto(`/issues/${fixture.issueId}`);
    await expect(page.locator("[data-review-delegation]")).toBeVisible();
    await expect(page.locator("[data-review-delegation]")).toHaveAttribute(
      "data-review-delegation",
      "unavailable",
    );
    await expect(page.locator("[data-review-delegation-next-step]")).toContainText(
      "Preview and confirm a comparison",
    );
    await expect(page.locator("[data-review-delegation-trigger]")).toBeDisabled();
    await expect(page.locator("[data-delegate-trigger]")).toHaveCount(0);

    const todo = await admin.post(`/api/projects/${fixture.projectId}/issues`, {
      data: { title: `Todo delegate ${randomUUID().slice(0, 6)}` },
    });
    expect(todo.status()).toBe(201);
    const todoId = text(field(await todo.json(), "id"), "todo issue id");
    await page.goto(`/issues/${todoId}`);
    await expect(page.locator("[data-delegate-trigger]")).toBeVisible();
    await expect(page.locator("[data-review-delegation]")).toHaveCount(0);

    // #414 deep link: the fragment target mounts after async data loading and
    // scrolls itself into view.
    await page.setViewportSize({ width: 1000, height: 420 });
    await page.goto(`/issues/${fixture.issueId}#delegate-review`);
    const delegateAnchor = page.locator("#delegate-review");
    await expect(delegateAnchor).toBeVisible();
    await expect(delegateAnchor).toBeInViewport();
  } finally {
    await context.close();
    await fixture.hostApi.dispose();
  }
});
