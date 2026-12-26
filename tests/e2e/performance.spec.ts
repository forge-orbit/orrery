import { expect, test, type Page } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { ADMIN_EMAIL, ADMIN_PASSWORD } from "./admin.ts";

type Sample = {
  fps: number;
  missedPercent: number;
  worstFrameMs: number;
  longestTaskMs: number;
  elapsedMs: number;
};
type Report = {
  browser: string;
  version: number;
  samples: Record<string, Sample[]>;
  failures: string[];
};
const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!;

// Record only the interaction window. Browser timestamps include missed refresh opportunities.
async function measure(
  page: Page,
  action: () => Promise<void>,
  injectStall: boolean,
): Promise<Sample> {
  const finish = await page.evaluateHandle(async (stall) => {
    await document.fonts.ready;
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- runs in the browser realm
    const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
    await frame();
    const start = await frame();
    const gaps: number[] = [];
    let longestTaskMs = 0;
    const tasks = new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        longestTaskMs = Math.max(longestTaskMs, entry.duration);
    });
    tasks.observe({ type: "longtask" });
    let previous = start;
    let handle = 0;
    function tick(now: number) {
      gaps.push(now - previous);
      previous = now;
      if (stall) {
        const until = performance.now() + 65;
        while (performance.now() < until) {
          /* Positive control for the regression check. */
        }
      }
      handle = requestAnimationFrame(tick);
    }
    handle = requestAnimationFrame(tick);
    return async () => {
      await frame();
      await frame();
      cancelAnimationFrame(handle);
      for (const entry of tasks.takeRecords())
        longestTaskMs = Math.max(longestTaskMs, entry.duration);
      tasks.disconnect();
      const elapsedMs = previous - start;
      const missed = gaps.reduce(
        (sum, gap) => sum + Math.max(0, Math.round(gap / (1000 / 60)) - 1),
        0,
      );
      return {
        fps: (1000 * gaps.length) / elapsedMs,
        missedPercent: (100 * missed) / (gaps.length + missed),
        worstFrameMs: Math.max(...gaps),
        longestTaskMs,
        elapsedMs,
      };
    };
  }, injectStall);
  try {
    await action();
    return await finish.evaluate((stop) => stop());
  } finally {
    await finish.dispose();
  }
}

test.use({ trace: "off" });

test("Orrery interaction budgets", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const output = process.env.ORRERY_PERF_REPORT;
  const secret = process.env.BOOTSTRAP_SECRET;
  if (!output || !secret || !process.env.ORRERY_URL?.startsWith("http://localhost:"))
    throw new Error("Run pnpm perf:ui");
  const report: Report = { browser: browser.version(), version: 1, samples: {}, failures: [] };
  const baselinePath = process.env.ORRERY_PERF_BASELINE;
  const baseline: Report | undefined = baselinePath
    ? JSON.parse(readFileSync(baselinePath, "utf8"))
    : undefined;
  if (baseline) {
    expect(baseline.browser).toBe(report.browser);
    expect(baseline.version).toBe(report.version);
  }
  const api = page.request;
  const credentials = { email: ADMIN_EMAIL, password: ADMIN_PASSWORD };
  expect((await api.post("/api/setup/admin", { data: { secret, ...credentials } })).status()).toBe(
    201,
  );
  expect((await api.post("/api/auth/login", { data: credentials })).status()).toBe(200);
  const workspace = await api.post("/api/workspaces", { data: { name: "Performance workspace" } });
  expect(workspace.status()).toBe(201);
  const project = await api.post(`/api/workspaces/${(await workspace.json()).id}/projects`, {
    data: { name: "Performance project" },
  });
  expect(project.status()).toBe(201);
  const id = (await project.json()).id;
  for (let i = 0; i < 80; i++) {
    expect(
      (
        await api.post(`/api/projects/${id}/issues`, {
          data: { title: `Issue ${i + 1} with a realistic project title` },
        })
      ).status(),
    ).toBe(201);
  }
  const { failures } = report;
  async function run(name: string, action: () => Promise<void>) {
    await action();
    const samples: Sample[] = [];
    report.samples[name] = samples;
    for (let i = 0; i < 3; i++)
      samples.push(
        await measure(page, action, process.env.ORRERY_PERF_STALL === "1" && name === "scroll"),
      );
    const missed = median(samples.map((s) => s.missedPercent));
    const worst = median(samples.map((s) => s.worstFrameMs));
    const duration = median(samples.map((s) => s.elapsedMs));
    const fps = median(samples.map((s) => s.fps));
    const task = median(samples.map((s) => s.longestTaskMs));
    process.stdout.write(
      `${name}: ${fps.toFixed(1)} fps, ${missed.toFixed(1)}% missed, worst frame ${worst.toFixed(0)}ms, longest task ${task.toFixed(0)}ms, total ${duration.toFixed(0)}ms\n`,
    );
    if (missed > 15 || worst > 150 || task > 150)
      failures.push(name + " exceeds the absolute budget");
    if (baseline) {
      const reference = baseline.samples[name];
      if (
        !reference ||
        reference.length !== 3 ||
        reference.some((s) => !Number.isFinite(s.elapsedMs) || !Number.isFinite(s.missedPercent))
      )
        throw new Error("Missing baseline for " + name);
      const prior = median(reference.map((s) => s.elapsedMs));
      if (
        missed > median(reference.map((s) => s.missedPercent)) + 5 ||
        duration > prior + Math.max(150, prior * 0.3)
      )
        failures.push(name + " regressed against baseline");
    }
  }

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/projects/${id}`);
  const rows = page.locator("[data-issue-id]");
  await expect(rows).toHaveCount(80);
  await run("tabs", async () => {
    for (let i = 0; i < 3; i++) {
      await page.getByRole("tab", { name: /Knowledge/ }).click();
      await expect(page.locator("#panel-knowledge")).toBeVisible();
      await page.getByRole("tab", { name: /Issues/ }).click();
      await expect(rows.first()).toBeVisible();
      await expect(rows).toHaveCount(80);
    }
  });
  await run("scroll", async () => {
    await rows.first().evaluate(async (row) => {
      let area: Element | null = row.parentElement;
      while (
        area &&
        !(
          area.scrollHeight > area.clientHeight &&
          /auto|scroll/.test(getComputedStyle(area).overflowY)
        )
      )
        area = area.parentElement;
      const scroller = area ?? document.scrollingElement!;
      const distance = scroller.scrollHeight - scroller.clientHeight;
      if (distance < 500) throw new Error("Issue list is too short to measure scroll");
      for (let i = 1; i <= 60; i++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        scroller.scrollTop = distance * (1 - Math.abs(i - 30) / 30);
        if (i === 30 && scroller.scrollTop < 500) throw new Error("List did not scroll");
      }
    });
  });
  await page.goto(`/projects/${id}/issues/new`);
  const editor = page.getByLabel("Description", { exact: true });
  const text = "A short editing session with an agent and a reviewer.";
  await run("typing", async () => {
    await editor.fill("");
    await editor.pressSequentially(text, { delay: 12 });
    await expect(editor).toHaveValue(text);
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/my-work");
  await run("drawer", async () => {
    for (let i = 0; i < 2; i++) {
      await page.getByRole("button", { name: "Open navigation" }).click();
      await page.getByRole("button", { name: "Close navigation" }).click();
      await expect(page.locator("dialog[data-app-sidebar]")).toBeHidden();
    }
  });
  writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  expect(failures).toEqual([]);
});
