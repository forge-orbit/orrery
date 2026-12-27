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

for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? "touch navigation" : "mouse navigation", () => {
    test.use({ hasTouch });

    test("sizes the same sidebar for the input device at tablet and desktop widths", async ({
      page,
    }) => {
      const login = await page.request.post("/api/auth/login", {
        data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      });
      expect(login.status()).toBe(200);
      await page.goto("/my-work");
      const sidebar = page.locator("[data-app-sidebar]:visible");
      const size = hasTouch ? "44px" : "32px";
      for (const width of [820, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(sidebar).toHaveCSS("width", "256px");
        await expect(sidebar.getByRole("link", { name: "My work" })).toHaveCSS("height", size);
        await expect(sidebar.getByRole("button", { name: "Search or jump to" })).toHaveCSS(
          "height",
          size,
        );
        const shortcuts = sidebar.getByRole("button", { name: "Keyboard shortcuts" });
        await expect(shortcuts).toHaveCSS("width", size);
        await expect(shortcuts).toHaveCSS("height", size);
        const account = sidebar.locator("[data-sidebar-account-link]");
        await expect(account).toBeInViewport();
        const avatar = await account.locator("[data-avatar-state]").boundingBox();
        const name = await account.locator("[data-sidebar-account-name]").boundingBox();
        expect(
          Math.abs(avatar!.y + avatar!.height / 2 - name!.y - name!.height / 2),
        ).toBeLessThanOrEqual(3);
      }
    });
  });
}

test.describe("touch mobile drawer controls", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("reveals the destination when opening workspace links, shortcuts and account", async ({
    page,
  }) => {
    const login = await page.request.post("/api/auth/login", {
      data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.status()).toBe(200);
    await page.goto("/my-work");
    const open = page.getByRole("button", { name: "Open navigation" });
    const drawer = page.locator("dialog[data-app-sidebar]");
    for (const [name, tab] of [
      ["Hub", "Agents"],
      ["Manage projects", "Projects"],
    ] as const) {
      await open.tap();
      await drawer.getByRole("link", { name }).tap();
      await expect(drawer).toBeHidden();
      await expect(page.getByRole("tab", { name: new RegExp(tab), selected: true })).toBeVisible();
    }
    await open.tap();
    await drawer.getByRole("button", { name: "Keyboard shortcuts" }).tap();
    await expect(drawer).toBeHidden();
    await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
    await page.keyboard.press("Escape");
    await open.tap();
    await drawer.locator("[data-sidebar-account-link] a").tap();
    await expect(drawer).toBeHidden();
    await expect(page).toHaveURL(/\/account$/);
  });

  test("lets the account footer scroll away on short landscape screens", async ({ page }) => {
    const login = await page.request.post("/api/auth/login", {
      data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.status()).toBe(200);
    await page.setViewportSize({ width: 844, height: 390 });
    await page.goto("/my-work");
    const sidebar = page.locator("nav[data-app-sidebar]");
    const notifications = sidebar.getByRole("link", { name: /Notifications/ });
    await expect(notifications).toBeInViewport({ ratio: 1 });
    const account = sidebar.locator("[data-sidebar-account-link]");
    await account.scrollIntoViewIfNeeded();
    await expect(account).toBeInViewport({ ratio: 1 });
    await expect(notifications).not.toBeInViewport();
    await account.tap();
    await expect(page).toHaveURL(/\/account$/);
  });

  test("matches the account appearance picker and keeps touch targets square", async ({ page }) => {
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
    expect(darkBox!.height).toBe(44);
    expect(darkBox!.width).toBe(darkBox!.height);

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
