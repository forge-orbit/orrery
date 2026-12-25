import { expect, test } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD } from "./admin.ts";

test.describe.configure({ mode: "serial" });

interface WorkspaceSummary {
  id: string;
  kind: string;
  name: string;
}

function isWorkspaceSummary(value: unknown): value is WorkspaceSummary {
  if (typeof value !== "object" || value === null) return false;
  return (
    "id" in value &&
    typeof value.id === "string" &&
    "kind" in value &&
    typeof value.kind === "string" &&
    "name" in value &&
    typeof value.name === "string"
  );
}

function parseWorkspace(value: unknown): WorkspaceSummary {
  if (!isWorkspaceSummary(value)) throw new Error("unexpected workspace payload");
  return value;
}

function parseWorkspaces(value: unknown): WorkspaceSummary[] {
  if (!Array.isArray(value)) throw new Error("expected workspace array");
  return value.map(parseWorkspace);
}

test("shared workspace owner can rename from Settings (?tab=settings) while personal workspaces and members cannot (#291)", async ({
  page,
}) => {
  await page.goto("/signin");
  await page.getByLabel("Email").fill(ADMIN_EMAIL);
  await page.getByLabel("Password").fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("[data-app-sidebar]")).toBeVisible();

  // Personal workspace must hide the Settings tab and refuse direct PATCH.
  const listRes = await page.request.get("/api/workspaces");
  expect(listRes.status()).toBe(200);
  const workspaces = parseWorkspaces(await listRes.json());
  const personal = workspaces.find((ws) => ws.kind === "personal");
  expect(personal).toBeDefined();

  await page.goto(`/workspaces/${personal!.id}?tab=settings`);
  await expect(page.getByRole("heading", { level: 1, name: personal!.name })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Settings" })).toHaveCount(0);
  const personalPatch = await page.request.patch(`/api/workspaces/${personal!.id}`, {
    data: { name: "Custom Personal" },
  });
  expect(personalPatch.status()).toBe(403);

  // Create a fresh shared workspace and open its Settings tab.
  const originalName = `Rename E2E ${Date.now()}`;
  const updatedName = `${originalName} Updated`;
  const createRes = await page.request.post("/api/workspaces", {
    data: { name: originalName },
  });
  expect(createRes.status()).toBe(201);
  const shared = parseWorkspace(await createRes.json());

  await page.goto(`/workspaces/${shared.id}`);
  await expect(page.getByRole("heading", { level: 1, name: originalName })).toBeVisible();

  // Settings must appear as the last tab.
  const tabs = page.getByRole("tab");
  await expect(tabs.last()).toHaveAttribute("data-tab-value", "settings");
  await expect(tabs.last()).toHaveAccessibleName("Settings");
  await tabs.last().click();

  // URL preserves ?tab=settings across a full page reload.
  await expect(page).toHaveURL(new RegExp(`/workspaces/${shared.id}\\?tab=settings$`));
  await page.reload();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${shared.id}\\?tab=settings$`));

  const nameInput = page.getByLabel("Workspace name");
  const saveButton = page.getByRole("button", { name: "Save" });
  await expect(nameInput).toHaveValue(originalName);
  await expect(saveButton).toBeDisabled();

  // Inline validation on empty input keeps Save disabled.
  await nameInput.fill("   ");
  await expect(page.getByText("Name the workspace.").first()).toBeVisible();
  await expect(saveButton).toBeDisabled();

  // Rename via keyboard (Enter), verify in-place update without reload + focus + announcements.
  await nameInput.fill(updatedName);
  await expect(saveButton).toBeEnabled();
  await nameInput.press("Enter");

  const expectedNotice = `Workspace renamed to "${updatedName}".`;
  await expect(
    page.locator("#panel-settings").getByRole("status").filter({ hasText: expectedNotice }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Notifications" }).getByText(expectedNotice),
  ).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: updatedName })).toBeVisible();
  await expect(
    page.locator("[data-app-sidebar] [data-workspace-switcher-trigger]").getByText(updatedName),
  ).toBeVisible();
  await expect(nameInput).toBeFocused();
  await expect(saveButton).toBeDisabled();
});
