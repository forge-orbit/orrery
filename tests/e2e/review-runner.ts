import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { APIRequestContext } from "@playwright/test";
import { recordSecret } from "./admin.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RUNNER_MAIN = join(REPO_ROOT, "apps/runner/src/main.ts");
const STUB_ACP = join(REPO_ROOT, "apps/runner/src/stub-acp.ts");
const HARNESS_ID = "review-e2e";
const HARNESS_DISPLAY_NAME = "Confined review harness";
const RUNNER_NAME_PREFIX = "e2e-review-runner";

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
const text = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value === "") throw new Error(`missing ${what}`);
  return value;
};
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : undefined;
const stringOr = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

function childExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** SIGTERM, then SIGKILL after the grace period, always waiting for the exit. */
async function terminateChild(child: ChildProcess, graceMs = 10_000): Promise<void> {
  if (childExited(child)) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      child.off("exit", finish);
      resolve();
    };
    graceTimer = setTimeout(() => {
      if (childExited(child)) {
        finish();
        return;
      }
      child.kill("SIGKILL");
      killTimer = setTimeout(finish, 2_000);
      killTimer.unref();
    }, graceMs);
    graceTimer.unref();
    child.once("exit", finish);
    child.kill("SIGTERM");
  });
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

export interface ReviewCheckFixture {
  readonly id: string;
  readonly label: string;
}

export interface ReviewRunnerFixture {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly projectId: string;
  readonly agentId: string;
  readonly runnerId: string;
  readonly runnerName: string;
  readonly harnessId: string;
  readonly harnessDisplayName: string;
  readonly modelId: string;
  readonly modelLabel: string;
  readonly repo: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly root: string;
  readonly stateDir: string;
  readonly configDir: string;
  readonly checks: readonly ReviewCheckFixture[];
  readonly verificationSupported: boolean;
  readonly catalogRevision: string;
  stop(): Promise<void>;
  cleanup(): Promise<void>;
}

export interface StartReviewRunnerOptions {
  readonly hostDisplayName?: string;
  readonly workspaceName?: string;
  /** Write an owner-approved checks.json; false starts an inspection-only Runner (#417). */
  readonly checks?: boolean | undefined;
  /** Seed a dead check run marker before startup to prove abandoned-sandbox reclaim (#417). */
  readonly staleCheckRun?: boolean | undefined;
}

/**
 * Starts the real production `orrery-runner` CLI through the operator
 * `harnesses.json` path (no `--acp-command` seam), bound to a disposable Git
 * repository and enrolled through the real device-code flow. The child talks
 * to the real Orrery server over HTTP; the deterministic confined ACP stub
 * supplies review reports for browser tests.
 */
export async function startReviewRunnerFixture(
  admin: APIRequestContext,
  baseUrl: string,
  options: StartReviewRunnerOptions = {},
): Promise<ReviewRunnerFixture> {
  const suffix = randomUUID().slice(0, 8);
  const root = await mkdtemp(join(tmpdir(), "orrery-e2e-review-"));
  const repo = join(root, "repo");
  const worktrees = join(root, "worktrees");
  const configDir = join(root, "config");
  const dataDir = join(configDir, "data");
  const stateDir = join(root, "state");
  const workspaceName = options.workspaceName ?? `Review e2e ${suffix}`;
  const withChecks = options.checks !== false;
  let child: ChildProcess | undefined;
  let fixture: ReviewRunnerFixture | undefined;
  try {
    await mkdir(repo, { recursive: true });
    await mkdir(worktrees, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    if (options.staleCheckRun === true) {
      const staleDir = join(stateDir, "review-checks", "stale-abandoned-run");
      await mkdir(staleDir, { recursive: true });
      await writeFile(
        join(staleDir, "run.json"),
        JSON.stringify({
          version: 1,
          pid: 999_999,
          startedAt: new Date(Date.now() - 60_000).toISOString(),
          head: "0".repeat(40),
        }),
      );
    }
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "review-e2e@example.com"]);
    git(repo, ["config", "user.name", "Review E2E"]);
    await writeFile(join(repo, "README.md"), "initial\n");
    await writeFile(
      join(repo, "review-check-pass.mjs"),
      "process.stdout.write(process.env.ORRERY_URL ? 'leaked-env' : 'approved check passed\\n');\nprocess.exit(0);\n",
    );
    await writeFile(
      join(repo, "review-check-slow.mjs"),
      "await new Promise((resolve) => setTimeout(resolve, 7000));\nprocess.stdout.write('slow approved check passed\\n');\n",
    );
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "initial"]);
    const baseCommit = git(repo, ["rev-parse", "HEAD"]);
    await writeFile(join(repo, "feature.txt"), "feature line\n");
    git(repo, ["add", "feature.txt"]);
    git(repo, ["commit", "-qm", "feature"]);
    const headCommit = git(repo, ["rev-parse", "HEAD"]);

    const workspace = await admin.post("/api/workspaces", { data: { name: workspaceName } });
    if (workspace.status() !== 201) {
      throw new Error(`workspace creation failed: ${workspace.status()} ${await workspace.text()}`);
    }
    const workspaceId = text(field(await workspace.json(), "id"), "workspace id");
    const project = await admin.post(`/api/workspaces/${workspaceId}/projects`, {
      data: { name: `Review repo ${suffix}` },
    });
    if (project.status() !== 201) {
      throw new Error(`project creation failed: ${project.status()} ${await project.text()}`);
    }
    const projectId = text(field(await project.json(), "id"), "project id");
    const agent = await admin.post("/api/agents", { data: { name: `review-agent-${suffix}` } });
    if (agent.status() !== 201) {
      throw new Error(`agent creation failed: ${agent.status()} ${await agent.text()}`);
    }
    const agentId = text(field(await agent.json(), "id"), "agent id");

    const hostDisplayName = options.hostDisplayName ?? `review-e2e-host-${suffix}`;
    const verifier = randomBytes(32).toString("hex");
    const device = await admin.post("/api/runners/device-codes", {
      data: {
        hostDisplayName,
        platform: "linux-x64",
        verifierHash: sha256(verifier),
      },
    });
    if (device.status() !== 201) {
      throw new Error(`device code creation failed: ${device.status()} ${await device.text()}`);
    }
    const deviceBody = await device.json();
    const approved = await admin.post(
      `/api/runners/device-codes/${encodeURIComponent(text(field(deviceBody, "userCode"), "user code"))}/approve`,
      { data: {} },
    );
    if (approved.status() !== 200) {
      throw new Error(`device code approval failed: ${approved.status()}`);
    }
    const exchanged = await admin.post("/api/runners/device-codes/token", {
      data: { deviceCode: text(field(deviceBody, "deviceCode"), "device code"), verifier },
    });
    if (exchanged.status() !== 200) {
      throw new Error(`device code exchange failed: ${exchanged.status()}`);
    }
    const exchangeBody = await exchanged.json();
    const credential = text(field(exchangeBody, "credential"), "host credential");
    const hostId = text(field(exchangeBody, "hostId"), "host id");
    await recordSecret(credential);
    await writeFile(
      join(dataDir, "runner-credential.json"),
      JSON.stringify({
        server: baseUrl,
        hostId,
        credential,
        displayName: hostDisplayName,
        platform: "linux-x64",
      }),
      { mode: 0o600 },
    );
    await writeFile(
      join(configDir, "harnesses.json"),
      JSON.stringify({
        harnesses: [
          {
            id: HARNESS_ID,
            displayName: HARNESS_DISPLAY_NAME,
            command: process.execPath,
            args: [STUB_ACP],
            review: { integration: "tool-only", readOnlyPaths: [STUB_ACP] },
          },
        ],
      }),
    );
    if (withChecks) {
      await writeFile(
        join(configDir, "checks.json"),
        JSON.stringify({
          runtimePaths: [],
          path: [dirname(process.execPath)],
          limits: {
            timeoutMs: 120_000,
            maxOutputBytes: 4_194_304,
            maxCpuSeconds: 300,
            maxAddressSpaceBytes: 4_294_967_296,
            maxFileSizeBytes: 67_108_864,
            maxOpenFiles: 1024,
            maxWorkBytes: 536_870_912,
            maxTmpBytes: 268_435_456,
            maxProcesses: 64,
            maxRunMs: 600_000,
          },
          checks: [
            {
              id: "unit",
              label: "Unit tests",
              command: process.execPath,
              args: ["review-check-pass.mjs"],
            },
            {
              id: "services",
              label: "Service integration tests",
              command: process.execPath,
              args: ["review-check-pass.mjs"],
              requiredServices: ["postgres"],
            },
            {
              id: "slow",
              label: "Slow bounded check",
              command: process.execPath,
              args: ["review-check-slow.mjs"],
              timeoutMs: 30_000,
            },
          ],
        }),
      );
    }

    const runnerName = `${RUNNER_NAME_PREFIX}-${suffix}`;
    const inherited = { ...process.env };
    delete inherited.ORRERY_URL;
    delete inherited.ORRERY_RUNNER_DATA_DIR;
    delete inherited.ORRERY_RUNNER_STATE_DIR;
    delete inherited.ORRERY_RUNNER_CACHE_DIR;
    delete inherited.STUB_ACP_MODE;
    delete inherited.STUB_ACP_MODE_FILE;
    delete inherited.STUB_ACP_MARKER;
    child = spawn(
      process.execPath,
      [
        RUNNER_MAIN,
        "start",
        "--server",
        baseUrl,
        "--workspace",
        workspaceId,
        "--project",
        projectId,
        "--agent",
        agentId,
        "--repo",
        repo,
        "--name",
        runnerName,
        "--concurrency",
        "1",
        "--heartbeat-ms",
        "100",
        "--lease-renew-ms",
        "100",
        "--cancel-grace-ms",
        "500",
        "--harness",
        HARNESS_ID,
        "--worktree-root",
        worktrees,
      ],
      {
        env: {
          ...inherited,
          ORRERY_URL: baseUrl,
          ORRERY_RUNNER_CONFIG_DIR: configDir,
          ORRERY_RUNNER_STATE_DIR: stateDir,
          STUB_ACP_SLEEP_MS: "10",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      output += chunk;
    });
    const runningChild = child;
    const exitDescription = () =>
      runningChild.exitCode !== null
        ? `code ${runningChild.exitCode}`
        : `signal ${runningChild.signalCode ?? "unknown"}`;

    const deadline = Date.now() + 120_000;
    let runnerId = "";
    while (runnerId === "") {
      if (runningChild.exitCode !== null || runningChild.signalCode !== null) {
        throw new Error(`review runner exited early (${exitDescription()})\n${output}`);
      }
      runnerId = /Runner (\S+) registered/.exec(output)?.[1] ?? "";
      if (runnerId === "") {
        if (Date.now() > deadline) {
          throw new Error(`review runner never registered; output:\n${output}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    let catalog = {
      harnessDisplayName: HARNESS_DISPLAY_NAME,
      modelId: "",
      modelLabel: "",
      checks: [] as ReviewCheckFixture[],
      verificationSupported: false,
      catalogRevision: "",
    };
    while (catalog.modelId === "") {
      if (runningChild.exitCode !== null || runningChild.signalCode !== null) {
        throw new Error(
          `review runner exited before advertising support (${exitDescription()})\n${output}`,
        );
      }
      if (Date.now() > deadline) {
        throw new Error(`review runner never advertised review support; output:\n${output}`);
      }
      const fleet = await admin.get(`/api/workspaces/${workspaceId}/runners`);
      if (fleet.status() === 200) {
        const body: unknown = await fleet.json();
        const runners = list(field(body, "hosts")).flatMap((host) => list(field(host, "runners")));
        const found = runners.find((entry) => field(entry, "id") === runnerId);
        if (found !== undefined && field(found, "presence") === "online") {
          const runnerCatalog = recordOf(field(found, "harnessCatalog"));
          const support = recordOf(field(runnerCatalog, "reviewSupport"));
          const target = recordOf(field(support, "targetResolution"));
          const harnesses = list(field(runnerCatalog, "harnesses"));
          const harness = recordOf(harnesses.find((entry) => field(entry, "id") === HARNESS_ID));
          const inspection = recordOf(
            field(recordOf(field(harness, "reviewSupport")), "inspection"),
          );
          const verification = recordOf(
            field(recordOf(field(harness, "reviewSupport")), "verification"),
          );
          const verificationChecks = list(field(verification, "checks")).map((entry) => ({
            id: stringOr(field(entry, "id")),
            label: stringOr(field(entry, "label")),
          }));
          const catalogRevision = stringOr(field(verification, "catalogRevision"));
          const models = list(field(harness, "models"));
          const defaultModelId = stringOr(field(harness, "defaultModel"));
          const modelEntry = recordOf(
            models.find((model) => field(model, "id") === defaultModelId) ?? models[0],
          );
          const modelId =
            defaultModelId !== "" ? defaultModelId : stringOr(field(modelEntry, "id"));
          const modelLabelValue = stringOr(field(modelEntry, "label"));
          const modelLabel = modelLabelValue !== "" ? modelLabelValue : modelId;
          const verificationReady =
            field(verification, "supported") === true &&
            field(verification, "denialVerified") === true &&
            field(verification, "backend") === "bubblewrap" &&
            field(verification, "network") === "isolated" &&
            /^[0-9a-f]{64}$/.test(catalogRevision) &&
            verificationChecks.length > 0;
          if (
            field(target, "supported") === true &&
            field(inspection, "supported") === true &&
            field(inspection, "denialVerified") === true &&
            modelId !== "" &&
            (!withChecks || verificationReady)
          ) {
            catalog = {
              harnessDisplayName: stringOr(field(harness, "displayName"), HARNESS_DISPLAY_NAME),
              modelId,
              modelLabel,
              checks: verificationChecks,
              verificationSupported: verificationReady,
              catalogRevision,
            };
            break;
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    fixture = {
      workspaceId,
      workspaceName,
      projectId,
      agentId,
      runnerId,
      runnerName,
      harnessId: HARNESS_ID,
      harnessDisplayName: catalog.harnessDisplayName,
      modelId: catalog.modelId,
      modelLabel: catalog.modelLabel,
      repo,
      baseCommit,
      headCommit,
      root,
      stateDir,
      configDir,
      checks: catalog.checks,
      verificationSupported: catalog.verificationSupported,
      catalogRevision: catalog.catalogRevision,
      async stop() {
        await terminateChild(runningChild);
      },
      async cleanup() {
        await terminateChild(runningChild);
        await rm(root, { recursive: true, force: true });
      },
    };
    return fixture;
  } catch (error) {
    if (child !== undefined) await terminateChild(child, 2_000);
    await rm(root, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
