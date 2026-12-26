// One reproducible layout sweep against a local verify-orrery run.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const [run, path, target, slug, controls] = process.argv.slice(2);
if (!run || !path?.startsWith("/") || !target || !/^[a-z0-9_-]+$/i.test(slug ?? "")) {
  throw new Error("Usage: capture.mjs RUN_DIR /path 'visible selector' name ['control selector']");
}
const base = new URL(readFileSync(join(run, "env"), "utf8").match(/^URL=(.+)$/m)?.[1]);
const url = new URL(path, base);
if (!["localhost", "127.0.0.1", "[::1]"].includes(base.hostname) || url.origin !== base.origin) {
  throw new Error("Use an app-relative path on a local verification instance.");
}
const session =
  process.env.ORRERY_UI_ADMIN === "1"
    ? readFileSync(join(run, "admin.jar"), "utf8")
        .split("\n")
        .map((line) => line.split("\t"))
        .find((fields) => fields[5] === "orrery_session")?.[6]
    : undefined;
if (process.env.ORRERY_UI_ADMIN === "1" && !session) throw new Error("Missing local admin session");

const { chromium } = createRequire(new URL("../../../../tests/e2e/package.json", import.meta.url))(
  "@playwright/test",
);
const browser = await chromium.launch({
  executablePath:
    process.env.CHROMIUM_PATH ??
    (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined),
});
const results = [];
try {
  for (const [width, hasTouch] of [
    [320, true],
    [390, true],
    [820, true],
    [820, false],
    [1440, false],
  ]) {
    for (const colorScheme of ["light", "dark"]) {
      const name = [slug, width, hasTouch ? "touch" : "mouse", colorScheme].join("-");
      const page = await browser.newPage({
        viewport: { width, height: 900 },
        hasTouch,
        colorScheme,
        reducedMotion: "reduce",
      });
      try {
        if (session)
          await page
            .context()
            .addCookies([
              { name: "orrery_session", value: session, url: base.origin, httpOnly: true },
            ]);
        await page.goto(url.href);
        await page.locator(target).first().waitFor({ state: "visible", timeout: 8000 });
        const metrics = await page.evaluate(async (selector) => {
          await document.fonts.ready;
          const root = document.documentElement;
          const rem = parseFloat(getComputedStyle(root).fontSize);
          const expected = rem * (matchMedia("(pointer: coarse)").matches ? 2.25 : 2);
          const heights = selector
            ? [...document.querySelectorAll(selector)]
                .filter((el) => el.checkVisibility({ visibilityProperty: true }))
                .map((el) => el.getBoundingClientRect().height)
            : [];
          return { overflow: root.scrollWidth - root.clientWidth, expected, heights };
        }, controls);
        const passed =
          metrics.overflow <= 1 &&
          (!controls ||
            (metrics.heights.length > 0 &&
              metrics.heights.every((height) => Math.abs(height - metrics.expected) <= 0.5)));
        await page.screenshot({
          path: join(run, "evidence", name + ".png"),
          fullPage: true,
          animations: "disabled",
        });
        results.push({ name, ...metrics, passed });
      } catch (error) {
        results.push({ name, passed: false, error: error.message.split("\n")[0] });
      } finally {
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
}
const report = join(run, "evidence", slug + ".json");
writeFileSync(report, JSON.stringify(results, null, 2) + "\n");
const failures = results.filter((item) => !item.passed);
console.log(report, failures.length, "failed");
if (failures.length) process.exitCode = 1;
