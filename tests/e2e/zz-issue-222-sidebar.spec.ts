import { expect, test } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD } from "./admin.ts";

test("removes the sidebar attribution and pins the mobile drawer footer", async ({ page }) => {
  await page.goto("/signin");
  await page.getByLabel("Email").fill(ADMIN_EMAIL);
  await page.getByLabel("Password").fill(ADMIN_PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText(`Signed in as ${ADMIN_EMAIL}.`)).toBeVisible();

  const sidebarFooter = page.locator("[data-app-sidebar] footer[data-sidebar-footer]");
  await expect(sidebarFooter).toBeVisible();
  await expect(sidebarFooter.locator("[data-forge-orbit-attribution]")).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open navigation" }).click();

  const drawer = page.locator("dialog[data-app-sidebar]");
  await expect(drawer).toBeVisible();
  const footer = drawer.locator("footer[data-sidebar-footer]");
  await expect(footer).toBeVisible();
  await expect(footer.getByRole("radiogroup", { name: "Appearance" })).toBeVisible();
  await expect(footer).toContainText(ADMIN_EMAIL);
  await expect(footer.getByRole("button", { name: "Sign out" })).toBeVisible();

  const content = drawer.locator("nav");
  const contentBox = await content.boundingBox();
  const footerBox = await footer.boundingBox();
  if (contentBox === null || footerBox === null)
    throw new Error("the mobile drawer did not lay out");

  // The footer sits at the drawer's bottom edge rather than under the nav items.
  expect(footerBox.y).toBeGreaterThan(contentBox.y + contentBox.height / 2);
  expect(contentBox.y + contentBox.height - (footerBox.y + footerBox.height)).toBeLessThan(24);
});

test("the workspace switcher dismisses mobile navigation after selecting a destination", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const login = await page.request.post("/api/auth/login", {
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(login.status()).toBe(200);
  const name = `Navigation for a long workspace name ${Date.now()}`;
  const created = await page.request.post("/api/workspaces", { data: { name } });
  expect(created.status()).toBe(201);
  await page.goto("/my-work");

  const open = page.getByRole("button", { name: "Open navigation" });
  const drawer = page.locator("dialog[data-app-sidebar]");
  const switcher = drawer.locator("[data-workspace-switcher-trigger]");
  await open.click();
  await switcher.click();
  await page.getByRole("menuitem", { name }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(drawer).toBeHidden();

  await open.click();
  await expect(drawer.getByRole("button", { name: "Close navigation" })).toBeInViewport({
    ratio: 1,
  });
  await switcher.click();
  await page.getByRole("menuitem", { name: "All workspaces" }).click();
  await expect(page).toHaveURL("/");
  await expect(drawer).toBeHidden();
});

test.describe("touch mobile drawer controls", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("keeps the sidebar appearance switcher compact and icon buttons square on touch", async ({
    page,
  }) => {
    const login = await page.request.post("/api/auth/login", {
      data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.status()).toBe(200);
    await page.goto("/account");

    const accountPicker = page
      .locator("[data-app-content]")
      .getByRole("radiogroup", { name: "Appearance" });
    await expect(accountPicker).toBeVisible();
    const accountPickerBox = await accountPicker.boundingBox();
    expect(accountPickerBox).not.toBeNull();

    await page.getByRole("button", { name: "Open navigation" }).click();
    const drawer = page.locator("dialog[data-app-sidebar]");
    await expect(drawer).toBeVisible();

    const sidebarPicker = drawer.getByRole("radiogroup", { name: "Appearance" });
    await expect(sidebarPicker).toBeVisible();
    const sidebarPickerBox = await sidebarPicker.boundingBox();
    expect(sidebarPickerBox).not.toBeNull();
    expect(Math.abs(sidebarPickerBox!.height - accountPickerBox!.height)).toBeLessThanOrEqual(2);

    const darkSegment = sidebarPicker.getByRole("radio", { name: "Dark" });
    await darkSegment.click();
    const darkBox = await darkSegment.boundingBox();
    expect(darkBox).not.toBeNull();
    expect(darkBox!.height).toBeLessThan(34);
    expect(darkBox!.width).toBeGreaterThanOrEqual(darkBox!.height);

    const signOutBox = await drawer.getByRole("button", { name: "Sign out" }).boundingBox();
    expect(signOutBox).not.toBeNull();
    expect(Math.abs(signOutBox!.width - signOutBox!.height)).toBeLessThanOrEqual(2);

    const avatarBox = await drawer
      .locator("[data-sidebar-account-link] [data-avatar-state]")
      .boundingBox();
    const accountNameBox = await drawer.locator("[data-sidebar-account-name]").boundingBox();
    expect(avatarBox).not.toBeNull();
    expect(accountNameBox).not.toBeNull();
    const avatarCenterY = avatarBox!.y + avatarBox!.height / 2;
    const accountNameCenterY = accountNameBox!.y + accountNameBox!.height / 2;
    expect(Math.abs(avatarCenterY - accountNameCenterY)).toBeLessThanOrEqual(3);
  });
});
