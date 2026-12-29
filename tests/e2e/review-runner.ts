import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { APIRequestContext } from "@playwright/test";
import { recordSecret } from "./admin.ts";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RUNNER_MAIN = join(REPO_ROOT, "apps/runner/src/main.ts");
const STUB_ACP = join(REPO_ROOT, "apps/runner/src/stub-acp.ts");
const IMPL_ACP = join(REPO_ROOT, "tests/e2e/impl-acp.ts");
const HARNESS_ID = "review-e2e";
const HARNESS_DISPLAY_NAME = "Confined review harness";
const IMPL_HARNESS_ID = "impl-e2e";
const IMPL_HARNESS_DISPLAY_NAME = "Implementation e2e harness";
const RUNNER_NAME_PREFIX = "e2e-review-runner";
const DEFAULT_FEATURE_BRANCH = "feature/unpushed-review-target";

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

function exitDescription(child: ChildProcess): string {
  return child.exitCode !== null
    ? `code ${child.exitCode}`
    : `signal ${child.signalCode ?? "unknown"}`;
}

function resolveHarnessModel(harness: Record<string, unknown> | undefined): {
  modelId: string;
  modelLabel: string;
} {
  const models = list(field(harness, "models"));
  const defaultModelId = stringOr(field(harness, "defaultModel"));
  const modelEntry = recordOf(
    models.find((model) => field(model, "id") === defaultModelId) ?? models[0],
  );
  const modelId = defaultModelId !== "" ? defaultModelId : stringOr(field(modelEntry, "id"));
  const modelLabelValue = stringOr(field(modelEntry, "label"));
  return {
    modelId,
    modelLabel: modelLabelValue !== "" ? modelLabelValue : modelId,
  };
}

async function revokeHostBestEffort(admin: APIRequestContext, hostId: string): Promise<void> {
  try {
    await admin.post(`/api/runner-hosts/${encodeURIComponent(hostId)}/revoke`, { data: {} });
  } catch {
    // Cleanup best-effort: tests may already have revoked the host or closed the server.
  }
}

/** SIGTERM, then SIGKILL after the grace period, always waiting for the exit. */
async function terminateChild(child: ChildProcess, graceMs = 10_000): Promise<void> {
  if (childExited(child) || child.pid === undefined) return;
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

function tryHasCommit(cwd: string, sha: string): boolean {
  return (
    spawnSync("git", ["-C", cwd, "cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore" })
      .status === 0
  );
}

async function enrollHost(
  admin: APIRequestContext,
  hostDisplayName: string,
): Promise<{ hostId: string; credential: string }> {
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
  return { hostId, credential };
}

async function writeChecksConfig(configDir: string): Promise<void> {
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

async function writeCheckScripts(repo: string): Promise<void> {
  await writeFile(join(repo, "README.md"), "initial\n");
  await writeFile(
    join(repo, "review-check-pass.mjs"),
    "process.stdout.write(process.env.ORRERY_URL ? 'leaked-env' : 'approved check passed\\n');\nprocess.exit(0);\n",
  );
  await writeFile(
    join(repo, "review-check-slow.mjs"),
    "await new Promise((resolve) => setTimeout(resolve, 7000));\nprocess.stdout.write('slow approved check passed\\n');\n",
  );
}

interface SpawnedRunner {
  readonly child: ChildProcess;
  readonly runnerId: string;
  readonly output: () => string;
  stop(): Promise<void>;
}

interface RunnerLaunchConfig {
  readonly baseUrl: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly agentId: string;
  readonly repo: string;
  readonly worktrees: string;
  readonly configDir: string;
  readonly stateDir: string;
  readonly runnerName: string;
  readonly harnessId: string;
  readonly autoClaim?: AutoClaimConfig | undefined;
}

function autoClaimArgs(autoClaim: AutoClaimConfig | undefined): string[] {
  if (autoClaim === undefined) return [];
  const args = ["--auto-claim"];
  if (autoClaim.filter !== undefined) args.push("--auto-claim-filter", autoClaim.filter);
  if (autoClaim.labels !== undefined) {
    if (autoClaim.labels.length === 0) args.push("--auto-claim-any-label");
    else {
      for (const label of autoClaim.labels) args.push("--auto-claim-label", label);
    }
  }
  if (autoClaim.pollMs !== undefined) args.push("--auto-claim-poll-ms", String(autoClaim.pollMs));
  return args;
}

async function spawnRunnerProcess(config: RunnerLaunchConfig): Promise<SpawnedRunner> {
  const inherited = { ...process.env };
  delete inherited.ORRERY_URL;
  delete inherited.ORRERY_RUNNER_DATA_DIR;
  delete inherited.ORRERY_RUNNER_STATE_DIR;
  delete inherited.ORRERY_RUNNER_CACHE_DIR;
  delete inherited.STUB_ACP_MODE;
  delete inherited.STUB_ACP_MODE_FILE;
  delete inherited.STUB_ACP_MARKER;
  const child = spawn(
    process.execPath,
    [
      RUNNER_MAIN,
      "start",
      "--server",
      config.baseUrl,
      "--workspace",
      config.workspaceId,
      "--project",
      config.projectId,
      "--agent",
      config.agentId,
      "--repo",
      config.repo,
      "--name",
      config.runnerName,
      "--concurrency",
      "1",
      "--heartbeat-ms",
      "100",
      "--lease-renew-ms",
      "100",
      "--cancel-grace-ms",
      "500",
      "--harness",
      config.harnessId,
      "--worktree-root",
      config.worktrees,
      ...autoClaimArgs(config.autoClaim),
    ],
    {
      env: {
        ...inherited,
        ORRERY_URL: config.baseUrl,
        ORRERY_RUNNER_CONFIG_DIR: config.configDir,
        ORRERY_RUNNER_STATE_DIR: config.stateDir,
        STUB_ACP_SLEEP_MS: "10",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  let spawnError: Error | undefined;
  child.on("error", (error) => {
    spawnError = error;
  });
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    output += chunk;
  });
  const deadline = Date.now() + 120_000;
  let runnerId = "";
  while (runnerId === "") {
    if (spawnError !== undefined) {
      await terminateChild(child, 2_000);
      throw new Error(`review runner failed to spawn: ${spawnError.message}\n${output}`);
    }
    if (childExited(child)) {
      throw new Error(`review runner exited early (${exitDescription(child)})\n${output}`);
    }
    runnerId = /Runner (\S+) registered/.exec(output)?.[1] ?? "";
    if (runnerId === "") {
      if (Date.now() > deadline) {
        await terminateChild(child, 2_000);
        throw new Error(`review runner never registered; output:\n${output}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  return {
    child,
    runnerId,
    output: () => output,
    stop: () => terminateChild(child),
  };
}

interface OnlineCatalogSummary {
  readonly harnessDisplayName: string;
  readonly modelId: string;
  readonly modelLabel: string;
  readonly checks: ReviewCheckFixture[];
  readonly verificationSupported: boolean;
  readonly catalogRevision: string;
  readonly implHarnessDisplayName: string;
  readonly implModelId: string;
  readonly implModelLabel: string;
}

async function waitForOnlineCatalog(
  admin: APIRequestContext,
  workspaceId: string,
  spawned: SpawnedRunner,
  options: { withChecks: boolean; requireImplHarness: boolean },
): Promise<OnlineCatalogSummary> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (childExited(spawned.child)) {
      throw new Error(
        `review runner exited before advertising support (${exitDescription(spawned.child)})\n${spawned.output()}`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(
        `review runner never advertised review support; output:\n${spawned.output()}`,
      );
    }
    const fleet = await admin.get(`/api/workspaces/${workspaceId}/runners`);
    if (fleet.status() === 200) {
      const body: unknown = await fleet.json();
      const runners = list(field(body, "hosts")).flatMap((host) => list(field(host, "runners")));
      const found = runners.find((entry) => field(entry, "id") === spawned.runnerId);
      if (found !== undefined && field(found, "presence") === "online") {
        const runnerCatalog = recordOf(field(found, "harnessCatalog"));
        const support = recordOf(field(runnerCatalog, "reviewSupport"));
        const target = recordOf(field(support, "targetResolution"));
        const harnesses = list(field(runnerCatalog, "harnesses"));
        const harness = recordOf(harnesses.find((entry) => field(entry, "id") === HARNESS_ID));
        const inspection = recordOf(field(recordOf(field(harness, "reviewSupport")), "inspection"));
        const verification = recordOf(
          field(recordOf(field(harness, "reviewSupport")), "verification"),
        );
        const verificationChecks = list(field(verification, "checks")).map((entry) => ({
          id: stringOr(field(entry, "id")),
          label: stringOr(field(entry, "label")),
        }));
        const catalogRevision = stringOr(field(verification, "catalogRevision"));
        const { modelId, modelLabel } = resolveHarnessModel(harness);
        const verificationReady =
          field(verification, "supported") === true &&
          field(verification, "denialVerified") === true &&
          field(verification, "backend") === "bubblewrap" &&
          field(verification, "network") === "isolated" &&
          /^[0-9a-f]{64}$/.test(catalogRevision) &&
          verificationChecks.length > 0;

        const implHarness = recordOf(
          harnesses.find((entry) => field(entry, "id") === IMPL_HARNESS_ID),
        );
        const { modelId: implModelId, modelLabel: implModelLabel } =
          resolveHarnessModel(implHarness);
        const implInspection = recordOf(
          field(recordOf(field(implHarness, "reviewSupport")), "inspection"),
        );
        const implReady =
          !options.requireImplHarness ||
          (implModelId !== "" && field(implInspection, "supported") !== true);

        if (
          field(target, "supported") === true &&
          field(inspection, "supported") === true &&
          field(inspection, "denialVerified") === true &&
          modelId !== "" &&
          (!options.withChecks || verificationReady) &&
          implReady
        ) {
          return {
            harnessDisplayName: stringOr(field(harness, "displayName"), HARNESS_DISPLAY_NAME),
            modelId,
            modelLabel,
            checks: verificationChecks,
            verificationSupported: verificationReady,
            catalogRevision,
            implHarnessDisplayName: stringOr(
              field(implHarness, "displayName"),
              IMPL_HARNESS_DISPLAY_NAME,
            ),
            implModelId,
            implModelLabel,
          };
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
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
  let spawned: SpawnedRunner | undefined;
  let enrolledHostId: string | undefined;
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
    await writeCheckScripts(repo);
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
    const { hostId, credential } = await enrollHost(admin, hostDisplayName);
    enrolledHostId = hostId;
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
    if (withChecks) await writeChecksConfig(configDir);

    const runnerName = `${RUNNER_NAME_PREFIX}-${suffix}`;
    spawned = await spawnRunnerProcess({
      baseUrl,
      workspaceId,
      projectId,
      agentId,
      repo,
      worktrees,
      configDir,
      stateDir,
      runnerName,
      harnessId: HARNESS_ID,
    });
    const catalog = await waitForOnlineCatalog(admin, workspaceId, spawned, {
      withChecks,
      requireImplHarness: false,
    });
    const running = spawned;
    return {
      workspaceId,
      workspaceName,
      projectId,
      agentId,
      runnerId: running.runnerId,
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
        await running.stop();
      },
      async cleanup() {
        await running.stop();
        await revokeHostBestEffort(admin, hostId);
        await rm(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    if (spawned !== undefined) await spawned.stop();
    if (enrolledHostId !== undefined) await revokeHostBestEffort(admin, enrolledHostId);
    await rm(root, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export interface AutoClaimConfig {
  readonly filter?: "assignedToMe" | "unassigned" | "all";
  /** Empty array disables the default `ready-for-agent` label gate. */
  readonly labels?: readonly string[];
  readonly pollMs?: number;
}

export interface ImplRecordEvent {
  readonly at: number;
  readonly event: string;
  readonly issueId?: string | null;
  readonly runId?: string | null;
  readonly workSessionId?: string | null;
  readonly dispatchAttemptId?: string | null;
  readonly cwd?: string;
  readonly startBranch?: string;
  readonly startCommit?: string;
  readonly commitSha?: string | null;
  readonly file?: string | null;
  readonly text?: string;
  readonly feedback?: string | null;
  readonly reason?: string;
}

export interface ManagedRunnerHandle {
  readonly runnerId: string;
  readonly runnerName: string;
  readonly hostId: string;
  readonly hostDisplayName: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly root: string;
  readonly repo: string;
  readonly worktrees: string;
  readonly configDir: string;
  readonly dataDir: string;
  readonly stateDir: string;
  readonly credentialPath: string;
  readonly recordFile: string;
  readonly gateFile: string;
  readonly harnessId: string;
  readonly harnessDisplayName: string;
  readonly implHarnessId: string;
  readonly implHarnessDisplayName: string;
  readonly implModelId: string;
  readonly implModelLabel: string;
  currentBranch(): string;
  headCommit(): string;
  hasCommit(sha: string): boolean;
  git(args: readonly string[]): string;
  records(): Promise<ImplRecordEvent[]>;
  /**
   * Stop the production CLI process while keeping its enrollment intact. Must
   * be called while the runner is idle (SIGTERM cancels active work) and
   * resumed within the server's 120s online window (`RUNNER_ONLINE_WINDOW_SECONDS`)
   * so queued dispatches stay pending until `resumePickup()` restarts the same runner.
   */
  pausePickup(): Promise<void>;
  /** Restart the same enrolled runner process after `pausePickup()`. */
  resumePickup(overrides?: { autoClaim?: AutoClaimConfig | undefined }): Promise<void>;
  /** Create the execution gate file so `impl-acp.ts` pauses inside `session/prompt`. */
  holdExecution(): Promise<void>;
  /** Remove the execution gate file so held implementation runs proceed and commit. */
  releaseExecution(): Promise<void>;
  /** Stop and restart this runner on the same enrollment, asserting identical `runnerId`. */
  restart(overrides?: { autoClaim?: AutoClaimConfig | undefined }): Promise<void>;
  stop(): Promise<void>;
  cleanup(): Promise<void>;
}

export interface TwoRunnerOptions {
  readonly workspaceName?: string;
  readonly projectName?: string;
  readonly featureBranch?: string;
  readonly checks?: boolean | undefined;
  readonly primary?: {
    readonly hostDisplayName?: string;
    readonly runnerName?: string;
    readonly autoClaim?: AutoClaimConfig | undefined;
  };
  readonly peer?: {
    readonly hostDisplayName?: string;
    readonly runnerName?: string;
    readonly autoClaim?: AutoClaimConfig | undefined;
  };
}

export interface TwoRunnerReviewFixture {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly baseCommit: string;
  readonly featureBranch: string;
  readonly featureCommit: string;
  readonly primaryCurrentBranch: string;
  readonly primaryHead: string;
  readonly peerHead: string;
  readonly primary: ManagedRunnerHandle;
  readonly peer: ManagedRunnerHandle;
  stop(): Promise<void>;
  cleanup(): Promise<void>;
}

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const optionalNullableString = (value: unknown): string | null | undefined =>
  value === null ? null : typeof value === "string" ? value : undefined;

async function setupRunnerDirs(root: string) {
  const repo = join(root, "repo");
  const worktrees = join(root, "worktrees");
  const configDir = join(root, "config");
  const dataDir = join(configDir, "data");
  const stateDir = join(root, "state");
  await mkdir(repo, { recursive: true });
  await mkdir(worktrees, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  return {
    root,
    repo,
    worktrees,
    configDir,
    dataDir,
    stateDir,
    credentialPath: join(dataDir, "runner-credential.json"),
    recordFile: join(stateDir, "impl-records.jsonl"),
    gateFile: join(stateDir, "impl-gate"),
  };
}

function parseImplRecord(line: string): ImplRecordEvent {
  const raw: unknown = JSON.parse(line);
  const at = field(raw, "at");
  const event = field(raw, "event");
  if (typeof at !== "number" || typeof event !== "string") {
    throw new Error(`malformed impl record line: ${line}`);
  }
  const issueId = optionalNullableString(field(raw, "issueId"));
  const runId = optionalNullableString(field(raw, "runId"));
  const workSessionId = optionalNullableString(field(raw, "workSessionId"));
  const dispatchAttemptId = optionalNullableString(field(raw, "dispatchAttemptId"));
  const cwd = optionalString(field(raw, "cwd"));
  const startBranch = optionalString(field(raw, "startBranch"));
  const startCommit = optionalString(field(raw, "startCommit"));
  const commitSha = optionalNullableString(field(raw, "commitSha"));
  const file = optionalNullableString(field(raw, "file"));
  const promptText = optionalString(field(raw, "text"));
  const feedback = optionalNullableString(field(raw, "feedback"));
  const reason = optionalString(field(raw, "reason"));
  return {
    at,
    event,
    ...(issueId === undefined ? {} : { issueId }),
    ...(runId === undefined ? {} : { runId }),
    ...(workSessionId === undefined ? {} : { workSessionId }),
    ...(dispatchAttemptId === undefined ? {} : { dispatchAttemptId }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(startBranch === undefined ? {} : { startBranch }),
    ...(startCommit === undefined ? {} : { startCommit }),
    ...(commitSha === undefined ? {} : { commitSha }),
    ...(file === undefined ? {} : { file }),
    ...(promptText === undefined ? {} : { text: promptText }),
    ...(feedback === undefined ? {} : { feedback }),
    ...(reason === undefined ? {} : { reason }),
  };
}

async function readImplRecords(recordFile: string): Promise<ImplRecordEvent[]> {
  let content: string;
  try {
    content = await readFile(recordFile, "utf8");
  } catch (error) {
    if (field(error, "code") === "ENOENT") return [];
    throw error;
  }
  return content
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map(parseImplRecord);
}

/**
 * Starts two enrolled production `orrery-runner` CLI processes bound to one
 * project with independent temporary Git checkouts (#439). Both advertise the
 * confined `review-e2e` harness and a separate deterministic `impl-e2e`
 * implementation harness. The primary checkout holds an unpushed feature
 * commit on a separate branch distinct from its current HEAD; the peer clone
 * lacks that commit completely and has no remote pointing back at primary.
 */
export async function startTwoRunnerReviewFixture(
  admin: APIRequestContext,
  baseUrl: string,
  options: TwoRunnerOptions = {},
): Promise<TwoRunnerReviewFixture> {
  const suffix = randomUUID().slice(0, 8);
  const workspaceName = options.workspaceName ?? `Two runners e2e ${suffix}`;
  const projectName = options.projectName ?? `Two runners repo ${suffix}`;
  const featureBranch = options.featureBranch ?? DEFAULT_FEATURE_BRANCH;
  const withChecks = options.checks === true;

  const cleanups: Array<() => Promise<void>> = [];
  try {
    const primaryRoot = await mkdtemp(join(tmpdir(), "orrery-e2e-runner-a-"));
    cleanups.push(() => rm(primaryRoot, { recursive: true, force: true }));
    const peerRoot = await mkdtemp(join(tmpdir(), "orrery-e2e-runner-b-"));
    cleanups.push(() => rm(peerRoot, { recursive: true, force: true }));

    const primaryDirs = await setupRunnerDirs(primaryRoot);
    const peerDirs = await setupRunnerDirs(peerRoot);

    // Build shared base commit in primary, clone into peer, detach origin so no
    // implicit fetch can ever bridge objects between checkouts.
    git(primaryDirs.repo, ["init", "-q", "-b", "main"]);
    git(primaryDirs.repo, ["config", "user.email", "runner-a@example.com"]);
    git(primaryDirs.repo, ["config", "user.name", "Runner A"]);
    await writeCheckScripts(primaryDirs.repo);
    git(primaryDirs.repo, ["add", "."]);
    git(primaryDirs.repo, ["commit", "-qm", "base"]);
    const baseCommit = git(primaryDirs.repo, ["rev-parse", "HEAD"]);

    git(peerRoot, ["clone", "-q", "--no-local", primaryDirs.repo, peerDirs.repo]);
    git(peerDirs.repo, ["remote", "remove", "origin"]);
    git(peerDirs.repo, ["config", "user.email", "runner-b@example.com"]);
    git(peerDirs.repo, ["config", "user.name", "Runner B"]);
    await writeFile(join(peerDirs.repo, "peer-local.txt"), "peer local commit\n");
    git(peerDirs.repo, ["add", "peer-local.txt"]);
    git(peerDirs.repo, ["commit", "-qm", "peer local"]);
    const peerHead = git(peerDirs.repo, ["rev-parse", "HEAD"]);

    // Put an unpushed feature commit on a separate branch only in primary, and
    // advance primary's checked-out main branch so HEAD differs from it.
    git(primaryDirs.repo, ["checkout", "-q", "-b", featureBranch]);
    await writeFile(join(primaryDirs.repo, "feature.txt"), "unpushed feature line\n");
    git(primaryDirs.repo, ["add", "feature.txt"]);
    git(primaryDirs.repo, ["commit", "-qm", "unpushed feature"]);
    const featureCommit = git(primaryDirs.repo, ["rev-parse", "HEAD"]);

    git(primaryDirs.repo, ["checkout", "-q", "main"]);
    await writeFile(join(primaryDirs.repo, "primary-main.txt"), "primary main line\n");
    git(primaryDirs.repo, ["add", "primary-main.txt"]);
    git(primaryDirs.repo, ["commit", "-qm", "primary main"]);
    const primaryHead = git(primaryDirs.repo, ["rev-parse", "HEAD"]);
    const primaryCurrentBranch = git(primaryDirs.repo, ["rev-parse", "--abbrev-ref", "HEAD"]);

    const workspace = await admin.post("/api/workspaces", { data: { name: workspaceName } });
    if (workspace.status() !== 201) {
      throw new Error(`workspace creation failed: ${workspace.status()} ${await workspace.text()}`);
    }
    const workspaceId = text(field(await workspace.json(), "id"), "workspace id");
    const project = await admin.post(`/api/workspaces/${workspaceId}/projects`, {
      data: { name: projectName },
    });
    if (project.status() !== 201) {
      throw new Error(`project creation failed: ${project.status()} ${await project.text()}`);
    }
    const projectId = text(field(await project.json(), "id"), "project id");

    const createManagedRunner = async (
      role: "primary" | "peer",
      dirs: Awaited<ReturnType<typeof setupRunnerDirs>>,
      runnerOptions: {
        readonly hostDisplayName?: string;
        readonly runnerName?: string;
        readonly autoClaim?: AutoClaimConfig | undefined;
      },
    ): Promise<ManagedRunnerHandle> => {
      const agentName = `${role}-agent-${suffix}`;
      const agent = await admin.post("/api/agents", { data: { name: agentName } });
      if (agent.status() !== 201) {
        throw new Error(`agent creation failed: ${agent.status()} ${await agent.text()}`);
      }
      const agentId = text(field(await agent.json(), "id"), "agent id");
      const hostDisplayName = runnerOptions.hostDisplayName ?? `e2e-${role}-host-${suffix}`;
      const { hostId, credential } = await enrollHost(admin, hostDisplayName);
      cleanups.unshift(() => revokeHostBestEffort(admin, hostId));
      await writeFile(
        dirs.credentialPath,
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
        join(dirs.configDir, "harnesses.json"),
        JSON.stringify({
          harnesses: [
            {
              id: HARNESS_ID,
              displayName: HARNESS_DISPLAY_NAME,
              command: process.execPath,
              args: [STUB_ACP],
              review: { integration: "tool-only", readOnlyPaths: [STUB_ACP] },
            },
            {
              id: IMPL_HARNESS_ID,
              displayName: IMPL_HARNESS_DISPLAY_NAME,
              command: process.execPath,
              args: [IMPL_ACP, "--record-file", dirs.recordFile, "--gate-file", dirs.gateFile],
            },
          ],
        }),
      );
      if (withChecks) await writeChecksConfig(dirs.configDir);

      const runnerName = runnerOptions.runnerName ?? `e2e-${role}-runner-${suffix}`;
      let currentAutoClaim = runnerOptions.autoClaim;
      let currentProcess = await spawnRunnerProcess({
        baseUrl,
        workspaceId,
        projectId,
        agentId,
        repo: dirs.repo,
        worktrees: dirs.worktrees,
        configDir: dirs.configDir,
        stateDir: dirs.stateDir,
        runnerName,
        harnessId: IMPL_HARNESS_ID,
        autoClaim: currentAutoClaim,
      });
      cleanups.unshift(() => currentProcess.stop());
      const runnerId = currentProcess.runnerId;
      const catalog = await waitForOnlineCatalog(admin, workspaceId, currentProcess, {
        withChecks,
        requireImplHarness: true,
      });

      const stopCurrent = async (): Promise<void> => {
        await currentProcess.stop();
      };
      const startSameEnrollment = async (overrides?: {
        autoClaim?: AutoClaimConfig | undefined;
      }): Promise<void> => {
        // Never overwrite a live child handle outside `cleanups`.
        await stopCurrent();
        if (overrides !== undefined && "autoClaim" in overrides) {
          currentAutoClaim = overrides.autoClaim;
        }
        currentProcess = await spawnRunnerProcess({
          baseUrl,
          workspaceId,
          projectId,
          agentId,
          repo: dirs.repo,
          worktrees: dirs.worktrees,
          configDir: dirs.configDir,
          stateDir: dirs.stateDir,
          runnerName,
          harnessId: IMPL_HARNESS_ID,
          autoClaim: currentAutoClaim,
        });
        if (currentProcess.runnerId !== runnerId) {
          throw new Error(
            `restarted ${role} runner changed id from ${runnerId} to ${currentProcess.runnerId}`,
          );
        }
        await waitForOnlineCatalog(admin, workspaceId, currentProcess, {
          withChecks,
          requireImplHarness: true,
        });
      };

      return {
        runnerId,
        runnerName,
        hostId,
        hostDisplayName,
        agentId,
        agentName,
        root: dirs.root,
        repo: dirs.repo,
        worktrees: dirs.worktrees,
        configDir: dirs.configDir,
        dataDir: dirs.dataDir,
        stateDir: dirs.stateDir,
        credentialPath: dirs.credentialPath,
        recordFile: dirs.recordFile,
        gateFile: dirs.gateFile,
        harnessId: HARNESS_ID,
        harnessDisplayName: catalog.harnessDisplayName,
        implHarnessId: IMPL_HARNESS_ID,
        implHarnessDisplayName: catalog.implHarnessDisplayName,
        implModelId: catalog.implModelId,
        implModelLabel: catalog.implModelLabel,
        currentBranch: () => git(dirs.repo, ["rev-parse", "--abbrev-ref", "HEAD"]),
        headCommit: () => git(dirs.repo, ["rev-parse", "HEAD"]),
        hasCommit: (sha: string) => tryHasCommit(dirs.repo, sha),
        git: (args: readonly string[]) => git(dirs.repo, args),
        records: () => readImplRecords(dirs.recordFile),
        async pausePickup() {
          if (childExited(currentProcess.child)) return;
          const fleet = await admin.get(`/api/workspaces/${workspaceId}/runners`);
          if (fleet.status() === 200) {
            const body: unknown = await fleet.json();
            const runners = list(field(body, "hosts")).flatMap((host) =>
              list(field(host, "runners")),
            );
            const found = runners.find((entry) => field(entry, "id") === runnerId);
            if (field(found, "presence") === "busy") {
              throw new Error(
                `cannot pausePickup on ${role} runner ${runnerId} while presence is busy; wait until idle first`,
              );
            }
          }
          await stopCurrent();
        },
        resumePickup: startSameEnrollment,
        async holdExecution() {
          await writeFile(dirs.gateFile, "held\n", "utf8");
        },
        async releaseExecution() {
          await rm(dirs.gateFile, { force: true });
        },
        async restart(overrides) {
          await startSameEnrollment(overrides);
        },
        stop: stopCurrent,
        async cleanup() {
          await stopCurrent();
          await revokeHostBestEffort(admin, hostId);
          await rm(dirs.gateFile, { force: true }).catch(() => {});
          await rm(dirs.root, { recursive: true, force: true });
        },
      };
    };

    const primary = await createManagedRunner("primary", primaryDirs, options.primary ?? {});
    const peer = await createManagedRunner("peer", peerDirs, options.peer ?? {});

    return {
      workspaceId,
      workspaceName,
      projectId,
      projectName,
      baseCommit,
      featureBranch,
      featureCommit,
      primaryCurrentBranch,
      primaryHead,
      peerHead,
      primary,
      peer,
      async stop() {
        const results = await Promise.allSettled([primary.stop(), peer.stop()]);
        const failure = results.find((item) => item.status === "rejected");
        if (failure !== undefined) throw failure.reason;
      },
      async cleanup() {
        const results = await Promise.allSettled([primary.cleanup(), peer.cleanup()]);
        const failure = results.find((item) => item.status === "rejected");
        if (failure !== undefined) throw failure.reason;
      },
    };
  } catch (error) {
    for (const run of cleanups) {
      await run().catch(() => {});
    }
    throw error;
  }
}
