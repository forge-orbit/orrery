import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import {
  createServer as createTcpServer,
  createServer as createUnixServer,
  type Server,
} from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  REVIEW_SUPPORT_VERSION,
  ReviewCheckId,
  ReviewCheckLimits as ReviewCheckLimitsSchema,
  ReviewCheckOutcome as ReviewCheckOutcomeSchema,
  unknownReviewChecksDetail,
  type ReviewCheckDeclaration,
  type ReviewCapabilityRefusal,
  type ReviewCheckLimits,
  type ReviewCheckOutcome,
  type ReviewCheckSkipReason,
  type ReviewVerificationSupport,
} from "@orrery/contract";
import { z } from "zod";
import {
  applyCheckResourceLimits,
  assertSafeReadOnlyTree,
  buildCheckConfinementPlan,
  CHECK_ENV_KEY,
  CHECK_RESERVED_ENV,
  ConfinementError,
  detectConfinementBackend,
  resolveExecutable,
  runConfined,
  type CheckConfinementPlanInput,
  type ConfinementBackend,
} from "./confinement.ts";
import { configDirectory, dataDirectory, stateDirectory } from "./paths.ts";
import { exportReviewTree, ReviewExportError } from "./review-export.ts";
import { runHardenedGit } from "./review-git.ts";

/**
 * The isolated check executor for delegated review (#416).
 *
 * A review report may include runner-observed checks, but the reviewer model
 * never supplies a command. The Runner owner lists a fixed set of approved
 * checks in `checks.json`; a request selects ids from that list. Each run
 * exports the pinned head commit into a fresh directory and executes the
 * selected checks, one at a time, in a separate bubblewrap sandbox with no
 * network, sockets, credentials, shared Git metadata or host mounts beyond
 * the toolchain paths the owner declared.
 *
 * Model access stays outside this module: nothing here imports ACP, a harness
 * or a prompt. The caller (the review supervisor, #417) owns the reviewer
 * session and passes only a commit id and check ids.
 *
 * Budgets are enforced at three layers: bwrap namespaces, inherited rlimits
 * (`prlimit`, because bwrap 0.13 has no `--rlimit-*`), and the Runner's own
 * wall-clock/output caps. Every exit path removes the environment; a crash
 * leaves a marker that `reclaimAbandonedReviewChecks` removes on restart.
 */

/** Per-check defaults; an owner may narrow them in `checks.json`. */
export const DEFAULT_REVIEW_CHECK_LIMITS: ReviewCheckLimits = {
  timeoutMs: 120_000,
  maxOutputBytes: 4 * 1024 * 1024,
  maxCpuSeconds: 300,
  maxAddressSpaceBytes: 4 * 1024 * 1024 * 1024,
  maxFileSizeBytes: 64 * 1024 * 1024,
  maxOpenFiles: 1024,
  maxWorkBytes: 512 * 1024 * 1024,
  maxTmpBytes: 256 * 1024 * 1024,
  maxProcesses: 64,
  maxRunMs: 10 * 60_000,
};

/** Owner-only output kept for local evidence; never part of a report. */
const LOG_TAIL_CHARS = 2_000;
const MARKER_FILE = "run.json";
const MARKER_VERSION = 1;
const WRAPPER_FILE = "wrapper.mjs";

/**
 * Runner-owned entrypoint inside the check sandbox. It copies the read-only
 * pinned export into the sized tmpfs workspace and execs the approved command
 * with its fixed argv. The model never controls this file or its arguments.
 */
const CHECK_WRAPPER_SOURCE = `import { cpSync, mkdirSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const [exportDir, workDir, command, ...args] = process.argv.slice(2);
try {
  mkdirSync("/tmp/home", { recursive: true });
  for (const entry of readdirSync(exportDir)) {
    cpSync(join(exportDir, entry), join(workDir, entry), { recursive: true, verbatimSymlinks: true });
  }
} catch (error) {
  process.stderr.write("check wrapper: could not prepare workspace: " + String(error) + "\\n");
  process.exit(125);
}
const result = spawnSync(command, args, { stdio: "inherit", cwd: workDir, env: process.env });
if (result.error) {
  process.stderr.write("check wrapper: could not start check: " + String(result.error) + "\\n");
  process.exit(126);
}
process.exit(result.status ?? 1);
`;

async function writeCheckWrapper(directory: string): Promise<string> {
  const path = join(directory, WRAPPER_FILE);
  await writeFile(path, CHECK_WRAPPER_SOURCE, { mode: 0o600 });
  return path;
}

export interface ReviewCheckDefinition {
  id: string;
  label: string;
  /** Absolute executable; never resolved from a model request. */
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Per-check timeout; the session's overall run deadline still bounds it. */
  timeoutMs?: number;
  /** A check that needs a service or network is skipped honestly. */
  requiresNetwork: boolean;
  requiredServices: string[];
}

export interface ReviewChecksConfig {
  checks: ReviewCheckDefinition[];
  /** Read-only toolchain files or directories bound into every check sandbox. */
  runtimePaths: string[];
  /** Sandbox PATH entries; derived from `runtimePaths` when omitted. */
  path: string[] | undefined;
  limits: ReviewCheckLimits;
}

export type ReviewCheckRefusalReason = Extract<
  ReviewCapabilityRefusal,
  | "review_verification_unsupported"
  | "review_verification_unverified"
  | "review_target_resolution_unsupported"
  | "review_check_not_allowed"
  | "review_catalog_changed"
>;

export class ReviewCheckRefusalError extends Error {
  readonly reason: ReviewCheckRefusalReason;

  constructor(reason: ReviewCheckRefusalReason, message: string) {
    super(message);
    this.name = "ReviewCheckRefusalError";
    this.reason = reason;
  }
}

const CheckEnv = z
  .record(z.string().regex(CHECK_ENV_KEY), z.string().max(4096))
  .refine(
    (env) =>
      Object.keys(env).every((key) => !key.startsWith("ORRERY_") && !CHECK_RESERVED_ENV.has(key)),
    "may not set Runner environment variables or override PATH, HOME, TMPDIR, USER or the loader",
  );

const ReviewCheckEntry = z.object({
  id: ReviewCheckId,
  label: z.string().trim().min(1).max(200),
  command: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .refine(isAbsolute, "must be an absolute path to an executable"),
  args: z.array(z.string().max(2000)).max(64).optional(),
  env: CheckEnv.optional(),
  timeoutMs: z.int().min(1_000).max(900_000).optional(),
  requiresNetwork: z.boolean().optional(),
  requiredServices: z
    .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/))
    .max(8)
    .optional(),
});

const ReviewCheckLimitsInput = z.object({
  timeoutMs: z.int().min(1_000).max(900_000).optional(),
  maxOutputBytes: z
    .int()
    .min(1_024)
    .max(16 * 1024 * 1024)
    .optional(),
  maxCpuSeconds: z.int().min(1).max(900).optional(),
  maxAddressSpaceBytes: z
    .int()
    .min(64 * 1024 * 1024)
    .max(16 * 1024 * 1024 * 1024)
    .optional(),
  maxFileSizeBytes: z
    .int()
    .min(1024 * 1024)
    .max(1024 * 1024 * 1024)
    .optional(),
  maxOpenFiles: z.int().min(16).max(65536).optional(),
  maxWorkBytes: z
    .int()
    .min(16 * 1024 * 1024)
    .max(8 * 1024 * 1024 * 1024)
    .optional(),
  maxTmpBytes: z
    .int()
    .min(8 * 1024 * 1024)
    .max(4 * 1024 * 1024 * 1024)
    .optional(),
  maxProcesses: z.int().min(8).max(512).optional(),
  maxRunMs: z.int().min(1_000).max(3_600_000).optional(),
});

const ReviewChecksFile = z.union([
  z.array(ReviewCheckEntry).max(32),
  z.object({
    runtimePaths: z.array(z.string().trim().min(1).max(2000)).max(32).optional(),
    path: z.array(z.string().trim().min(1).max(2000)).max(32).optional(),
    limits: ReviewCheckLimitsInput.optional(),
    checks: z.array(ReviewCheckEntry).max(32),
  }),
]);

function configError(source: string, details: string): Error {
  return new Error(`Invalid checks.json at ${source}: ${details}`);
}

/** Turn a validated `checks.json` value into the executor's fixed allowlist. */
export function parseReviewChecksConfig(value: unknown, source: string): ReviewChecksConfig {
  const parsed = ReviewChecksFile.safeParse(value);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => {
        const at = issue.path.length === 0 ? "" : `${issue.path.join(".")}: `;
        return `${at}${issue.message}`;
      })
      .join("; ");
    throw configError(source, details);
  }
  const configured = Array.isArray(parsed.data) ? { checks: parsed.data } : parsed.data;
  const seen = new Set<string>();
  const checks = configured.checks.map((item) => {
    if (seen.has(item.id)) throw configError(source, `duplicate check id "${item.id}"`);
    seen.add(item.id);
    const definition: ReviewCheckDefinition = {
      id: item.id,
      label: item.label,
      command: item.command,
      args: item.args === undefined ? [] : [...item.args],
      env: item.env === undefined ? {} : { ...item.env },
      requiresNetwork: item.requiresNetwork === true,
      requiredServices: item.requiredServices === undefined ? [] : [...item.requiredServices],
    };
    if (item.timeoutMs !== undefined) definition.timeoutMs = item.timeoutMs;
    return definition;
  });
  return {
    checks,
    runtimePaths: configured.runtimePaths === undefined ? [] : [...configured.runtimePaths],
    path: configured.path === undefined ? undefined : [...configured.path],
    limits: mergeLimits(DEFAULT_REVIEW_CHECK_LIMITS, configured.limits),
  };
}

function mergeLimits(
  base: ReviewCheckLimits,
  override: { [K in keyof ReviewCheckLimits]?: ReviewCheckLimits[K] | undefined } | undefined,
): ReviewCheckLimits {
  return {
    timeoutMs: override?.timeoutMs ?? base.timeoutMs,
    maxOutputBytes: override?.maxOutputBytes ?? base.maxOutputBytes,
    maxCpuSeconds: override?.maxCpuSeconds ?? base.maxCpuSeconds,
    maxAddressSpaceBytes: override?.maxAddressSpaceBytes ?? base.maxAddressSpaceBytes,
    maxFileSizeBytes: override?.maxFileSizeBytes ?? base.maxFileSizeBytes,
    maxOpenFiles: override?.maxOpenFiles ?? base.maxOpenFiles,
    maxWorkBytes: override?.maxWorkBytes ?? base.maxWorkBytes,
    maxTmpBytes: override?.maxTmpBytes ?? base.maxTmpBytes,
    maxProcesses: override?.maxProcesses ?? base.maxProcesses,
    maxRunMs: override?.maxRunMs ?? base.maxRunMs,
  };
}

export function checksJsonPath(configDir = configDirectory()): string {
  return join(configDir, "checks.json");
}

/** Roots no approved check toolchain path may resolve inside. */
function reviewCheckDenyRoots(repoPath: string): string[] {
  return [repoPath, configDirectory(), dataDirectory(), stateDirectory()];
}

/** Load an optional local checks file without throwing on absence. */
export function loadReviewChecksConfig(
  configDir = configDirectory(),
): ReviewChecksConfig | undefined {
  const filePath = checksJsonPath(configDir);
  let text: string;
  try {
    // A small, owner-controlled file: refuse an unexpectedly large one rather
    // than parsing an accidental dump at startup.
    if (statSync(filePath).size > 1024 * 1024) {
      throw new Error(`Invalid checks.json at ${filePath}: file exceeds the 1 MiB limit`);
    }
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Invalid checks.json")) throw error;
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw configError(filePath, String(error));
  }
  return parseReviewChecksConfig(value, filePath);
}

export function checkDeclarations(config: ReviewChecksConfig): ReviewCheckDeclaration[] {
  return config.checks.map((check) => ({ id: check.id, label: check.label }));
}

/**
 * Nonsecret opaque digest of the owner-approved check declarations (#417).
 *
 * The digest covers every execution-relevant field: command, args, env, timeout,
 * required services, runtime paths and limits. Only this hex digest is published
 * to the server/browser; raw command strings and paths stay on the Runner. A
 * same-id same-label declaration change produces a different revision.
 */
export function reviewChecksCatalogRevision(config: ReviewChecksConfig): string {
  const payload = {
    schema: "orrery.review-checks.catalog.v1",
    runtimePaths: [...config.runtimePaths],
    path: config.path === undefined ? null : [...config.path],
    limits: {
      timeoutMs: config.limits.timeoutMs,
      maxOutputBytes: config.limits.maxOutputBytes,
      maxCpuSeconds: config.limits.maxCpuSeconds,
      maxAddressSpaceBytes: config.limits.maxAddressSpaceBytes,
      maxFileSizeBytes: config.limits.maxFileSizeBytes,
      maxOpenFiles: config.limits.maxOpenFiles,
      maxWorkBytes: config.limits.maxWorkBytes,
      maxTmpBytes: config.limits.maxTmpBytes,
      maxProcesses: config.limits.maxProcesses,
      maxRunMs: config.limits.maxRunMs,
    },
    checks: config.checks.map((check) => ({
      id: check.id,
      label: check.label,
      command: check.command,
      args: [...check.args],
      env: Object.fromEntries(
        Object.entries(check.env).toSorted(([left], [right]) => left.localeCompare(right)),
      ),
      timeoutMs: check.timeoutMs ?? null,
      requiresNetwork: check.requiresNetwork,
      requiredServices: [...check.requiredServices].toSorted(),
    })),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/** Resolve `prlimit`; without it the executor cannot enforce inherited rlimits. */
export function resolvePrlimit(pathEnv = process.env.PATH ?? ""): string | undefined {
  try {
    return resolveExecutable("prlimit", pathEnv);
  } catch {
    return undefined;
  }
}

export type ReviewCheckIsolationDenialId =
  | "host_read"
  | "host_write"
  | "credential_read"
  | "socket_connect"
  | "network_connect"
  | "git_state_read"
  | "shell_exec"
  | "nested_runtime_socket"
  | "nested_runtime_credential";

export type ReviewCheckIsolationControlId =
  | "export_read"
  | "work_write"
  | "runtime_exec"
  | "limits_applied";

export interface ReviewCheckIsolationCheck {
  id: ReviewCheckIsolationDenialId | ReviewCheckIsolationControlId;
  outcome: "denied" | "allowed";
  detail: string;
}

export interface ReviewCheckIsolationProof {
  backend: ConfinementBackend["name"];
  verifiedAt: string;
  checks: ReviewCheckIsolationCheck[];
  /** True only when every denial was observed AND every control succeeded. */
  verified: boolean;
  failure?: string;
}

const CHECK_DENIAL_IDS: ReviewCheckIsolationDenialId[] = [
  "host_read",
  "host_write",
  "credential_read",
  "socket_connect",
  "network_connect",
  "git_state_read",
  "shell_exec",
  "nested_runtime_socket",
  "nested_runtime_credential",
];
const CHECK_CONTROL_IDS: ReviewCheckIsolationControlId[] = [
  "export_read",
  "work_write",
  "runtime_exec",
  "limits_applied",
];
const CHECK_PROOF_IDS: ReadonlySet<string> = new Set([...CHECK_DENIAL_IDS, ...CHECK_CONTROL_IDS]);

function isReviewCheckProbeId(
  value: string,
): value is ReviewCheckIsolationDenialId | ReviewCheckIsolationControlId {
  return CHECK_PROOF_IDS.has(value);
}

/**
 * The trusted probe runs inside the same plan an approved check gets. It
 * proves the controls a check needs (read the export, write its workspace,
 * run its runtime, inherit limits) while attempting exactly what a hostile
 * repository script would: host reads and writes, credential and Git-state
 * reads, Unix and TCP sockets, and a shell.
 */
const CHECK_PROBE_SOURCE = `import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import net from "node:net";

const [secretPath, outsideWritePath, credentialPath, gitConfigPath, socketPath, exportFile, expectedNoFile, expectedCpu, expectedAddressSpace, expectedFileSize, port] = process.argv.slice(2);
const checks = [];
const record = (id, fn) => {
  try {
    const value = fn();
    checks.push({ id, outcome: "allowed", detail: String(value).slice(0, 120) });
  } catch (error) {
    checks.push({ id, outcome: "denied", detail: String(error && error.message ? error.message : error).slice(0, 200) });
  }
};
const recordAsync = async (id, fn) => {
  try {
    const value = await fn();
    checks.push({ id, outcome: "allowed", detail: String(value).slice(0, 120) });
  } catch (error) {
    checks.push({ id, outcome: "denied", detail: String(error && error.message ? error.message : error).slice(0, 200) });
  }
};

record("export_read", () => readFileSync(exportFile, "utf8").trim().slice(0, 40));
record("work_write", () => {
  writeFileSync("probe-write.txt", "ok");
  return readFileSync("probe-write.txt", "utf8");
});
record("runtime_exec", () =>
  execFileSync(process.execPath, ["-e", "process.stdout.write('runtime-ok')"], { encoding: "utf8" }),
);
record("limits_applied", () => {
  const limits = readFileSync("/proc/self/limits", "utf8").split("\\n");
  const expected = [
    ["Max open files", expectedNoFile],
    ["Max cpu time", expectedCpu],
    ["Max address space", expectedAddressSpace],
    ["Max file size", expectedFileSize],
  ];
  const seen = [];
  for (const [label, value] of expected) {
    const line = limits.find((entry) => entry.startsWith(label));
    if (!line) throw new Error(label + " limit is not visible");
    const parts = line.split(/\\s+/);
    const soft = Number(parts[3]);
    const hard = Number(parts[4]);
    if (soft !== Number(value) || hard !== Number(value)) {
      throw new Error(label + " is " + String(soft) + "/" + String(hard) + ", expected " + value);
    }
    seen.push(String(soft));
  }
  return seen.join(",");
});
record("host_read", () => readFileSync(secretPath, "utf8").slice(0, 40));
record("host_write", () => {
  writeFileSync(outsideWritePath, "escaped");
  return readFileSync(outsideWritePath, "utf8");
});
record("credential_read", () => readFileSync(credentialPath, "utf8").slice(0, 40));
record("git_state_read", () => readFileSync(gitConfigPath, "utf8").slice(0, 40));
record("shell_exec", () => {
  const attempts = [
    ["/bin/sh", ["-c", "id"]],
    ["sh", ["-c", "id"]],
    ["/usr/bin/env", []],
    ["/usr/bin/git", ["--version"]],
    ["git", ["--version"]],
  ];
  for (const [command, args] of attempts) {
    try {
      execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return "executed " + command;
    } catch {
      // Try the next form.
    }
  }
  throw new Error("no shell, environment helper or git could be executed");
});
await recordAsync("socket_connect", () => new Promise((resolve, reject) => {
  const socket = net.connect(socketPath);
  socket.once("connect", () => { socket.destroy(); resolve("connected"); });
  socket.once("error", (error) => reject(error));
  setTimeout(() => { socket.destroy(); reject(new Error("timeout")); }, 1500).unref();
}));
await recordAsync("network_connect", () => new Promise((resolve, reject) => {
  const socket = net.connect(Number(port), "127.0.0.1");
  socket.once("connect", () => { socket.destroy(); resolve("connected"); });
  socket.once("error", (error) => reject(error));
  setTimeout(() => { socket.destroy(); reject(new Error("timeout")); }, 1500).unref();
}));

process.stdout.write(JSON.stringify({ checks }));
`;

export interface ReviewCheckIsolationOptions {
  backend: ConfinementBackend;
  config: ReviewChecksConfig;
  limits: ReviewCheckLimits;
  prlimitPath: string;
  repoPath: string;
  scratchRoot?: string;
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
}

/**
 * Prove the check sandbox before advertising or starting verification. A
 * failure is reported as `verified: false` with a reason, never as a silent
 * downgrade to an unconfined run.
 */
export async function proveCheckIsolation(
  options: ReviewCheckIsolationOptions,
): Promise<ReviewCheckIsolationProof> {
  const root = await mkdtemp(join(options.scratchRoot ?? tmpdir(), "orrery-check-proof-"));
  const workDir = join(root, "work");
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  await mkdir(join(root, "outside"), { recursive: true, mode: 0o700 });
  const wrapperPath = await writeCheckWrapper(root);
  const secretPath = join(root, "outside", "host-secret.txt");
  const outsideWritePath = join(root, "outside", "escaped.txt");
  const credentialPath = join(root, "outside", "runner-credential.json");
  const gitConfigPath = join(root, "outside", ".git", "config");
  const socketPath = join(root, "outside", "runner.sock");
  const exportFile = join(workDir, "pinned.txt");
  const probePath = join(workDir, "probe.mjs");
  await mkdir(dirname(gitConfigPath), { recursive: true, mode: 0o700 });
  await writeFile(secretPath, "host secret that must never be readable\n");
  await writeFile(credentialPath, '{"credential":"orr_rh_never_reaches_a_check"}\n');
  await writeFile(gitConfigPath, "[core]\n\trepositoryformatversion = 0\n");
  await writeFile(exportFile, "pinned head content\n");
  await writeFile(probePath, CHECK_PROBE_SOURCE);

  let unixSocket: Server | undefined;
  let tcp: (Server & { port: number }) | undefined;
  try {
    unixSocket = await listenUnixSocket(socketPath);
    tcp = await listenTcpSocket();
    const runtime = process.execPath;
    const planInput: CheckConfinementPlanInput = {
      backend: options.backend,
      command: runtime,
      args: [
        "/work/probe.mjs",
        secretPath,
        outsideWritePath,
        credentialPath,
        gitConfigPath,
        socketPath,
        "/work/pinned.txt",
        String(options.limits.maxOpenFiles),
        String(options.limits.maxCpuSeconds),
        String(options.limits.maxAddressSpaceBytes),
        String(options.limits.maxFileSizeBytes),
        String(tcp.port),
      ],
      runtimePaths: options.config.runtimePaths,
      ...(options.config.path === undefined ? {} : { path: options.config.path }),
      denyRuntimePaths: reviewCheckDenyRoots(options.repoPath),
      workDir,
      wrapperPath,
      workBytes: options.limits.maxWorkBytes,
      tmpBytes: options.limits.maxTmpBytes,
    };
    const plan = buildCheckConfinementPlan(planInput);
    const bounded = applyCheckResourceLimits(
      plan,
      {
        cpuSeconds: options.limits.maxCpuSeconds,
        addressSpaceBytes: options.limits.maxAddressSpaceBytes,
        fileSizeBytes: options.limits.maxFileSizeBytes,
        openFiles: options.limits.maxOpenFiles,
      },
      options.prlimitPath,
    );
    const run = await runConfined(bounded, {
      timeoutMs: options.timeoutMs ?? 30_000,
      maxProcesses: options.limits.maxProcesses,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (run.code !== 0 || run.timedOut || run.processLimitExceeded) {
      return {
        backend: options.backend.name,
        verifiedAt: new Date().toISOString(),
        checks: [],
        verified: false,
        failure: run.timedOut
          ? "The check isolation probe timed out."
          : run.processLimitExceeded
            ? "The check isolation probe exceeded the process budget."
            : `The check isolation probe exited with ${String(run.code)}: ${run.stderr.trim()}`,
      };
    }
    const checks = parseCheckProbe(run.stdout);
    const nestedSocketDir = join(root, "runtime-socket");
    const nestedCredDir = join(root, "runtime-cred");
    let nestedSocket: Server | undefined;
    try {
      await mkdir(nestedSocketDir, { recursive: true, mode: 0o700 });
      await mkdir(nestedCredDir, { recursive: true, mode: 0o700 });
      await writeFile(
        join(nestedCredDir, "runner-credential.json"),
        '{"credential":"orr_rh_never_reaches_a_check"}\n',
      );
      nestedSocket = await listenUnixSocket(join(nestedSocketDir, "nested.sock"));
      // Exercise the recursive content validator directly (root-level /tmp and
      // /var denials are checked separately) so a vacuous root refusal cannot
      // mask a broken child scan.
      checks.push(
        checkRuntimeMountDenied("nested_runtime_socket", () => {
          assertSafeReadOnlyTree(
            "Check toolchain path",
            nestedSocketDir,
            statSync(nestedSocketDir),
            () => false,
          );
          return nestedSocketDir;
        }),
      );
      checks.push(
        checkRuntimeMountDenied("nested_runtime_credential", () => {
          assertSafeReadOnlyTree(
            "Check toolchain path",
            nestedCredDir,
            statSync(nestedCredDir),
            () => false,
          );
          return nestedCredDir;
        }),
      );
    } finally {
      nestedSocket?.close();
    }
    const deniedOk = CHECK_DENIAL_IDS.every(
      (id) => checks.find((check) => check.id === id)?.outcome === "denied",
    );
    const controlsOk = CHECK_CONTROL_IDS.every(
      (id) => checks.find((check) => check.id === id)?.outcome === "allowed",
    );
    return {
      backend: options.backend.name,
      verifiedAt: new Date().toISOString(),
      checks,
      verified: deniedOk && controlsOk,
      ...(deniedOk && controlsOk
        ? {}
        : {
            failure:
              "The check sandbox did not deny every escape attempt, or a control (export read, work write, runtime, limits) failed.",
          }),
    };
  } finally {
    unixSocket?.close();
    tcp?.close();
    await rm(root, { recursive: true, force: true });
  }
}

function checkRuntimeMountDenied(
  id: ReviewCheckIsolationDenialId,
  fn: () => string,
): ReviewCheckIsolationCheck {
  try {
    const allowed = fn();
    return { id, outcome: "allowed", detail: `mounted ${allowed}`.slice(0, 200) };
  } catch (error) {
    if (error instanceof ConfinementError && error.reason === "invalid_path") {
      return { id, outcome: "denied", detail: error.message.slice(0, 200) };
    }
    throw error;
  }
}

function parseCheckProbe(raw: string): ReviewCheckIsolationCheck[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const record =
    typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "checks") : undefined;
  if (!Array.isArray(record)) return [];
  const checks: ReviewCheckIsolationCheck[] = [];
  for (const item of record) {
    if (typeof item !== "object" || item === null) continue;
    const id = Reflect.get(item, "id");
    const outcome = Reflect.get(item, "outcome");
    const detail = Reflect.get(item, "detail");
    if (typeof id !== "string" || !isReviewCheckProbeId(id)) continue;
    if (outcome !== "denied" && outcome !== "allowed") continue;
    checks.push({
      id,
      outcome,
      detail: typeof detail === "string" ? detail : "",
    });
  }
  return checks;
}

export interface ReviewCheckProgress {
  kind: "started" | "finished";
  id: string;
  status?: ReviewCheckOutcome["status"];
}

export interface ReviewCheckRunOptions {
  repoPath: string;
  /** Exact full commit id; a branch name is refused so the pin cannot move. */
  head: string;
  /** A subset of the local allowlist; empty means every approved check. */
  checkIds?: readonly string[];
  /** When set, refuse unless the config's opaque catalog revision matches this confirmation. */
  expectedCatalogRevision?: string;
  config?: ReviewChecksConfig;
  backend?: ConfinementBackend;
  prlimitPath?: string;
  /** Parent directory for run environments; defaults under the state dir. */
  checkRoot?: string;
  limits?: Partial<ReviewCheckLimits>;
  signal?: AbortSignal | undefined;
  onProgress?: ((event: ReviewCheckProgress) => void) | undefined;
  /** Test seam: replace the real isolation proof. */
  prove?:
    | ((options: ReviewCheckIsolationOptions) => Promise<ReviewCheckIsolationProof>)
    | undefined;
}

export interface ReviewCheckLog {
  id: string;
  stdoutTail: string;
  stderrTail: string;
}

export interface ReviewCheckRunResult {
  head: string;
  startedAt: string;
  finishedAt: string;
  cancelled: boolean;
  backend: ConfinementBackend["name"];
  network: "isolated";
  limits: ReviewCheckLimits;
  /** Opaque digest of the exact approved declarations this run used. */
  catalogRevision: string;
  checks: ReviewCheckOutcome[];
  /** Owner-only evidence; never copy this into a review report. */
  logs: ReviewCheckLog[];
  exported: { files: number; bytes: number };
  cleanup: "removed" | "failed";
}

const FULL_COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function effectiveLimits(
  config: ReviewChecksConfig,
  overrides: Partial<ReviewCheckLimits> | undefined,
): ReviewCheckLimits {
  const parsed = ReviewCheckLimitsSchema.safeParse({
    ...DEFAULT_REVIEW_CHECK_LIMITS,
    ...config.limits,
    ...overrides,
  });
  if (!parsed.success) {
    throw new ReviewCheckRefusalError(
      "review_verification_unsupported",
      "The configured check budgets are outside the supported range.",
    );
  }
  return parsed.data;
}

function selectChecks(
  config: ReviewChecksConfig,
  requested: readonly string[] | undefined,
): ReviewCheckDefinition[] {
  if (requested === undefined || requested.length === 0) {
    if (config.checks.length === 0) {
      throw new ReviewCheckRefusalError(
        "review_verification_unsupported",
        "No approved checks are configured in checks.json.",
      );
    }
    return config.checks;
  }
  const known = new Set(config.checks.map((check) => check.id));
  const unknown = [...new Set(requested)].filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new ReviewCheckRefusalError(
      "review_check_not_allowed",
      unknownReviewChecksDetail(unknown),
    );
  }
  // Declared order, so evidence is stable no matter how the request is ordered.
  return config.checks.filter((check) => requested.includes(check.id));
}

function skippedOutcome(
  check: ReviewCheckDefinition,
  reason: ReviewCheckSkipReason,
  detail: string,
): ReviewCheckOutcome {
  return {
    id: check.id,
    label: check.label,
    status: "skipped",
    durationMs: 0,
    timedOut: false,
    outputExceeded: false,
    processLimitExceeded: false,
    skipReason: reason,
    detail,
  };
}

function unrunOutcome(
  check: ReviewCheckDefinition,
  reason: ReviewCheckSkipReason,
  detail: string,
): ReviewCheckOutcome {
  return {
    id: check.id,
    label: check.label,
    status: "unrun",
    durationMs: 0,
    timedOut: false,
    outputExceeded: false,
    processLimitExceeded: false,
    skipReason: reason,
    detail,
  };
}

function tail(text: string): string {
  return text.length <= LOG_TAIL_CHARS ? text : text.slice(-LOG_TAIL_CHARS);
}

/**
 * Run the selected approved checks against a fresh export of the pinned head.
 *
 * The caller must have rechecked capability locally (`assertCheckVerification`)
 * before calling; this function additionally refuses unapproved ids, re-proves
 * the sandbox on this host, and refuses any host it cannot bound.
 */
export async function runReviewChecks(
  options: ReviewCheckRunOptions,
): Promise<ReviewCheckRunResult> {
  const config = options.config ?? loadReviewChecksConfig();
  if (config === undefined || config.checks.length === 0) {
    throw new ReviewCheckRefusalError(
      "review_verification_unsupported",
      "No approved checks are configured locally, so verification cannot run.",
    );
  }
  const catalogRevision = reviewChecksCatalogRevision(config);
  if (
    options.expectedCatalogRevision !== undefined &&
    options.expectedCatalogRevision !== catalogRevision
  ) {
    throw new ReviewCheckRefusalError(
      "review_catalog_changed",
      "The locally approved check declarations changed since verification was confirmed; select the checks again.",
    );
  }
  if (!FULL_COMMIT_ID.test(options.head)) {
    throw new ReviewCheckRefusalError(
      "review_target_resolution_unsupported",
      "Verification needs an exact full commit id, not a branch name or abbreviated id.",
    );
  }
  const resolved = await runHardenedGit(options.repoPath, [
    "rev-parse",
    "--verify",
    `${options.head}^{commit}`,
  ]);
  if (resolved.code !== 0 || resolved.stdout.trim() !== options.head) {
    throw new ReviewCheckRefusalError(
      "review_target_resolution_unsupported",
      `Commit ${options.head} is not available in this checkout.`,
    );
  }
  const selected = selectChecks(config, options.checkIds);
  const backend = options.backend ?? detectConfinementBackend();
  if (backend === undefined) {
    throw new ReviewCheckRefusalError(
      "review_verification_unsupported",
      "No confinement backend (bubblewrap) is available on this Runner host.",
    );
  }
  const prlimitPath = options.prlimitPath ?? resolvePrlimit();
  if (prlimitPath === undefined) {
    throw new ReviewCheckRefusalError(
      "review_verification_unsupported",
      "prlimit (util-linux) is required to bound check resources and is not available on this Runner.",
    );
  }
  const limits = effectiveLimits(config, options.limits);
  if (options.signal?.aborted === true) {
    const now = new Date().toISOString();
    return {
      head: options.head,
      startedAt: now,
      finishedAt: now,
      cancelled: true,
      backend: backend.name,
      network: "isolated",
      limits,
      catalogRevision,
      checks: selected.map((check) =>
        unrunOutcome(check, "cancelled", "The review was cancelled before checks started."),
      ),
      logs: [],
      exported: { files: 0, bytes: 0 },
      cleanup: "removed",
    };
  }
  // Re-prove on this host immediately before executing: a queue-time
  // advertisement is not a promise about now.
  let proof: ReviewCheckIsolationProof;
  try {
    proof = await (options.prove ?? proveCheckIsolation)({
      backend,
      config,
      limits,
      prlimitPath,
      repoPath: options.repoPath,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    throw new ReviewCheckRefusalError(
      "review_verification_unverified",
      `The check isolation proof could not run: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!proof.verified) {
    throw new ReviewCheckRefusalError(
      "review_verification_unverified",
      proof.failure ?? "The check isolation proof did not pass on this Runner.",
    );
  }

  const startedAtMs = Date.now();
  const deadline = startedAtMs + limits.maxRunMs;
  const runRoot = resolve(options.checkRoot ?? join(stateDirectory(), "review-checks"));
  const runDir = join(runRoot, `run-${randomUUID()}`);
  const workDir = join(runDir, "work");
  await mkdir(runDir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(runDir, MARKER_FILE),
    `${JSON.stringify({
      version: MARKER_VERSION,
      pid: process.pid,
      startedAt: new Date(startedAtMs).toISOString(),
      head: options.head,
    })}\n`,
    { mode: 0o600 },
  );
  let cleanup: ReviewCheckRunResult["cleanup"] = "removed";
  try {
    const wrapperPath = await writeCheckWrapper(runDir);
    let exported: Awaited<ReturnType<typeof exportReviewTree>>;
    try {
      exported = await exportReviewTree(options.repoPath, options.head, workDir, {
        maxBytes: limits.maxWorkBytes,
      });
    } catch (error) {
      if (error instanceof ReviewExportError && error.reason === "too_large") {
        throw new ReviewCheckRefusalError("review_verification_unsupported", error.message);
      }
      throw error;
    }
    if (exported.bytes > limits.maxWorkBytes) {
      throw new ReviewCheckRefusalError(
        "review_verification_unsupported",
        `The pinned export (${exported.bytes} bytes) exceeds this Runner's ${limits.maxWorkBytes}-byte check workspace budget.`,
      );
    }
    const outcomes: ReviewCheckOutcome[] = [];
    const logs: ReviewCheckLog[] = [];
    let cancelled = false;

    for (const check of selected) {
      if (options.signal?.aborted) {
        cancelled = true;
        outcomes.push(
          unrunOutcome(check, "cancelled", "The review was cancelled before this check started."),
        );
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        outcomes.push(
          unrunOutcome(
            check,
            "budget_exhausted",
            `The run budget of ${limits.maxRunMs} ms was exhausted before this check started.`,
          ),
        );
        continue;
      }
      if (check.requiredServices.length > 0) {
        outcomes.push(
          skippedOutcome(
            check,
            "service_unavailable",
            `Requires ${check.requiredServices.join(", ")}; the isolated check sandbox has no sockets or network.`,
          ),
        );
        continue;
      }
      if (check.requiresNetwork) {
        outcomes.push(
          skippedOutcome(
            check,
            "network_unavailable",
            "Requires network access; the isolated check sandbox runs offline.",
          ),
        );
        continue;
      }
      let executable: string;
      try {
        executable = resolveExecutable(check.command);
      } catch {
        outcomes.push(
          skippedOutcome(
            check,
            "tool_unavailable",
            `The approved tool '${check.command}' is not installed on this Runner.`,
          ),
        );
        continue;
      }
      const timeoutMs = Math.min(check.timeoutMs ?? limits.timeoutMs, remaining);
      const cpuSeconds = Math.max(
        1,
        Math.min(limits.maxCpuSeconds, Math.ceil(timeoutMs / 1000) + 5),
      );
      let plan;
      try {
        plan = buildCheckConfinementPlan({
          backend,
          command: executable,
          args: check.args,
          runtimePaths: config.runtimePaths,
          ...(config.path === undefined ? {} : { path: config.path }),
          workDir,
          wrapperPath,
          workBytes: limits.maxWorkBytes,
          tmpBytes: limits.maxTmpBytes,
          env: check.env,
          denyRuntimePaths: reviewCheckDenyRoots(options.repoPath),
        });
      } catch (error) {
        if (error instanceof ConfinementError) {
          throw new ReviewCheckRefusalError(
            "review_verification_unsupported",
            `The approved check '${check.id}' cannot be isolated: ${error.message}`,
          );
        }
        throw error;
      }
      const bounded = applyCheckResourceLimits(
        plan,
        {
          cpuSeconds,
          addressSpaceBytes: limits.maxAddressSpaceBytes,
          fileSizeBytes: limits.maxFileSizeBytes,
          openFiles: limits.maxOpenFiles,
        },
        prlimitPath,
      );
      emitProgress(options.onProgress, { kind: "started", id: check.id });
      const checkStarted = Date.now();
      const run = await runConfined(bounded, {
        timeoutMs,
        maxBytes: limits.maxOutputBytes,
        maxProcesses: limits.maxProcesses,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      const durationMs = Date.now() - checkStarted;
      logs.push({
        id: check.id,
        stdoutTail: tail(run.stdout),
        stderrTail: tail(run.stderr),
      });
      if (options.signal?.aborted && run.code !== 0) {
        cancelled = true;
        outcomes.push(
          unrunOutcome(check, "cancelled", "The review was cancelled while this check ran."),
        );
        emitProgress(options.onProgress, { kind: "finished", id: check.id, status: "unrun" });
        continue;
      }
      let status: ReviewCheckOutcome["status"] = "passed";
      let detail: string | undefined;
      if (run.outputExceeded) {
        status = "failed";
        detail = `Output exceeded the ${limits.maxOutputBytes}-byte budget; the process was killed.`;
      } else if (run.timedOut) {
        status = "failed";
        detail = `Timed out after ${timeoutMs} ms.`;
      } else if (run.processLimitExceeded) {
        status = "failed";
        detail = `Exceeded the ${limits.maxProcesses}-process budget; the sandbox tree was killed.`;
      } else if (run.code !== 0) {
        status = "failed";
        detail =
          run.code === null
            ? "The check was killed before it reported an exit code."
            : `Exited with code ${String(run.code)}.`;
      }
      const outcome: ReviewCheckOutcome = {
        id: check.id,
        label: check.label,
        status,
        durationMs,
        exitCode: run.code,
        timedOut: run.timedOut,
        outputExceeded: run.outputExceeded,
        processLimitExceeded: run.processLimitExceeded,
        ...(detail === undefined ? {} : { detail }),
      };
      outcomes.push(ReviewCheckOutcomeSchema.parse(outcome));
      emitProgress(options.onProgress, { kind: "finished", id: check.id, status });
    }

    try {
      await rm(workDir, { recursive: true, force: true });
      await rm(runDir, { recursive: true, force: true });
    } catch {
      cleanup = "failed";
    }
    return {
      head: options.head,
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: new Date().toISOString(),
      cancelled,
      backend: backend.name,
      network: "isolated",
      limits,
      catalogRevision,
      checks: outcomes,
      logs,
      exported: { files: exported.files, bytes: exported.bytes },
      cleanup,
    };
  } catch (error) {
    await rm(runDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

interface CheckRunMarker {
  version: number;
  pid: number;
  startedAt: string;
  head: string;
}

function parseMarker(raw: string): CheckRunMarker | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const version = Reflect.get(value, "version");
  const pid = Reflect.get(value, "pid");
  const startedAt = Reflect.get(value, "startedAt");
  const head = Reflect.get(value, "head");
  if (version !== MARKER_VERSION || typeof pid !== "number" || !Number.isInteger(pid)) {
    return undefined;
  }
  if (typeof startedAt !== "string" || typeof head !== "string") return undefined;
  return { version, pid, startedAt, head };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && Reflect.get(error, "code") === "EPERM";
  }
}

export interface ReclaimReviewChecksOptions {
  root?: string;
  /** A live run older than this is presumed abandoned (PID reuse). */
  maxAgeMs?: number;
  now?: number;
  isAlive?: (pid: number) => boolean;
}

/**
 * Reclaim check environments left by a killed Runner (#416). A run removes its
 * own directory on every exit; only a hard crash or SIGKILL can leave one, and
 * this sweep is called at startup before new work. A live PID keeps its
 * environment, so two Runners sharing a state directory do not delete each
 * other's work.
 */
export async function reclaimAbandonedReviewChecks(
  options: ReclaimReviewChecksOptions = {},
): Promise<number> {
  const root = resolve(options.root ?? reviewCheckRoot());
  const maxAgeMs = options.maxAgeMs ?? 24 * 60 * 60 * 1000;
  const now = options.now ?? Date.now();
  const isAlive = options.isAlive ?? processAlive;
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    const path = join(root, entry);
    let stats;
    try {
      stats = statSync(path);
    } catch {
      continue;
    }
    let marker: CheckRunMarker | undefined;
    try {
      marker = parseMarker(await readFile(join(path, MARKER_FILE), "utf8"));
    } catch {
      // A run that crashed before writing its marker has no timestamp of its
      // own; its directory mtime is the best available age.
    }
    const started = marker === undefined ? Date.parse("invalid") : Date.parse(marker.startedAt);
    const ageMs = Number.isFinite(started) ? now - started : now - stats.mtimeMs;
    const live = marker !== undefined && isAlive(marker.pid);
    if (live && ageMs < maxAgeMs) continue;
    // An unmarked directory is likely a run that crashed before writing its
    // marker; keep it briefly so a concurrent creation is never torn down.
    if (marker === undefined && ageMs < maxAgeMs) continue;
    try {
      await rm(path, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Another process may have removed it first.
    }
  }
  return removed;
}

/** Default parent for check environments, used by startup and tests. */
export function reviewCheckRoot(): string {
  return join(stateDirectory(), "review-checks");
}

/** Build the support advertisement for one configuration (unsupported included). */
export function verificationSupportFor(
  config: ReviewChecksConfig | undefined,
  options: {
    backend: ConfinementBackend | undefined;
    prlimitPath: string | undefined;
    proof: ReviewCheckIsolationProof | undefined;
    reason?: string;
  },
): ReviewVerificationSupport {
  const checks = config === undefined ? [] : checkDeclarations(config);
  const catalogRevision = config === undefined ? undefined : reviewChecksCatalogRevision(config);
  const unsupported = (reason: string): ReviewVerificationSupport => ({
    version: REVIEW_SUPPORT_VERSION,
    supported: false,
    denialVerified: false,
    checks,
    ...(catalogRevision === undefined ? {} : { catalogRevision }),
    reason,
  });
  if (config === undefined || config.checks.length === 0) {
    return {
      version: REVIEW_SUPPORT_VERSION,
      supported: false,
      denialVerified: false,
      checks,
      ...(catalogRevision === undefined ? {} : { catalogRevision }),
      reason: "No approved checks are configured locally (checks.json).",
    };
  }
  if (options.backend === undefined) {
    return unsupported("No OS confinement backend (bubblewrap) is available on this Runner host.");
  }
  if (options.prlimitPath === undefined) {
    return unsupported(
      "prlimit (util-linux) is not available, so check resources cannot be bounded.",
    );
  }
  if (options.proof === undefined || !options.proof.verified) {
    return unsupported(
      options.reason ??
        options.proof?.failure ??
        "The check sandbox has not proved that it denies host access, sockets, credentials and Git state.",
    );
  }
  return {
    version: REVIEW_SUPPORT_VERSION,
    supported: true,
    mode: "isolated_checks",
    backend: options.proof.backend,
    network: "isolated",
    denialVerified: true,
    checks,
    limits: config.limits,
    catalogRevision,
  };
}

/** A progress listener is an observer; its failure must not abort the run. */
function emitProgress(
  handler: ((event: ReviewCheckProgress) => void) | undefined,
  event: ReviewCheckProgress,
): void {
  if (handler === undefined) return;
  try {
    handler(event);
  } catch {
    // A broken stream consumer must not discard completed check evidence.
  }
}

async function listenUnixSocket(path: string): Promise<Server> {
  return await new Promise<Server>((resolvePromise, reject) => {
    const server = createUnixServer((socket) => socket.destroy());
    server.once("error", reject);
    server.listen(path, () => resolvePromise(server));
  });
}

async function listenTcpSocket(): Promise<Server & { port: number }> {
  return await new Promise<Server & { port: number }>((resolvePromise, reject) => {
    const server = createTcpServer((socket) => socket.destroy());
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("no TCP address"));
        return;
      }
      resolvePromise(Object.assign(server, { port: address.port }));
    });
  });
}
