import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD, recordSecret } from "./admin.ts";

test.describe.configure({ mode: "serial" });

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

function requiredText(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") throw new Error(`missing ${what}`);
  return value;
}

interface WorkspaceSummary {
  id: string;
  kind: string;
  name: string;
}

function parseWorkspaces(value: unknown): WorkspaceSummary[] {
  if (!Array.isArray(value)) throw new Error("expected workspaces array");
  return value.map((item) => ({
    id: requiredText(field(item, "id"), "workspace id"),
    kind: requiredText(field(item, "kind"), "workspace kind"),
    name: requiredText(field(item, "name"), "workspace name"),
  }));
}

test("shared workspace owner deletes a workspace from Settings Danger Zone with active-work guard and personal-workspace redirect (#187)", async ({
  page,
  request,
}) => {
  await page.goto("/signin");
  await page.getByLabel("Email").fill(ADMIN_EMAIL);
  await page.getByLabel("Password").fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("[data-app-sidebar]")).toBeVisible();

  // Personal workspace hides Settings and rejects direct DELETE with 404.
  const listRes = await page.request.get("/api/workspaces");
  expect(listRes.status()).toBe(200);
  const workspaces = parseWorkspaces(await listRes.json());
  const personal = workspaces.find((ws) => ws.kind === "personal");
  expect(personal).toBeDefined();

  const personalDelete = await page.request.delete(`/api/workspaces/${personal!.id}`);
  expect(personalDelete.status()).toBe(404);
  expect(field(await personalDelete.json(), "code")).toBe("workspace_not_found");

  // Create a shared workspace with a project, issue, agent, and active work session.
  const workspaceName = `Delete WS E2E ${Date.now()}`;
  const createWsRes = await page.request.post("/api/workspaces", {
    data: { name: workspaceName },
  });
  expect(createWsRes.status()).toBe(201);
  const sharedId = requiredText(field(await createWsRes.json(), "id"), "shared workspace id");

  const createProjRes = await page.request.post(`/api/workspaces/${sharedId}/projects`, {
    data: { name: `Delete Proj ${Date.now()}` },
  });
  expect(createProjRes.status()).toBe(201);
  const projectId = requiredText(field(await createProjRes.json(), "id"), "project id");

  const createIssueRes = await page.request.post(`/api/projects/${projectId}/issues`, {
    data: { title: "Active issue blocking deletion" },
  });
  expect(createIssueRes.status()).toBe(201);
  const issueId = requiredText(field(await createIssueRes.json(), "id"), "issue id");

  const agentName = `DeleteWsAgent-${Date.now()}`;
  const createAgentRes = await page.request.post("/api/agents", {
    data: { name: agentName },
  });
  expect(createAgentRes.status()).toBe(201);
  const agentId = requiredText(field(await createAgentRes.json(), "id"), "agent id");

  const keyRes = await page.request.post("/api/agents/keys", {
    data: {
      agentId,
      workspaceId: sharedId,
      validity: "90",
      projects: [{ projectId, level: "contribute" }],
    },
  });
  expect(keyRes.status()).toBe(201);
  const agentSecret = requiredText(field(await keyRes.json(), "secret"), "agent key secret");
  await recordSecret(agentSecret);

  const runHookRes = await page.request.post("/api/runs/hook", {
    headers: { authorization: `Bearer ${agentSecret}` },
    data: {
      schema: "orrery.run.hook.v1",
      event: "run_started",
      runKey: { harness: "codex", nativeSessionId: randomUUID() },
    },
  });
  expect(runHookRes.status()).toBe(200);
  const runId = requiredText(field(await runHookRes.json(), "runId"), "run id");

  const claimRes = await page.request.post(`/api/issues/${issueId}/work-sessions`, {
    headers: { authorization: `Bearer ${agentSecret}` },
    data: { runId },
  });
  expect(claimRes.status()).toBe(201);

  // Agents cannot delete a shared workspace (401 not_signed_in); use cookie-free request context.
  const agentDelete = await request.delete(`/api/workspaces/${sharedId}`, {
    headers: { authorization: `Bearer ${agentSecret}` },
  });
  expect(agentDelete.status()).toBe(401);
  expect(field(await agentDelete.json(), "code")).toBe("not_signed_in");

  // Open the Settings tab and click Delete workspace in Danger Zone.
  await page.goto(`/workspaces/${sharedId}?tab=settings`);
  await expect(page.getByRole("heading", { level: 1, name: workspaceName })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "Danger Zone" })).toBeVisible();
  await page.getByRole("button", { name: "Delete workspace", exact: true }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: `Delete "${workspaceName}"?` })).toBeVisible();
  const confirmInput = dialog.getByLabel("Type the workspace name to confirm");
  const confirmButton = dialog.getByRole("button", { name: "Delete workspace", exact: true });

  await expect(confirmButton).toBeDisabled();
  await confirmInput.fill(`${workspaceName} wrong`);
  await expect(confirmButton).toBeDisabled();
  await confirmInput.fill(workspaceName);
  await expect(confirmButton).toBeEnabled();

  // Attempting to delete while an active work session exists shows an error banner in the dialog.
  await confirmButton.click();
  await expect(dialog.getByRole("alert")).toContainText("Active Work sessions");
  expect((await page.request.get(`/api/workspaces/${sharedId}`)).status()).toBe(200);

  // Release the work session and retry deletion from the same dialog.
  const stopRes = await page.request.post(`/api/issues/${issueId}/work-sessions/stop`, {
    headers: { authorization: `Bearer ${agentSecret}` },
    data: { outcome: "released" },
  });
  expect(stopRes.status()).toBe(200);

  await confirmButton.click();

  // Redirects to personal workspace, shows confirmation toast, removes workspace from sidebar & API.
  await expect(page).toHaveURL(new RegExp(`/workspaces/${personal!.id}$`));
  await expect(
    page
      .getByRole("region", { name: "Notifications" })
      .getByText(`Deleted workspace "${workspaceName}".`),
  ).toBeVisible();
  await expect(page.locator("[data-app-sidebar]").getByText(workspaceName)).toHaveCount(0);

  expect((await page.request.get(`/api/workspaces/${sharedId}`)).status()).toBe(404);
  expect((await page.request.get(`/api/projects/${projectId}`)).status()).toBe(404);

  // Owning human's agent identity remains intact.
  const agentsRes = await page.request.get("/api/agents");
  expect(agentsRes.status()).toBe(200);
  const agentsBody: unknown = await agentsRes.json();
  const agentsList = field(agentsBody, "agents");
  expect(Array.isArray(agentsList)).toBe(true);
  if (!Array.isArray(agentsList)) throw new Error("expected agents array");
  expect(agentsList.some((candidate) => field(candidate, "id") === agentId)).toBe(true);
});
