/**
 * The live Runner fixture (#198, extended for the #401 review slices in #402).
 *
 * It boots a real Orrery server on Postgres, prepares disposable git
 * checkouts, enrolls real Runner hosts through the device-code flow, and
 * spawns the production `orrery-runner start` process with the deterministic
 * ACP stub. Tests observe HTTP responses, database rows and the stub's marker
 * file instead of reaching into Runner internals.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { eq } from "drizzle-orm";
import { humans } from "../../db/schema.ts";
import { loadConfig } from "../../platform/config.ts";
import { createDb, type Database } from "../../platform/db.ts";
import { createApp } from "../../platform/http.ts";
import { createLogger } from "../../platform/log.ts";
import { migrate } from "../../platform/migrate.ts";
import { createFeatures } from "../index.ts";
import type { Feature } from "../../platform/feature.ts";
import type { ReviewMode } from "@orrery/contract";
import type { RunnersFeature } from "./index.ts";
import type { SessionsFeature } from "../work-sessions/index.ts";

const BOOTSTRAP_SECRET = "live-runner-bootstrap-secret-1234567890";
const ADMIN_EMAIL = "live-runner@example.com";
const ADMIN_PASSWORD = "live-runner-password";
const RUNNER_MAIN = fileURLToPath(new URL("../../../../runner/src/main.ts", import.meta.url));
const STUB_ACP = fileURLToPath(new URL("../../../../runner/src/stub-acp.ts", import.meta.url));
export const STUB_ACP_PATH = STUB_ACP;
const MIGRATIONS = fileURLToPath(new URL("../../../../../db/migrations", import.meta.url));

export const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
export const str = (value: unknown): string => (typeof value === "string" ? value : "");
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : undefined;

/** Poll `load` until it returns a value, or fail after `timeoutMs`. */
export async function until<T>(load: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await load();
    if (value !== undefined) return value;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  throw new Error("condition was not met before the timeout");
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") {
        reject(new Error("no port"));
        return;
      }
      probe.close(() => {
        resolve(address.port);
      });
    });
  });
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

export interface GitResult {
  status: number;
  stdout: string;
  stderr: string;
}

/** One checkout a Runner can bind to; separate clones have separate objects. */
export interface LiveCheckout {
  readonly name: string;
  readonly repo: string;
  readonly worktrees: string;
  readonly fingerprint: string;
}

export function runGit(target: string | LiveCheckout, args: readonly string[]): GitResult {
  const cwd = typeof target === "string" ? target : target.repo;
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

function requireGit(target: string | LiveCheckout, args: readonly string[]): void {
  const result = runGit(target, args);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
}

export function headCommit(checkout: LiveCheckout): string {
  const result = runGit(checkout, ["rev-parse", "HEAD"]);
  if (result.status !== 0) throw new Error(`cannot read HEAD: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

/** Whether this checkout physically contains the object (no network, no fetch). */
export function hasCommit(checkout: LiveCheckout, sha: string): boolean {
  return runGit(checkout, ["cat-file", "-e", `${sha}^{commit}`]).status === 0;
}

/** A host enrolled through the real device-code flow. */
export interface LiveEnrollment {
  readonly displayName: string;
  readonly configDir: string;
  /** `0600` credential at the ADR-0014 data path under the config directory. */
  readonly credentialPath: string;
  readonly credential: string;
  readonly hostId: string;
  readonly humanId: string;
}

export interface LiveApiOptions {
  method?: string;
  body?: unknown;
  cookie?: string;
  token?: string;
}

export interface LiveApiResponse {
  status: number;
  body: unknown;
}

export interface StartLiveRunnerOptions {
  checkout: LiveCheckout;
  enrollment: LiveEnrollment;
  /** Runner display name; unique per project so waits can identify the row. */
  name: string;
  // Timings below default to values tuned for live supervision assertions.
  concurrency?: number;
  heartbeatMs?: number;
  leaseRenewMs?: number;
  cancelGraceMs?: number;
  sleepMs?: number;
  marker?: string;
  modeFile?: string;
  env?: Readonly<Record<string, string>>;
  /** Explicit `--harness` selection; otherwise the stub ACP override is used. */
  harness?: string;
  /** harnesses.json contents written into the enrollment config dir before start. */
  harnesses?: unknown;
  /** Serving instance this runner connects to; defaults to the world's primary instance. */
  instance?: LiveServerInstance;
}

/**
 * One `orrery-runner start` child. It records the ACP stub's marker events and
 * can be stopped and started again on the same enrollment for restart tests.
 */
export class LiveRunnerProcess {
  readonly checkout: LiveCheckout;
  readonly enrollment: LiveEnrollment;
  readonly name: string;
  readonly marker: string;
  readonly modeFile: string;
  readonly child: ChildProcess;
  output = "";
  runnerId = "";
  private readonly world: LiveRunnerWorld;
  private readonly instance: LiveServerInstance;

  constructor(world: LiveRunnerWorld, options: StartLiveRunnerOptions) {
    this.world = world;
    this.instance = options.instance ?? world.primary;
    this.checkout = options.checkout;
    this.enrollment = options.enrollment;
    this.name = options.name;
    this.marker = options.marker ?? join(world.root, `acp-${options.name}.jsonl`);
    this.modeFile = options.modeFile ?? join(world.root, `acp-mode-${options.name}.txt`);
    const serverUrl = this.instance.baseUrl;
    const args = [
      RUNNER_MAIN,
      "start",
      "--server",
      serverUrl,
      "--workspace",
      world.workspaceId,
      "--project",
      world.projectId,
      "--agent",
      world.agentId,
      "--repo",
      options.checkout.repo,
      "--name",
      options.name,
      "--concurrency",
      String(options.concurrency ?? 1),
      "--heartbeat-ms",
      String(options.heartbeatMs ?? 100),
      "--lease-renew-ms",
      String(options.leaseRenewMs ?? 40),
      "--cancel-grace-ms",
      String(options.cancelGraceMs ?? 500),
      ...(options.harness === undefined
        ? ["--acp-command", process.execPath, "--acp-arg", STUB_ACP]
        : ["--harness", options.harness]),
      "--worktree-root",
      options.checkout.worktrees,
    ];
    // The parent test process may carry an operator's Runner environment. Keep
    // each child on this world's origin and inside its own XDG directories so
    // two checkouts never share a credential, lock or cache.
    const inherited = { ...process.env };
    delete inherited.ORRERY_URL;
    delete inherited.ORRERY_RUNNER_DATA_DIR;
    delete inherited.ORRERY_RUNNER_STATE_DIR;
    delete inherited.ORRERY_RUNNER_CACHE_DIR;
    this.child = spawn(process.execPath, args, {
      env: {
        ...inherited,
        ORRERY_URL: serverUrl,
        ORRERY_RUNNER_CONFIG_DIR: options.enrollment.configDir,
        STUB_ACP_MODE_FILE: this.modeFile,
        STUB_ACP_MARKER: this.marker,
        STUB_ACP_SLEEP_MS: String(options.sleepMs ?? 220),
        ...options.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.child.stdout?.setEncoding("utf8");
    this.child.stderr?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => {
      this.output += chunk;
    });
    this.child.stderr?.on("data", (chunk: string) => {
      this.output += chunk;
    });
  }

  /** Wait until this process re-registers and the server derives it as online. */
  async ready(timeoutMs = 20_000): Promise<void> {
    const registered = await until(async () => {
      if (this.hasExited()) {
        throw new Error(
          `runner process exited with code ${this.exitDescription()}\n${this.output}`,
        );
      }
      // The CLI prints this after `POST /api/runners/register` commits, so a
      // restart never mistakes the previous process's still-fresh row for the
      // new one.
      return /Runner (\S+) registered/.exec(this.output)?.[1];
    }, timeoutMs).catch((error: unknown) => {
      throw new Error(`Runner '${this.name}' never registered; output:\n${this.output}`, {
        cause: error,
      });
    });
    this.runnerId = registered;
    try {
      await this.awaitOnline(timeoutMs);
    } catch (error) {
      throw new Error(`Runner '${this.name}' never became online; output:\n${this.output}`, {
        cause: error,
      });
    }
    // The server stores only an opaque fingerprint; the raw path never leaves.
    if (this.output.includes(this.checkout.repo)) {
      throw new Error("runner leaked the local repo path");
    }
  }

  /** Wait until the server still derives this Runner as online with a free slot. */
  async waitOnline(timeoutMs = 15_000): Promise<void> {
    await this.awaitOnline(timeoutMs);
  }

  private async awaitOnline(timeoutMs: number): Promise<void> {
    await until(async () => {
      if (this.hasExited()) {
        throw new Error(
          `runner process exited with code ${this.exitDescription()}\n${this.output}`,
        );
      }
      const found = (await this.world.fleet(this.instance)).find(
        (item) => str(field(item, "id")) === this.runnerId,
      );
      return str(field(found, "presence")) === "online" &&
        Number(field(found, "activeSlotCount")) === 0
        ? true
        : undefined;
    }, timeoutMs);
  }

  /** True for a normal exit or a signal death; `exitCode` is null for the latter. */
  private hasExited(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  private exitDescription(): string {
    if (this.child.exitCode !== null) return String(this.child.exitCode);
    return this.child.signalCode === null ? "unknown" : `signal ${this.child.signalCode}`;
  }

  /** SIGTERM, then SIGKILL if the process outlives its grace period. */
  async stop(timeoutMs = 10_000): Promise<void> {
    if (this.hasExited()) return;
    this.child.kill("SIGTERM");
    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        resolve(false);
      }, timeoutMs);
      timer.unref();
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (!exited) {
      this.child.kill("SIGKILL");
      await new Promise<void>((resolve) => {
        if (this.hasExited()) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 2_000);
        timer.unref();
        this.child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async setMode(mode: string): Promise<void> {
    await writeFile(this.modeFile, mode);
  }

  async markerEvents(): Promise<Array<Record<string, unknown>>> {
    // Catalog probes (issue #240) run the same stub; their records carry
    // `probe: true` and never count as dispatch-supervision activity.
    try {
      return (await readFile(this.marker, "utf8"))
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line): Record<string, unknown> => {
          const parsed: unknown = JSON.parse(line);
          return recordOf(parsed) ?? {};
        })
        .filter((item) => item.probe !== true);
    } catch {
      return [];
    }
  }

  /** The published catalog entry for `id`; the explicit override is `custom`. */
  async catalogEntry(id = "custom", timeoutMs = 20_000): Promise<Record<string, unknown>> {
    try {
      return await until(async () => {
        const found = (await this.world.fleet(this.instance)).find(
          (item) => str(field(item, "id")) === this.runnerId,
        );
        const catalog = recordOf(field(found, "harnessCatalog"));
        const entry = list(catalog?.harnesses).find((item) => str(field(item, "id")) === id);
        return entry === undefined ? undefined : (recordOf(entry) ?? {});
      }, timeoutMs);
    } catch (error) {
      throw new Error(`catalog entry '${id}' never appeared; runner output:\n${this.output}`, {
        cause: error,
      });
    }
  }
}

/** One pinned Review attempt opened by the integration fixture. */
export interface LiveReviewAttempt {
  readonly dispatchId: string;
  readonly dispatchAttemptId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly reviewerToken: string;
  readonly supervisorToken: string;
  readonly reviewVisitId: string;
  readonly requirementsRevisionId: string;
  readonly discussionCutoffAt: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mode: ReviewMode;
  readonly checkIds: string[];
  readonly catalogRevision: string | null;
}

export interface LivePendingReviewAttempt {
  readonly dispatchId: string;
  readonly dispatchAttemptId: string;
  readonly reviewVisitId: string;
  readonly requirementsRevisionId: string;
  readonly discussionCutoffAt: string;
  readonly baseSha: string;
  readonly headSha: string;
}

/** Rollout gates passed through `loadConfig` for one serving instance. */
export interface LiveRolloutPolicy {
  /** Open the production review rollout gate (`ORRERY_REVIEW_INSPECTION`). */
  readonly reviewInspection: boolean;
  /** Open the separate verification rollout gate (`ORRERY_REVIEW_VERIFICATION`). */
  readonly reviewVerification: boolean;
  /** Open the send-back & re-dispatch rollout gate (`ORRERY_SEND_BACK_REDISPATCH`). */
  readonly sendBackRedispatch: boolean;
}

export interface LiveServerInstanceOptions {
  readonly name: string;
  readonly databaseUrl: string;
  readonly storageDir: string;
  readonly policy: LiveRolloutPolicy;
  readonly integrationReviewAttempts: boolean;
}

interface ActiveInstance {
  readonly database: Database;
  readonly features: Feature[];
  readonly server: ReturnType<typeof serve>;
}

/**
 * One real Orrery HTTP server process over a shared Postgres database.
 * Each instance holds its own DB pool, feature graph, listener and rollout
 * policy, and keeps its bound port stable across `stop()` and `restart()`.
 * No production bypass exists for `ORRERY_SEND_BACK_REDISPATCH`; policy
 * toggles always flow through `loadConfig`.
 */
export class LiveServerInstance {
  readonly name: string;
  readonly port: number;
  readonly baseUrl: string;
  private readonly databaseUrl: string;
  private readonly storageDir: string;
  private readonly integrationReviewAttempts: boolean;
  private currentPolicy: LiveRolloutPolicy;
  private active: ActiveInstance | undefined;

  private constructor(port: number, options: LiveServerInstanceOptions) {
    this.name = options.name;
    this.port = port;
    this.baseUrl = `http://127.0.0.1:${String(port)}`;
    this.databaseUrl = options.databaseUrl;
    this.storageDir = options.storageDir;
    this.integrationReviewAttempts = options.integrationReviewAttempts;
    this.currentPolicy = { ...options.policy };
  }

  static async start(options: LiveServerInstanceOptions): Promise<LiveServerInstance> {
    const port = await freePort();
    const instance = new LiveServerInstance(port, options);
    await instance.boot(options.policy);
    return instance;
  }

  get running(): boolean {
    return this.active !== undefined;
  }

  get policy(): LiveRolloutPolicy {
    return { ...this.currentPolicy };
  }

  get database(): Database {
    if (this.active === undefined) {
      throw new Error(`server instance '${this.name}' is stopped`);
    }
    return this.active.database;
  }

  get features(): Feature[] {
    if (this.active === undefined) {
      throw new Error(`server instance '${this.name}' is stopped`);
    }
    return this.active.features;
  }

  private async boot(policy: LiveRolloutPolicy): Promise<void> {
    let database: Database | undefined;
    let features: Feature[] | undefined;
    let server: ReturnType<typeof serve> | undefined;
    try {
      const config = loadConfig({
        DATABASE_URL: this.databaseUrl,
        PUBLIC_URL: this.baseUrl,
        BOOTSTRAP_SECRET,
        LOG_LEVEL: "error",
        // Keep local object storage out of the repository checkout.
        ORRERY_DATA_DIR: this.storageDir,
        ...(policy.reviewInspection ? { ORRERY_REVIEW_INSPECTION: "true" } : {}),
        ...(policy.reviewVerification ? { ORRERY_REVIEW_VERIFICATION: "true" } : {}),
        ...(policy.sendBackRedispatch ? { ORRERY_SEND_BACK_REDISPATCH: "true" } : {}),
      });
      database = createDb(config.DATABASE_URL);
      await migrate(database.sql, MIGRATIONS);
      const log = createLogger("error");
      features = createFeatures(database, config, log, undefined, {
        integrationReviewAttempts: this.integrationReviewAttempts,
      });
      const app = createApp({ features, publicUrl: this.baseUrl, log });
      server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
        const started = serve({ fetch: app.fetch, port: this.port, hostname: "127.0.0.1" }, () => {
          started.off("error", reject);
          resolve(started);
        });
        started.once("error", reject);
      });
      this.active = { database, features, server };
      await until(async () => {
        try {
          return (await fetch(`${this.baseUrl}/healthz`)).status === 200 ? true : undefined;
        } catch {
          return undefined;
        }
      });
      this.currentPolicy = { ...policy };
    } catch (error) {
      this.active = undefined;
      if (server !== undefined) {
        await closeHttpServer(server).catch(() => {});
      }
      if (features !== undefined) {
        await stopFeatures(features).catch(() => {});
      }
      await database?.sql.end({ timeout: 5 }).catch(() => {});
      throw error;
    }
  }

  /** Stop listening, close feature hooks (e.g. LISTEN notifiers) and drain the DB pool. */
  async stop(): Promise<void> {
    const active = this.active;
    if (active === undefined) return;
    this.active = undefined;
    let firstError: unknown = undefined;
    let hasError = false;
    const capture = (error: unknown) => {
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
    };
    try {
      await closeHttpServer(active.server);
    } catch (error) {
      capture(error);
    }
    try {
      await stopFeatures(active.features);
    } catch (error) {
      capture(error);
    }
    try {
      await active.database.sql.end({ timeout: 5 });
    } catch (error) {
      capture(error);
    }
    if (hasError) throw firstError;
  }

  /** Stop (if running), optionally update rollout policy, and restart on the same port. */
  async restart(policyOverrides?: Partial<LiveRolloutPolicy>): Promise<void> {
    await this.stop();
    const nextPolicy: LiveRolloutPolicy =
      policyOverrides === undefined
        ? this.currentPolicy
        : { ...this.currentPolicy, ...policyOverrides };
    await this.boot(nextPolicy);
  }

  async api(path: string, options: LiveApiOptions = {}): Promise<LiveApiResponse> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: options.method ?? "GET",
      headers: {
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
        ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const body: unknown = await response.json().catch(() => ({}));
    return { status: response.status, body };
  }

  async health(path: "/healthz" | "/readyz" = "/healthz"): Promise<LiveApiResponse> {
    return await this.api(path);
  }

  async fleet(workspaceId: string, cookie: string): Promise<Array<Record<string, unknown>>> {
    const response = await this.api(`/api/workspaces/${workspaceId}/runners`, { cookie });
    if (response.status !== 200) {
      throw new Error(`fleet read failed (${response.status}): ${JSON.stringify(response.body)}`);
    }
    return list(field(response.body, "hosts")).flatMap((host) =>
      list(field(host, "runners")).map((runner) => recordOf(runner) ?? {}),
    );
  }
}

async function stopFeatures(features: readonly Feature[]): Promise<void> {
  let firstError: unknown = undefined;
  let hasError = false;
  for (const feature of features) {
    try {
      await feature.stop?.();
    } catch (error) {
      if (!hasError) {
        hasError = true;
        firstError = error;
      }
    }
  }
  if (hasError) throw firstError;
}

export async function closeHttpServer(server: {
  close(callback: () => void): unknown;
  closeAllConnections?: () => void;
}): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections?.();
  });
}

/**
 * A disposable Orrery installation plus the checkouts and enrollments bound to
 * it. Every test file owns one; `close()` stops child runners, all serving
 * instances, Postgres and the temporary directory.
 */
export interface LiveRunnerWorldOptions {
  /** Open the production review rollout gate (ORRERY_REVIEW_INSPECTION). */
  reviewInspection?: boolean;
  /** Open the separate verification rollout gate (ORRERY_REVIEW_VERIFICATION). */
  reviewVerification?: boolean;
  /** Open the send-back & re-dispatch rollout gate (ORRERY_SEND_BACK_REDISPATCH). */
  sendBackRedispatch?: boolean;
  /** Enable legacy private fixture seeds (#408). Defaults to true. */
  integrationReviewAttempts?: boolean;
}

export class LiveRunnerWorld {
  readonly root: string;
  readonly primary: LiveServerInstance;
  cookie = "";
  adminHumanId = "";
  workspaceId = "";
  projectId = "";
  agentId = "";
  private readonly pg: StartedPostgreSqlContainer;
  private readonly instances: LiveServerInstance[];
  private readonly basePolicy: LiveRolloutPolicy;
  private readonly integrationReviewAttempts: boolean;
  private readonly checkouts = new Map<string, LiveCheckout>();
  private readonly processes: LiveRunnerProcess[] = [];

  private constructor(
    root: string,
    pg: StartedPostgreSqlContainer,
    primary: LiveServerInstance,
    basePolicy: LiveRolloutPolicy,
    integrationReviewAttempts: boolean,
  ) {
    this.root = root;
    this.pg = pg;
    this.primary = primary;
    this.instances = [primary];
    this.basePolicy = basePolicy;
    this.integrationReviewAttempts = integrationReviewAttempts;
  }

  get baseUrl(): string {
    return this.primary.baseUrl;
  }

  get database(): Database {
    return this.primary.database;
  }

  private get features(): Feature[] {
    return this.primary.features;
  }

  static async start(options: LiveRunnerWorldOptions = {}): Promise<LiveRunnerWorld> {
    const root = await mkdtemp(join(tmpdir(), "orrery-live-runner-"));
    let pg: StartedPostgreSqlContainer | undefined;
    let primary: LiveServerInstance | undefined;
    try {
      pg = await new PostgreSqlContainer("postgres:18").start();
      const basePolicy: LiveRolloutPolicy = {
        reviewInspection: options.reviewInspection ?? false,
        reviewVerification: options.reviewVerification ?? false,
        sendBackRedispatch: options.sendBackRedispatch ?? false,
      };
      primary = await LiveServerInstance.start({
        name: "primary",
        databaseUrl: pg.getConnectionUri(),
        storageDir: join(root, "data"),
        policy: basePolicy,
        integrationReviewAttempts: options.integrationReviewAttempts ?? true,
      });
      const world = new LiveRunnerWorld(
        root,
        pg,
        primary,
        basePolicy,
        options.integrationReviewAttempts ?? true,
      );
      await world.bootstrap();
      return world;
    } catch (error) {
      // A half-started world must not leak a container, server, pool or temp
      // directory when `beforeAll` fails before a world is returned.
      await primary?.stop().catch(() => {});
      await pg?.stop().catch(() => {});
      await rm(root, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  /**
   * Start an additional serving instance backed by the same Postgres database
   * and object-storage directory, with an independent rollout policy and port.
   */
  async startInstance(
    name: string,
    policyOverrides?: Partial<LiveRolloutPolicy>,
  ): Promise<LiveServerInstance> {
    const instance = await LiveServerInstance.start({
      name,
      databaseUrl: this.pg.getConnectionUri(),
      storageDir: join(this.root, "data"),
      policy: { ...this.basePolicy, ...policyOverrides },
      integrationReviewAttempts: this.integrationReviewAttempts,
    });
    this.instances.push(instance);
    return instance;
  }

  private async bootstrap(): Promise<void> {
    const setup = await this.api("/api/setup/admin", {
      method: "POST",
      body: { secret: BOOTSTRAP_SECRET, email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    if (setup.status !== 201) throw new Error(`bootstrap failed: ${setup.status}`);
    const [admin] = await this.database.db
      .select()
      .from(humans)
      .where(eq(humans.email, ADMIN_EMAIL));
    if (admin === undefined) throw new Error("bootstrap admin not found");
    this.adminHumanId = admin.id;

    const login = await fetch(`${this.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
    });
    const cookie = login.headers
      .getSetCookie()
      .find((candidate) => candidate.startsWith("orrery_session="))
      ?.split(";")[0];
    if (cookie === undefined) throw new Error("no admin cookie");
    this.cookie = cookie;

    const workspaces = await this.api("/api/workspaces", { cookie: this.cookie });
    const personal = list(workspaces.body).find((item) => field(item, "kind") === "personal");
    this.workspaceId = str(field(personal, "id"));
    if (this.workspaceId === "") throw new Error("no personal workspace");

    const project = await this.api(`/api/workspaces/${this.workspaceId}/projects`, {
      method: "POST",
      cookie: this.cookie,
      body: { name: "Live runner", key: `LIVE${randomBytes(3).toString("hex").toUpperCase()}` },
    });
    if (project.status !== 201) throw new Error(`project creation failed: ${project.status}`);
    this.projectId = str(field(project.body, "id"));

    const agent = await this.api("/api/agents", {
      method: "POST",
      cookie: this.cookie,
      body: { name: `live-agent-${randomBytes(4).toString("hex")}` },
    });
    if (agent.status !== 201) throw new Error(`agent creation failed: ${agent.status}`);
    this.agentId = str(field(agent.body, "id"));
  }

  async api(path: string, options: LiveApiOptions = {}): Promise<LiveApiResponse> {
    return await this.primary.api(path, options);
  }

  /** Every Runner row the Fleet exposes for this workspace. */
  async fleet(
    instance: LiveServerInstance = this.primary,
  ): Promise<Array<Record<string, unknown>>> {
    return await instance.fleet(this.workspaceId, this.cookie);
  }

  /** Create an independent git repository checkout with an initial commit. */
  async checkout(name: string): Promise<LiveCheckout> {
    const existing = this.checkouts.get(name);
    if (existing !== undefined) return existing;
    const repo = join(this.root, `checkout-${name}`);
    const worktrees = join(this.root, `worktrees-${name}`);
    await mkdir(repo, { recursive: true });
    await mkdir(worktrees, { recursive: true });
    requireGit(repo, ["init", "-q"]);
    requireGit(repo, ["config", "user.email", "runner@example.com"]);
    requireGit(repo, ["config", "user.name", "Live Runner"]);
    await writeFile(join(repo, "README.md"), "initial\n");
    requireGit(repo, ["add", "."]);
    requireGit(repo, ["commit", "-qm", "initial"]);
    return this.rememberCheckout(name, repo, worktrees);
  }

  /**
   * Clone an existing checkout without local hardlinks, so objects created in
   * the source afterwards are genuinely absent here, like a peer machine that
   * has not fetched them yet.
   */
  async cloneCheckout(name: string, source: LiveCheckout): Promise<LiveCheckout> {
    const existing = this.checkouts.get(name);
    if (existing !== undefined) return existing;
    const repo = join(this.root, `checkout-${name}`);
    const worktrees = join(this.root, `worktrees-${name}`);
    const cloned = spawnSync("git", ["clone", "--no-local", "-q", source.repo, repo], {
      encoding: "utf8",
    });
    if (cloned.status !== 0) {
      throw new Error(
        `git clone failed: ${cloned.stderr.trim() || String(cloned.error ?? "unknown error")}`,
      );
    }
    await mkdir(worktrees, { recursive: true });
    requireGit(repo, ["config", "user.email", "runner@example.com"]);
    requireGit(repo, ["config", "user.name", "Live Runner"]);
    return this.rememberCheckout(name, repo, worktrees);
  }

  private rememberCheckout(name: string, repo: string, worktrees: string): LiveCheckout {
    const checkout: LiveCheckout = {
      name,
      repo,
      worktrees,
      fingerprint: sha256(realpathSync(repo)),
    };
    this.checkouts.set(name, checkout);
    return checkout;
  }

  /** Commit one file in a checkout and return the new HEAD. */
  async commit(
    checkout: LiveCheckout,
    file: string,
    content: string,
    message = `update ${file}`,
  ): Promise<string> {
    await writeFile(join(checkout.repo, file), content);
    requireGit(checkout, ["add", file]);
    requireGit(checkout, ["commit", "-qm", message]);
    return headCommit(checkout);
  }

  /** Enroll a real Runner host through the device-code flow. */
  async enroll(
    displayName: string,
    options: { cookie?: string; humanId?: string; instance?: LiveServerInstance } = {},
  ): Promise<LiveEnrollment> {
    const instance = options.instance ?? this.primary;
    const configDir = join(this.root, `config-${displayName}`);
    const dataDir = join(configDir, "data");
    await mkdir(dataDir, { recursive: true });
    const verifier = randomBytes(32).toString("hex");
    const created = await instance.api("/api/runners/device-codes", {
      method: "POST",
      body: {
        hostDisplayName: displayName,
        platform: "linux-x64",
        verifierHash: sha256(verifier),
      },
    });
    if (created.status !== 201) {
      throw new Error(`device code creation failed: ${created.status}`);
    }
    const deviceCode = str(field(created.body, "deviceCode"));
    const userCode = str(field(created.body, "userCode"));
    const approved = await instance.api(
      `/api/runners/device-codes/${encodeURIComponent(userCode)}/approve`,
      { method: "POST", cookie: options.cookie ?? this.cookie },
    );
    if (approved.status !== 200) throw new Error(`device code approval failed: ${approved.status}`);
    const exchanged = await instance.api("/api/runners/device-codes/token", {
      method: "POST",
      body: { deviceCode, verifier },
    });
    if (exchanged.status !== 200) {
      throw new Error(`device code exchange failed: ${exchanged.status}`);
    }
    const credential = str(field(exchanged.body, "credential"));
    const hostId = str(field(exchanged.body, "hostId"));
    // ADR-0014: with ORRERY_RUNNER_CONFIG_DIR set and no explicit data-dir
    // override, Runner data (including the credential) lives in <config>/data.
    const credentialPath = join(dataDir, "runner-credential.json");
    await writeFile(
      credentialPath,
      JSON.stringify({
        server: instance.baseUrl,
        hostId,
        credential,
        displayName,
        platform: "linux-x64",
      }),
      { mode: 0o600 },
    );
    return {
      displayName,
      configDir,
      credentialPath,
      credential,
      hostId,
      humanId: options.humanId ?? this.adminHumanId,
    };
  }

  /** Spawn the production Runner CLI bound to one checkout and enrollment. */
  async startRunner(options: StartLiveRunnerOptions): Promise<LiveRunnerProcess> {
    const modeFile = options.modeFile ?? join(this.root, `acp-mode-${options.name}.txt`);
    await writeFile(modeFile, "normal");
    if (options.harnesses !== undefined) {
      await writeFile(
        join(options.enrollment.configDir, "harnesses.json"),
        JSON.stringify(options.harnesses),
      );
    }
    const runner = new LiveRunnerProcess(this, { ...options, modeFile });
    this.processes.push(runner);
    await runner.ready();
    return runner;
  }

  async createIssue(title: string): Promise<string> {
    const issue = await this.api(`/api/projects/${this.projectId}/issues`, {
      method: "POST",
      cookie: this.cookie,
      body: { title },
    });
    if (issue.status !== 201) {
      throw new Error(`issue creation failed (${issue.status}): ${JSON.stringify(issue.body)}`);
    }
    return str(field(issue.body, "id"));
  }

  async dispatch(
    issueId: string,
    runnerId: string,
    options: { prompt?: string; harness?: string; model?: string; effort?: string } = {},
  ): Promise<string> {
    const response = await this.api(`/api/issues/${issueId}/dispatches`, {
      method: "POST",
      cookie: this.cookie,
      body: { runnerId, ...options },
    });
    if (response.status !== 201) {
      throw new Error(
        `dispatch creation failed (${response.status}): ${JSON.stringify(response.body)}`,
      );
    }
    return str(field(response.body, "id"));
  }

  /** Register a Runner for a workspace/project through the real route. */
  async registerRunner(
    credential: string,
    options: {
      agentId?: string;
      capabilities?: string[];
      workspaceId?: string;
      projectId?: string;
    } = {},
  ): Promise<string> {
    const response = await this.api("/api/runners/register", {
      method: "POST",
      token: credential,
      body: {
        workspaceId: options.workspaceId ?? this.workspaceId,
        projectId: options.projectId ?? this.projectId,
        agentId: options.agentId ?? this.agentId,
        repoFingerprint: sha256("live-runner-fixture"),
        capabilities: options.capabilities ?? [],
      },
    });
    if (response.status !== 201) {
      throw new Error(
        `runner registration failed (${response.status}): ${JSON.stringify(response.body)}`,
      );
    }
    return str(field(response.body, "id"));
  }

  /** Move an issue into Review through the real human-facing route. */
  async moveToReview(issueId: string): Promise<void> {
    const response = await this.api(`/api/issues/${issueId}`, {
      method: "PATCH",
      cookie: this.cookie,
      body: { status: "review" },
    });
    if (response.status !== 200) {
      throw new Error(
        `issue move to review failed (${response.status}): ${JSON.stringify(response.body)}`,
      );
    }
  }

  /**
   * Create a general API key for this workspace's Agent. It is the same agent
   * as the fixture's dispatch attempts, but a general key carries no review
   * authority (#408).
   */
  async createAgentKey(): Promise<string> {
    const response = await this.api("/api/agents/keys", {
      method: "POST",
      cookie: this.cookie,
      body: {
        agentId: this.agentId,
        workspaceId: this.workspaceId,
        validity: "never",
        projects: [{ projectId: this.projectId, level: "contribute" }],
      },
    });
    if (response.status !== 201) {
      throw new Error(
        `agent key creation failed (${response.status}): ${JSON.stringify(response.body)}`,
      );
    }
    return str(field(response.body, "secret"));
  }

  /**
   * Private, integration-guarded acceptance of one pinned Review attempt for
   * an issue already in Review. The pinned context is the issue's open visit
   * and its latest requirements revision at acceptance plus the exact target
   * pair.
   */
  async seedReviewAttempt(
    issueId: string,
    runnerId: string,
    target: {
      baseSha: string;
      headSha: string;
      mode?: ReviewMode;
      checkIds?: string[];
      catalogRevision?: string;
    },
  ): Promise<LiveReviewAttempt> {
    const runners = this.features.find(
      (feature): feature is RunnersFeature => feature.name === "runners",
    );
    if (runners === undefined) throw new Error("the runners feature was not wired");
    const seeded = await runners.service.seedReviewAttempt({
      runnerId,
      issueId,
      baseSha: target.baseSha,
      headSha: target.headSha,
      ...(target.mode === undefined ? {} : { mode: target.mode }),
      ...(target.checkIds === undefined ? {} : { checkIds: target.checkIds }),
      ...(target.catalogRevision === undefined ? {} : { catalogRevision: target.catalogRevision }),
    });
    return {
      dispatchId: seeded.dispatch.id,
      dispatchAttemptId: seeded.dispatch.dispatchAttemptId,
      sessionId: seeded.session.id,
      runId: seeded.session.runId,
      reviewerToken: seeded.reviewerToken,
      supervisorToken: seeded.supervisorToken,
      reviewVisitId: seeded.context.reviewVisitId,
      requirementsRevisionId: seeded.context.requirementsRevisionId,
      discussionCutoffAt: seeded.context.discussionCutoffAt,
      baseSha: seeded.context.baseSha,
      headSha: seeded.context.headSha,
      mode: seeded.context.mode,
      checkIds: seeded.context.checkIds,
      catalogRevision: seeded.context.catalogRevision,
    };
  }

  /**
   * Private, integration-guarded queued Review attempt (#409): a pending
   * Dispatch with pinned context and outbox command, no live session or token.
   */
  async seedPendingReviewAttempt(
    issueId: string,
    runnerId: string,
    target: { baseSha: string; headSha: string },
  ): Promise<LivePendingReviewAttempt> {
    const runners = this.features.find(
      (feature): feature is RunnersFeature => feature.name === "runners",
    );
    if (runners === undefined) throw new Error("the runners feature was not wired");
    const seeded = await runners.service.seedPendingReviewAttempt({
      runnerId,
      issueId,
      baseSha: target.baseSha,
      headSha: target.headSha,
    });
    return {
      dispatchId: seeded.dispatch.id,
      dispatchAttemptId: seeded.dispatch.dispatchAttemptId,
      reviewVisitId: seeded.context.reviewVisitId,
      requirementsRevisionId: seeded.context.requirementsRevisionId,
      discussionCutoffAt: seeded.context.discussionCutoffAt,
      baseSha: seeded.context.baseSha,
      headSha: seeded.context.headSha,
    };
  }

  /** Run the work-session sweep (lease expiry, rollups) deterministically. */
  async sweepSessions(): Promise<void> {
    const sessions = this.features.find(
      (feature): feature is SessionsFeature => feature.name === "work-sessions",
    );
    if (sessions === undefined) throw new Error("the work-sessions feature was not wired");
    await sessions.service.sweep();
  }

  async issue(issueId: string): Promise<Record<string, unknown>> {
    const response = await this.api(`/api/issues/${issueId}`, { cookie: this.cookie });
    if (response.status !== 200) {
      throw new Error(`issue read failed (${response.status}): ${JSON.stringify(response.body)}`);
    }
    return recordOf(response.body) ?? {};
  }

  async issueStatus(issueId: string): Promise<string> {
    return str(field(await this.issue(issueId), "status"));
  }

  async sessionsOf(issueId: string): Promise<unknown[]> {
    const response = await this.api(`/api/issues/${issueId}/work-sessions/all`, {
      cookie: this.cookie,
    });
    if (response.status !== 200) {
      throw new Error(`session read failed (${response.status}): ${JSON.stringify(response.body)}`);
    }
    return list(response.body);
  }

  async activitiesOf(issueId: string, sessionId: string): Promise<unknown[]> {
    const response = await this.api(
      `/api/issues/${issueId}/work-sessions/${encodeURIComponent(sessionId)}/activities`,
      { cookie: this.cookie },
    );
    if (response.status !== 200) {
      throw new Error(
        `activity read failed (${response.status}): ${JSON.stringify(response.body)}`,
      );
    }
    return list(response.body);
  }

  async close(): Promise<void> {
    try {
      for (const runner of this.processes) await runner.stop().catch(() => {});
    } finally {
      for (const instance of this.instances.toReversed()) {
        await instance.stop().catch(() => {});
      }
      await this.pg.stop().catch(() => {});
      await rm(this.root, { recursive: true, force: true }).catch(() => {});
    }
  }
}
