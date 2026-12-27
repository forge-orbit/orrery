import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD } from "./admin.ts";

test.describe.configure({ mode: "serial" });

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function requiredText(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`expected string for ${what}`);
  }
  return value;
}

test("V2 flows: Review queue accept/send-back, Cmd+K search, Knowledge FTS/tags, scoped Trash empty, and Account prefs/revoke-others", async ({
  browser,
  page,
}) => {
  await page.goto("/signin");
  await page.getByLabel("Email").fill(ADMIN_EMAIL);
  await page.getByLabel("Password").fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText(`Signed in as ${ADMIN_EMAIL}.`)).toBeVisible();

  const suffix = randomUUID().slice(0, 6);
  const wsRes = await page.request.post("/api/workspaces", {
    data: { name: `V2 E2E ${suffix}` },
  });
  expect(wsRes.status()).toBe(201);
  const workspaceId = requiredText(field(await wsRes.json(), "id"), "workspaceId");

  const projRes = await page.request.post(`/api/workspaces/${workspaceId}/projects`, {
    data: { name: `V2 Project ${suffix}` },
  });
  expect(projRes.status()).toBe(201);
  const projectId = requiredText(field(await projRes.json(), "id"), "projectId");

  // Seed two issues in `review` for Review Queue bulk accept & atomic send-back.
  const issueARes = await page.request.post(`/api/projects/${projectId}/issues`, {
    data: { title: `Accept target ${suffix}`, status: "review" },
  });
  expect(issueARes.status()).toBe(201);
  const issueA: unknown = await issueARes.json();
  const issueAId = requiredText(field(issueA, "id"), "issueA.id");
  const issueAIdent = requiredText(field(issueA, "identifier"), "issueA.identifier");

  const issueBRes = await page.request.post(`/api/projects/${projectId}/issues`, {
    data: { title: `Send-back target ${suffix}`, status: "review" },
  });
  expect(issueBRes.status()).toBe(201);
  const issueBId = requiredText(field(await issueBRes.json(), "id"), "issueB.id");

  // Seed a tagged knowledge doc for FTS + Cmd+K search.
  const knowledgeRes = await page.request.post(`/api/projects/${projectId}/knowledge`, {
    data: {
      title: `Runbook ${suffix}`,
      body: `Unique searchable phrase zephyr-${suffix} for full-text verification.`,
      tags: ["runbook", "v2-check"],
    },
  });
  expect(knowledgeRes.status()).toBe(201);
  const knowledgeId = requiredText(field(await knowledgeRes.json(), "id"), "knowledgeId");

  // 1. Review Queue: select & bulk-accept issue A, then send back issue B with a comment.
  await page.goto(`/workspaces/${workspaceId}/review`);
  await expect(page.getByRole("heading", { level: 1, name: "Review queue" })).toBeVisible();
  const rowA = page.locator(`[data-review-issue-id="${issueAId}"]`);
  const rowB = page.locator(`[data-review-issue-id="${issueBId}"]`);
  await expect(rowA).toBeVisible();
  await expect(rowB).toBeVisible();
  const inspectorA = page.locator(`[data-review-inspector-content="${issueAId}"]`);
  const inspectorB = page.locator(`[data-review-inspector-content="${issueBId}"]`);
  await expect(inspectorA).toContainText("Latest attempt");
  await expect(rowA).toContainText("No review yet");
  await expect(inspectorA).toContainText("No current recommendations");
  await expect(inspectorA.locator("[data-review-delegate-link]")).toHaveAttribute(
    "href",
    `/issues/${issueAId}#delegate-review`,
  );
  await expect(inspectorA.locator("[data-review-history-link]")).toHaveAttribute(
    "href",
    `/issues/${issueAId}#review-history`,
  );
  await page.keyboard.press("j");
  await expect(inspectorB.locator("[data-review-history-link]")).toHaveAttribute(
    "href",
    `/issues/${issueBId}#review-history`,
  );
  await inspectorB.locator("[data-review-history-link]").click();
  await expect(page).toHaveURL(new RegExp(`/issues/${issueBId}#review-history$`));
  await expect(page.locator("#review-history")).toBeInViewport();
  await page.goto(`/workspaces/${workspaceId}/review`);
  await expect(rowA).toBeVisible();
  await expect(rowB).toBeVisible();

  await expect(page.locator(`[data-review-inspector-content="${issueAId}"]`)).toBeVisible();
  await page.keyboard.press("j");
  await expect(page.locator(`[data-review-inspector-content="${issueBId}"]`)).toBeVisible();
  await page.keyboard.press("k");
  await expect(rowA).toHaveAttribute("data-active", "true");
  await rowA.getByRole("checkbox", { name: `Select ${issueAIdent}` }).click();
  await page.getByRole("button", { name: "Accept selected (1)" }).click();
  await expect(rowA).toHaveCount(0);
  expect(field(await (await page.request.get(`/api/issues/${issueAId}`)).json(), "status")).toBe(
    "done",
  );

  await rowB.getByRole("button", { name: "Send back" }).click();
  const sendBackDialog = page.getByRole("dialog");
  await expect(sendBackDialog).toContainText("Todo");
  await sendBackDialog.getByRole("textbox").fill(`Needs unit test ${suffix}`);
  await sendBackDialog.getByRole("button", { name: "Send back" }).click();
  await expect(rowB).toHaveCount(0);
  expect(field(await (await page.request.get(`/api/issues/${issueBId}`)).json(), "status")).toBe(
    "todo",
  );

  // 2. Cmd+K Workspace Search palette finds the issue and knowledge doc.
  await page.locator("[data-sidebar-search]").click();
  const searchInput = page.locator("#command-palette-search");
  await expect(searchInput).toBeVisible();
  await searchInput.fill(`zephyr-${suffix}`);
  await expect(page.locator("[data-search-results]")).toContainText(`Runbook ${suffix}`);
  await page.keyboard.press("Escape");

  await page.goto(`/issues/${issueBId}`);
  await page.locator("[data-sidebar-search]").click();
  await page.locator(`[data-search-result-id="ctx-issue-priority-${issueBId}"]`).click();
  await page.locator('[data-search-result-id="sub-priority-high"]').click();
  await expect(searchInput).toBeHidden();
  expect(field(await (await page.request.get(`/api/issues/${issueBId}`)).json(), "priority")).toBe(
    "high",
  );
  await page.keyboard.press("c");
  await expect(page).toHaveURL(`/projects/${projectId}/issues/new`);
  await expect(page.getByLabel("Issue title")).toBeFocused();

  // 3. Project Knowledge tab FTS + tag filtering.
  await page.goto(`/projects/${projectId}?tab=knowledge`);
  await expect(page.locator(`[data-knowledge-id="${knowledgeId}"]`)).toBeVisible();
  await page.locator('[data-knowledge-filter-tag="v2-check"]').click();
  await expect(page.locator(`[data-knowledge-id="${knowledgeId}"]`)).toBeVisible();
  await page.locator("#knowledge-search").fill(`zephyr-${suffix}`);
  await expect(page.locator(`[data-knowledge-id="${knowledgeId}"]`)).toBeVisible();

  // 4. Scoped Project Trash empty: trash both an issue and a knowledge entry, empty only issues.
  expect((await page.request.delete(`/api/issues/${issueBId}`)).status()).toBe(204);
  expect((await page.request.delete(`/api/knowledge/${knowledgeId}`)).status()).toBe(204);

  await page.goto(`/trash/${projectId}`);
  await expect(page.locator(`[data-trashed-issue-id="${issueBId}"]`)).toBeVisible();
  await expect(page.locator(`[data-trashed-knowledge-id="${knowledgeId}"]`)).toBeVisible();

  await page.getByRole("button", { name: /^Issues \(1\)$/ }).click();
  await page.getByRole("button", { name: "Empty trashed issues" }).click();
  const emptyDialog = page.getByRole("dialog");
  await emptyDialog.getByRole("button", { name: "Empty trashed issues" }).click();
  await expect(page.locator(`[data-trashed-issue-id="${issueBId}"]`)).toHaveCount(0);
  // Knowledge entry must still be intact in Trash!
  await page.getByRole("button", { name: /^All \(1\)$/ }).click();
  await expect(page.locator(`[data-trashed-knowledge-id="${knowledgeId}"]`)).toBeVisible();

  // 5. Account notification preferences persistence + sign out other sessions.
  const otherContext = await browser.newContext();
  const otherPage = await otherContext.newPage();
  try {
    await otherPage.goto("/signin");
    await otherPage.getByLabel("Email").fill(ADMIN_EMAIL);
    await otherPage.getByLabel("Password").fill(ADMIN_PASSWORD);
    await otherPage.getByRole("button", { name: "Sign in" }).click();
    await expect(otherPage.locator("[data-app-sidebar]")).toBeVisible();

    await page.goto("/account");
    const digestSwitch = page.getByRole("switch", { name: "Send a daily summary" });
    const initialChecked = await digestSwitch.isChecked();
    await digestSwitch.click();
    await expect(digestSwitch).toBeChecked({ checked: !initialChecked });
    await page.reload();
    await expect(page.getByRole("switch", { name: "Send a daily summary" })).toBeChecked({
      checked: !initialChecked,
    });
    // Restore original toggle state so subsequent tests see clean defaults.
    await page.getByRole("switch", { name: "Send a daily summary" }).click();
    await expect(page.getByRole("switch", { name: "Send a daily summary" })).toBeChecked({
      checked: initialChecked,
    });

    await page.locator("[data-revoke-other-sessions]").click();
    await page.getByRole("dialog").getByRole("button", { name: "Sign out other sessions" }).click();
    await expect(
      page.getByRole("region", { name: "Notifications" }).getByText(/Signed out \d+ other/),
    ).toBeVisible();

    // Current session stays signed in; other session is revoked.
    expect((await page.request.get("/api/auth/session")).status()).toBe(200);
    expect((await otherPage.request.get("/api/auth/session")).status()).toBe(401);
  } finally {
    await otherContext.close();
  }
});
