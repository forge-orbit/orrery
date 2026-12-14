import { randomUUID } from "node:crypto";
import { expect, request, test, type APIRequestContext } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD, recordSecret } from "./admin.ts";

const baseUrl = process.env.ORRERY_URL;
if (!baseUrl) {
  throw new Error("Set ORRERY_URL to a running Orrery, for example http://localhost:8080");
}

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

function requiredText(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") throw new Error(`missing ${what}`);
  return value;
}

function idOf(value: unknown, what: string): string {
  return requiredText(field(value, "id"), `the ${what} id`);
}

let api: APIRequestContext;

test.beforeAll(async () => {
  api = await request.newContext({ baseURL: baseUrl });
  const login = await api.post("/api/auth/login", {
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(login.status()).toBe(200);
});

test.afterAll(async () => {
  await api?.dispose();
});

test("renames and soft-deletes an agent in the workspace UI with validation, active-session guard, and preserved history", async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const suffix = randomUUID().slice(0, 8);
  const primaryName = `Alpha-${suffix}`;
  const renamedName = `Alpha-Renamed-${suffix}`;
  const otherName = `Beta-${suffix}`;

  const wsRes = await api.post("/api/workspaces", {
    data: { name: `Agent Lifecycle ${suffix}` },
  });
  expect(wsRes.status()).toBe(201);
  const workspaceId = idOf(await wsRes.json(), "workspace");

  const projectRes = await api.post(`/api/workspaces/${workspaceId}/projects`, {
    data: { name: `Lifecycle Project ${suffix}` },
  });
  expect(projectRes.status()).toBe(201);
  const projectId = idOf(await projectRes.json(), "project");

  const issueRes = await api.post(`/api/projects/${projectId}/issues`, {
    data: { title: `Agent lifecycle issue ${suffix}`, status: "todo" },
  });
  expect(issueRes.status()).toBe(201);
  const issueId = idOf(await issueRes.json(), "issue");

  const primaryRes = await api.post("/api/agents", { data: { name: primaryName } });
  expect(primaryRes.status()).toBe(201);
  const primaryId = idOf(await primaryRes.json(), "primary agent");

  const otherRes = await api.post("/api/agents", { data: { name: otherName } });
  expect(otherRes.status()).toBe(201);
  const otherId = idOf(await otherRes.json(), "other agent");

  const keyRes = await api.post("/api/agents/keys", {
    data: {
      agentId: primaryId,
      workspaceId,
      validity: "90",
      projects: [{ projectId, level: "contribute" }],
    },
  });
  expect(keyRes.status()).toBe(201);
  const keyBody: unknown = await keyRes.json();
  const keySecret = requiredText(field(keyBody, "secret"), "agent key secret");
  await recordSecret(keySecret);

  const commentRes = await api.post(`/api/issues/${issueId}/comments`, {
    headers: { Authorization: `Bearer ${keySecret}` },
    data: { body: `Progress note from ${primaryName}` },
  });
  expect(commentRes.status()).toBe(201);

  const runRes = await api.post("/api/runs/hook", {
    headers: { Authorization: `Bearer ${keySecret}` },
    data: {
      schema: "orrery.run.hook.v1",
      event: "run_started",
      runKey: { harness: "claude-code", nativeSessionId: `e2e-290-${suffix}` },
      model: "claude-sonnet-4-6",
    },
  });
  expect(runRes.status()).toBe(200);
  const runId = requiredText(field(await runRes.json(), "runId"), "runId");

  const claimRes = await api.post(`/api/issues/${issueId}/work-sessions`, {
    headers: { Authorization: `Bearer ${keySecret}` },
    data: { runId },
  });
  expect(claimRes.status()).toBe(201);

  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto("/signin");
    await page.getByLabel("Email").fill(ADMIN_EMAIL);
    await page.getByLabel("Password").fill(ADMIN_PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText(`Signed in as ${ADMIN_EMAIL}.`)).toBeVisible();

    await page.goto(`/workspaces/${workspaceId}`);
    await page.getByRole("tab", { name: /Agents/ }).click();

    const row = page.locator(`[data-agent-id="${primaryId}"]`);
    await expect(row).toBeVisible();
    await expect(row.getByRole("button", { name: "Issue key" })).toBeVisible();

    // Keyboard open overflow menu -> Rename
    const menuTrigger = row.locator(`[data-agent-actions-menu="${primaryId}"]`);
    await menuTrigger.focus();
    await page.keyboard.press("Enter");
    const renameItem = page.getByRole("menuitem", { name: "Rename" });
    await expect(renameItem).toBeVisible();
    await renameItem.click();

    const renameDialog = page.getByRole("dialog", { name: `Rename "${primaryName}"` });
    await expect(renameDialog).toBeVisible();
    const renameInput = renameDialog.getByLabel("Agent name");
    await expect(renameInput).toBeFocused();
    await expect(renameInput).toHaveValue(primaryName);

    const saveButton = renameDialog.getByRole("button", { name: "Save" });
    await expect(saveButton).toBeDisabled();

    // Empty validation
    await renameInput.fill("   ");
    await expect(renameDialog.getByText("Agent name is required.").first()).toBeVisible();
    await expect(saveButton).toBeDisabled();

    // Conflict validation
    await renameInput.fill(otherName);
    await expect(
      renameDialog.getByText("You already have an agent with this name.").first(),
    ).toBeVisible();
    await expect(saveButton).toBeDisabled();

    // Valid rename
    await renameInput.fill(renamedName);
    await expect(saveButton).toBeEnabled();
    await saveButton.click();

    await expect(renameDialog).toHaveCount(0);
    await expect(
      page
        .getByRole("region", { name: "Notifications" })
        .getByText(`Renamed agent to "${renamedName}".`),
    ).toBeVisible();
    await expect(row).toContainText(renamedName);
    await expect(row.locator(`[data-agent-actions-menu="${primaryId}"]`)).toBeFocused();

    // Attempt Delete while agent holds an active work session -> blocked with conflict banner
    await row.locator(`[data-agent-actions-menu="${primaryId}"]`).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();

    const deleteDialog = page.getByRole("dialog", { name: `Delete "${renamedName}"?` });
    await expect(deleteDialog).toBeVisible();
    await expect(deleteDialog).toContainText("revokes all of its API keys");

    const confirmInput = deleteDialog.getByLabel("Type the agent name to confirm");
    const deleteButton = deleteDialog.getByRole("button", { name: "Delete agent" });
    await expect(deleteButton).toBeDisabled();

    await confirmInput.fill(`${renamedName} typo`);
    await expect(deleteButton).toBeDisabled();

    await confirmInput.fill(renamedName);
    await expect(deleteButton).toBeEnabled();
    await deleteButton.click();

    await expect(deleteDialog.getByRole("alert")).toContainText("active work session");
    await deleteDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(deleteDialog).toHaveCount(0);
    await expect(row.locator(`[data-agent-actions-menu="${primaryId}"]`)).toBeFocused();

    // Stop the active work session, then confirm delete
    const stopRes = await api.post(`/api/issues/${issueId}/work-sessions/stop`, {
      headers: { Authorization: `Bearer ${keySecret}` },
      data: { outcome: "completed" },
    });
    expect(stopRes.status()).toBe(200);

    await row.locator(`[data-agent-actions-menu="${primaryId}"]`).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByLabel("Type the agent name to confirm").fill(renamedName);
    await deleteDialog.getByRole("button", { name: "Delete agent" }).click();

    await expect(deleteDialog).toHaveCount(0);
    await expect(
      page
        .getByRole("region", { name: "Notifications" })
        .getByText(`Deleted agent "${renamedName}".`),
    ).toBeVisible();
    await expect(page.locator(`[data-agent-id="${primaryId}"]`)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Register agent" })).toBeFocused();

    // Revoked key fails authentication immediately
    const meAfter = await api.get("/api/agents/me", {
      headers: { Authorization: `Bearer ${keySecret}` },
    });
    expect(meAfter.status()).toBe(401);

    // Keys table shows revoked key with deleted indicator under All
    await page.getByRole("radio", { name: "All" }).click();
    const keysSection = page.locator("[data-workspace-keys]");
    await expect(keysSection).toContainText(renamedName);
    await expect(keysSection.locator("[data-agent-deleted]").first()).toBeVisible();

    // Runs tab preserves attribution with deleted indicator
    await page.getByRole("tab", { name: /Runs/ }).click();
    const runRow = page.locator(`[data-run-id="${runId}"]`);
    await expect(runRow).toContainText(renamedName);
    await expect(runRow.locator("[data-agent-deleted]")).toBeVisible();

    // Issue detail preserves comment attribution with deleted indicator
    await page.goto(`/issues/${issueId}`);
    await expect(page.locator('[data-agent-deleted="true"]').first()).toContainText(
      `${renamedName} (deleted)`,
    );
  } finally {
    await context.close();
    await api.delete(`/api/agents/${otherId}`);
  }
});
