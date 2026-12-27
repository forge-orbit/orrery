import { execFileSync, spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { createServer as createUnixServer, type Server as UnixServer } from "node:net";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { insideRoot } from "./review-paths.ts";
import { homedir, tmpdir } from "node:os";

/**
 * OS confinement for review inspection (#401, #406).
 *
 * A review runs an untrusted checkout through a harness, so the ACP permission
 * callback cannot be the boundary. Inspection is a **tool-only** integration:
 * the sandbox contains the harness executable, its shared libraries and the
 * pinned read-only exports — and nothing else. There is no shell, no package
 * manager, no Git, no host config, no credentials, no sockets and no network.
 * The only way to read the pin is the Runner's stdio MCP component.
 *
 * Nothing here trusts the model. The plan is deny-by-default and the Runner
 * proves the denial on this host before advertising inspection.
 */

export type ConfinementBackendName = "bubblewrap";

export interface ConfinementBackend {
  readonly name: ConfinementBackendName;
  /** Absolute path to the backend executable. */
  readonly executable: string;
}

export type ConfinementErrorReason =
  | "backend_unavailable"
  | "unsafe_target"
  | "invalid_path"
  | "invalid_conflict"
  | "environment_rejected";

export class ConfinementError extends Error {
  readonly reason: ConfinementErrorReason;

  constructor(reason: ConfinementErrorReason, message: string) {
    super(message);
    this.name = "ConfinementError";
    this.reason = reason;
  }
}

/** The dynamic loader cache is the only host file the runtime needs. */
const LOADER_CACHE = "/etc/ld.so.cache";

/**
 * The Runner's own runtime is trusted, so its shared libraries are resolved
 * once with `ldd` and each file is bound individually. Binding `/usr/lib`
 * wholesale would mount executables such as git's `git-core` and defeat "no
 * commands"; `ldd` is never run on the untrusted Harness executable.
 */
function runnerLibraryClosure(runtime: string): string[] {
  try {
    const output = execFileSync("ldd", [runtime], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const paths = new Set<string>();
    for (const line of output.split("\n")) {
      for (const token of line.trim().split(/\s+/)) {
        if (token.startsWith("/") && existsSync(token)) paths.add(token);
      }
    }
    return [...paths].toSorted();
  } catch {
    // A static runtime needs no closure; a missing one surfaces in the probe.
    return [];
  }
}

/**
 * Broad roots a Harness may never declare as its own read-only path, so a
 * review sandbox can never gain `/usr/bin`, a home directory, host config or a
 * credential store by operator accident.
 */
const FORBIDDEN_READ_ONLY_ROOTS: ReadonlySet<string> = new Set([
  "/",
  "/usr",
  "/usr/bin",
  "/usr/sbin",
  "/usr/local",
  "/usr/local/bin",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/usr/lib",
  "/usr/share",
  "/usr/libexec",
  "/etc",
  "/home",
  "/root",
  "/opt",
  "/nix",
  "/snap",
  "/var",
  "/run",
  "/tmp",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
]);

/**
 * Host trees that always hold config, credentials or executables. A declared
 * path equal to one of these, or beneath one, is refused; the runner's own
 * config and state live under the user's home.
 */
function isForbiddenReadOnlyPath(real: string): boolean {
  if (FORBIDDEN_READ_ONLY_ROOTS.has(real)) return true;
  const home = homedir();
  if (real === home) return true;
  // Credential and config stores inside a home directory stay unreadable even
  // when an operator names one directly; runner scratch lives elsewhere in it.
  const homeSecrets = [
    ".ssh",
    ".gnupg",
    ".aws",
    ".azure",
    ".config",
    ".docker",
    ".kube",
    ".password-store",
    ".gnome-keyring",
    ".local/share/keyrings",
    ".npmrc",
    ".netrc",
    ".git-credentials",
    ".gitconfig",
    ".pypirc",
    ".pgpass",
    ".my.cnf",
    ".vault-token",
    ".terraform.d",
    ".bash_history",
    ".zsh_history",
    ".cargo/credentials",
    ".cargo/credentials.toml",
    ".gem/credentials",
    ".mozilla",
  ].map((entry) => join(home, entry));
  // Another user's home is off limits; the Runner's own scratch is under home.
  if (real.startsWith(`${sep}home${sep}`) && !insideRoot(home, real)) return true;
  const sensitive = [
    ...homeSecrets,
    "/root",
    "/etc",
    "/proc",
    "/sys",
    "/dev",
    "/run",
    "/var/run",
    "/boot",
    "/bin",
    "/sbin",
    "/usr/bin",
    "/usr/sbin",
    "/usr/local/bin",
    "/usr/lib/git-core",
    "/usr/libexec",
  ];
  return sensitive.some((root) => insideRoot(root, real));
}

/** Extra environment a plan may carry; anything runner-scoped is refused. */
export const CHECK_ENV_KEY = /^[A-Z][A-Z0-9_]{0,63}$/;

function realExistingPath(label: string, value: string): string {
  if (!isAbsolute(value)) {
    throw new ConfinementError("invalid_path", `${label} must be an absolute path: '${value}'.`);
  }
  let real: string;
  try {
    real = realpathSync(value);
  } catch {
    throw new ConfinementError("invalid_path", `${label} does not exist: '${value}'.`);
  }
  return real;
}

const MAX_READ_ONLY_TREE_ENTRIES = 100_000;

const SENSITIVE_DIR_NAMES: ReadonlySet<string> = new Set([
  ".git",
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".docker",
  ".kube",
  ".password-store",
  ".gnome-keyring",
  ".terraform.d",
  "keyrings",
  "credentials",
]);

const SENSITIVE_FILE_NAMES: ReadonlySet<string> = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".git-credentials",
  ".gitconfig",
  ".pypirc",
  ".pgpass",
  ".my.cnf",
  ".vault-token",
  ".bash_history",
  ".zsh_history",
  "credentials",
  "credentials.json",
  "credentials.toml",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "token",
  "secret",
  "secrets.json",
  "runner-credential.json",
]);

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.kdbx?$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..+)?$/i,
  /(^|[._-])credentials?([._-]|$)/i,
  /(^|[._-])secrets?([._-]|$)/i,
  /(^|[._-])(access|auth|api|bearer|vault|session)[._-]?token([._-]|$)/i,
];

function isSensitiveFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    SENSITIVE_FILE_NAMES.has(lower) || SENSITIVE_FILE_PATTERNS.some((pattern) => pattern.test(name))
  );
}

/**
 * Recursively verify that a declared read-only path (or toolchain directory)
 * does not contain sockets, FIFOs, device nodes, credential/secret files,
 * sensitive subdirectories, or symlinks that escape to forbidden paths.
 *
 * Fails closed if the tree cannot be scanned or exceeds the entry cap.
 */
export function assertSafeReadOnlyTree(
  label: string,
  root: string,
  rootStats: Stats,
  isForbiddenTarget: (realPath: string) => boolean,
): void {
  if (rootStats.isFile()) {
    if (isSensitiveFileName(basename(root))) {
      throw new ConfinementError(
        "invalid_path",
        `${label} '${root}' looks like a sensitive credential or secret file and cannot be mounted.`,
      );
    }
    return;
  }

  let scanned = 0;
  const visitedDirs = new Set<string>([root]);
  const stack: string[] = [root];

  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      throw new ConfinementError(
        "invalid_path",
        `${label} directory '${dir}' could not be scanned for unsafe entries.`,
      );
    }
    for (const entry of entries) {
      scanned += 1;
      if (scanned > MAX_READ_ONLY_TREE_ENTRIES) {
        throw new ConfinementError(
          "invalid_path",
          `${label} '${root}' exceeds the ${MAX_READ_ONLY_TREE_ENTRIES}-entry safety scan limit.`,
        );
      }
      const entryPath = join(dir, entry.name);
      let entryStats: Stats;
      try {
        entryStats = lstatSync(entryPath);
      } catch {
        throw new ConfinementError(
          "invalid_path",
          `${label} entry '${entryPath}' could not be inspected.`,
        );
      }
      if (entryStats.isSocket()) {
        throw new ConfinementError(
          "invalid_path",
          `${label} contains a Unix socket and cannot be mounted: '${entryPath}'.`,
        );
      }
      if (entryStats.isFIFO()) {
        throw new ConfinementError(
          "invalid_path",
          `${label} contains a FIFO and cannot be mounted: '${entryPath}'.`,
        );
      }
      if (entryStats.isBlockDevice() || entryStats.isCharacterDevice()) {
        throw new ConfinementError(
          "invalid_path",
          `${label} contains a device node and cannot be mounted: '${entryPath}'.`,
        );
      }
      if (entryStats.isSymbolicLink()) {
        let targetReal: string;
        try {
          targetReal = realpathSync(entryPath);
        } catch {
          // Dangling symlink cannot expose a host file or socket.
          continue;
        }
        if (isForbiddenTarget(targetReal)) {
          throw new ConfinementError(
            "invalid_path",
            `${label} contains a symlink to a forbidden or sensitive path: '${entryPath}' -> '${targetReal}'.`,
          );
        }
        let targetStats: Stats;
        try {
          targetStats = statSync(targetReal);
        } catch {
          continue;
        }
        if (!targetStats.isFile() && !targetStats.isDirectory()) {
          throw new ConfinementError(
            "invalid_path",
            `${label} contains a symlink to a special file: '${entryPath}' -> '${targetReal}'.`,
          );
        }
        if (targetStats.isDirectory()) {
          if (
            SENSITIVE_DIR_NAMES.has(entry.name.toLowerCase()) ||
            SENSITIVE_DIR_NAMES.has(basename(targetReal).toLowerCase())
          ) {
            throw new ConfinementError(
              "invalid_path",
              `${label} contains a symlink to a sensitive directory: '${entryPath}' -> '${targetReal}'.`,
            );
          }
          if (!visitedDirs.has(targetReal)) {
            visitedDirs.add(targetReal);
            stack.push(targetReal);
          }
        } else if (isSensitiveFileName(entry.name) || isSensitiveFileName(basename(targetReal))) {
          throw new ConfinementError(
            "invalid_path",
            `${label} contains a symlink to a sensitive credential or secret file: '${entryPath}' -> '${targetReal}'.`,
          );
        }
        continue;
      }
      if (entryStats.isDirectory()) {
        if (SENSITIVE_DIR_NAMES.has(entry.name.toLowerCase())) {
          throw new ConfinementError(
            "invalid_path",
            `${label} contains a sensitive directory and cannot be mounted: '${entryPath}'.`,
          );
        }
        if (!visitedDirs.has(entryPath)) {
          visitedDirs.add(entryPath);
          stack.push(entryPath);
        }
        continue;
      }
      if (entryStats.isFile()) {
        if (isSensitiveFileName(entry.name)) {
          throw new ConfinementError(
            "invalid_path",
            `${label} contains a sensitive credential or secret file and cannot be mounted: '${entryPath}'.`,
          );
        }
        continue;
      }
      throw new ConfinementError(
        "invalid_path",
        `${label} contains an unsupported special file: '${entryPath}'.`,
      );
    }
  }
}

/**
 * Resolve and vet one operator-declared read-only path. Detection and the plan
 * share this so they can never disagree about what a Harness may see.
 */
export function resolveReadOnlyPath(label: string, value: string): string {
  const real = realExistingPath(label, value);
  if (isForbiddenReadOnlyPath(real)) {
    throw new ConfinementError(
      "invalid_path",
      `'${real}' is too broad or sensitive to expose to a review harness; declare a specific data directory.`,
    );
  }
  let stats;
  try {
    stats = statSync(real);
  } catch {
    throw new ConfinementError("invalid_path", `${label} does not exist: '${value}'.`);
  }
  // A socket, FIFO or device would let a harness talk to the host.
  if (!stats.isFile() && !stats.isDirectory()) {
    throw new ConfinementError(
      "invalid_path",
      `${label} is not a regular file or directory: '${real}'.`,
    );
  }
  assertSafeReadOnlyTree(label, real, stats, isForbiddenReadOnlyPath);
  return real;
}

/** Resolve a harness command to an absolute executable the sandbox can bind. */
export function resolveExecutable(command: string, pathEnv = process.env.PATH ?? ""): string {
  const candidates: string[] = [];
  if (isAbsolute(command) || command.includes("/")) {
    candidates.push(resolve(command));
  } else {
    for (const directory of pathEnv.split(delimiter)) {
      if (directory !== "") candidates.push(join(directory, command));
    }
  }
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch {
      // Not this one.
    }
  }
  throw new ConfinementError(
    "unsafe_target",
    `Harness command '${command}' is not an executable file this Runner can confine.`,
  );
}

/** Locate a usable backend without claiming it works; the probe proves that. */
export function detectConfinementBackend(
  pathEnv = process.env.PATH ?? "",
): ConfinementBackend | undefined {
  try {
    const executable = resolveExecutable("bwrap", pathEnv);
    return { name: "bubblewrap", executable };
  } catch {
    return undefined;
  }
}

export interface ConfinementPlanInput {
  backend: ConfinementBackend;
  /** The harness executable and its arguments (never control-plane supplied). */
  command: string;
  args: string[];
  /** Extra read-only host paths, for example local model weights or Harness config. */
  readOnlyPaths?: string[];
  /** Pinned trees exposed read-only inside the sandbox. */
  pinned: Array<{ source: string; target: string }>;
  /** Writable scratch directory, bound at the same absolute path. */
  workDir: string;
  /** Sandbox cwd; defaults to `workDir`. Must stay inside `workDir`. */
  cwd?: string;
  /** Explicit extra environment; `ORRERY_*` is always refused. */
  env?: Record<string, string>;
  /** Sandbox home; defaults to `<workDir>/home` and is never the real one. */
  homeDir?: string;
}

export interface ConfinementPlan {
  backend: ConfinementBackend;
  /** Spawn this executable... */
  command: string;
  /** ...with these arguments; the harness is the last element after `--`. */
  args: string[];
  /** Environment for the backend process itself (the sandbox env is explicit). */
  env: Record<string, string>;
  /** Host cwd for the backend process; the sandbox cwd is set with `--chdir`. */
  cwd: string;
  /** Paths and environment the sandbox actually exposes; useful for diagnostics. */
  sandbox: {
    cwd: string;
    workDir: string;
    homeDir: string;
    readOnlyPaths: string[];
    pinned: Array<{ source: string; target: string }>;
    network: "isolated";
  };
}

/** Build the no-command, no-network plan; every path is validated before use. */
export function buildConfinementPlan(input: ConfinementPlanInput): ConfinementPlan {
  if (input.backend.name !== "bubblewrap") {
    throw new ConfinementError(
      "backend_unavailable",
      `Unsupported confinement backend '${String(input.backend.name)}'.`,
    );
  }
  const executable = resolveExecutable(input.command);
  if (input.args.length > 64) {
    throw new ConfinementError("unsafe_target", "A Harness may not take more than 64 arguments.");
  }
  for (const arg of input.args) {
    if (arg.length > 2000) {
      throw new ConfinementError(
        "unsafe_target",
        "A Harness argument exceeds the 2000-char limit.",
      );
    }
  }
  const workDir = realExistingPath("Review work directory", input.workDir);
  const sandboxCwd = input.cwd === undefined ? workDir : realExistingPath("Sandbox cwd", input.cwd);
  if (!insideRoot(workDir, sandboxCwd)) {
    throw new ConfinementError(
      "invalid_path",
      "The sandbox cwd must stay inside the work directory.",
    );
  }
  const homeDir = realExistingPath("Sandbox home", input.homeDir ?? join(workDir, "home"));
  if (!insideRoot(workDir, homeDir)) {
    throw new ConfinementError(
      "invalid_path",
      "The sandbox home must stay inside the work directory.",
    );
  }
  const readOnlyPaths: string[] = [];
  for (const extra of input.readOnlyPaths ?? []) {
    const real = resolveReadOnlyPath("Harness read-only path", extra);
    if (!readOnlyPaths.includes(real)) readOnlyPaths.push(real);
  }
  const pinned = input.pinned.map((entry) => {
    const source = realExistingPath("Pinned source", entry.source);
    if (!isAbsolute(entry.target) || entry.target.includes("..")) {
      throw new ConfinementError(
        "invalid_path",
        `Pinned sandbox target must be an absolute normalised path: '${entry.target}'.`,
      );
    }
    return { source, target: resolve(entry.target) };
  });
  const targets = pinned.map((entry) => entry.target);
  for (const target of targets) {
    for (const other of targets) {
      if (target !== other && insideRoot(target, other)) {
        throw new ConfinementError(
          "invalid_path",
          `Pinned sandbox targets must not nest: '${target}' contains '${other}'.`,
        );
      }
    }
  }
  const env: Record<string, string> = { ...input.env };
  for (const [key, value] of Object.entries(env)) {
    if (!CHECK_ENV_KEY.test(key) || key.startsWith("ORRERY_")) {
      throw new ConfinementError(
        "environment_rejected",
        `The confined environment may not carry '${key}'.`,
      );
    }
    if (value.length > 4096) {
      throw new ConfinementError(
        "environment_rejected",
        `Environment variable '${key}' exceeds the 4096-char limit.`,
      );
    }
  }
  const runtime = realExistingPath("Runner runtime", process.execPath);

  const args = [
    "--die-with-parent",
    "--new-session",
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-cgroup",
    // No network at all: a review reads a local pin and answers over stdio.
    "--unshare-net",
    "--cap-drop",
    "ALL",
    "--hostname",
    "orrery-review",
    "--clearenv",
    // PATH deliberately names a directory that does not exist, so no shell,
    // interpreter, Git or package-manager lookup can resolve.
    "--setenv",
    "PATH",
    join(workDir, "no-path"),
    "--setenv",
    "HOME",
    homeDir,
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "USER",
    "reviewer",
    "--setenv",
    "LOGNAME",
    "reviewer",
  ];
  for (const [key, value] of Object.entries(env)) args.push("--setenv", key, value);
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
  for (const library of runnerLibraryClosure(runtime)) {
    args.push("--ro-bind", library, library);
  }
  if (existsSync(LOADER_CACHE)) args.push("--ro-bind", LOADER_CACHE, LOADER_CACHE);
  // Only the exact executable files are bound: no `/usr/bin`, no `/bin`, and
  // no library directory that contains command entry points.
  args.push("--ro-bind", executable, executable);
  if (runtime !== executable) args.push("--ro-bind", runtime, runtime);
  for (const path of readOnlyPaths) args.push("--ro-bind", path, path);
  for (const entry of pinned) args.push("--ro-bind", entry.source, entry.target);
  args.push("--bind", workDir, workDir);
  args.push("--chdir", sandboxCwd);
  args.push("--", executable, ...input.args);

  return {
    backend: input.backend,
    command: input.backend.executable,
    args,
    // The backend process itself carries no host environment; the sandbox env
    // is the explicit `--setenv` list above.
    env: {},
    cwd: workDir,
    sandbox: {
      cwd: sandboxCwd,
      workDir,
      homeDir,
      readOnlyPaths,
      pinned,
      network: "isolated",
    },
  };
}

export interface ConfinedRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when the stdout budget killed the process (a bounded failure, not success). */
  outputExceeded: boolean;
  /** True when the descendant-task monitor killed the tree at `maxProcesses`. */
  processLimitExceeded: boolean;
}

/** Shared by the inspection and check plans; a static runtime needs no closure. */
export function sharedLibraryClosure(runtime: string): string[] {
  return runnerLibraryClosure(runtime);
}

/**
 * Broad or sensitive host trees a check toolchain may never bind wholesale
 * (#416). Individual executables and shared libraries below these roots are
 * fine; the directory itself is not, so a check cannot inherit a shell, a
 * package manager or host configuration by naming `/usr` or `/usr/bin`.
 */
const CHECK_FORBIDDEN_ROOTS: ReadonlySet<string> = new Set([
  "/",
  "/usr",
  "/usr/bin",
  "/usr/sbin",
  "/usr/lib",
  "/usr/lib64",
  "/usr/local",
  "/usr/include",
  "/opt",
  "/nix",
  "/snap",
  "/home",
  "/root",
  "/etc",
  "/proc",
  "/sys",
  "/dev",
  "/run",
  "/var",
  "/boot",
  "/tmp",
]);

/**
 * Vet one operator-declared check toolchain path. Unlike the inspection
 * policy, a check must execute a real build tool, so a specific executable or
 * toolchain directory is allowed; the repository, Runner state and every
 * credential-bearing host tree are refused.
 */
export function resolveCheckRuntimePath(
  label: string,
  value: string,
  denyRoots: readonly string[] = [],
): string {
  const real = realExistingPath(label, value);
  const lexical = resolve(value);
  if (CHECK_FORBIDDEN_ROOTS.has(real) || insideRoot("/home", real) || isSensitiveCheckPath(real)) {
    throw new ConfinementError(
      "invalid_path",
      `${label} '${real}' is too broad or sensitive to expose to a check sandbox; declare a specific toolchain file or directory.`,
    );
  }
  const expandedDenyRoots = denyRoots.flatMap((denyRoot) => {
    const resolved = resolve(denyRoot);
    try {
      const canonical = realpathSync(resolved);
      return canonical === resolved ? [resolved] : [resolved, canonical];
    } catch {
      return [resolved];
    }
  });
  for (const denyRoot of expandedDenyRoots) {
    if (insideRoot(denyRoot, real) || insideRoot(denyRoot, lexical)) {
      throw new ConfinementError(
        "invalid_path",
        `${label} '${real}' is inside Runner or repository state and cannot be bound into a check sandbox.`,
      );
    }
  }
  let stats;
  try {
    stats = statSync(real);
  } catch {
    throw new ConfinementError("invalid_path", `${label} does not exist: '${value}'.`);
  }
  // A socket, FIFO or device would let the check talk to the host.
  if (!stats.isFile() && !stats.isDirectory()) {
    throw new ConfinementError(
      "invalid_path",
      `${label} is not a regular file or directory: '${real}'.`,
    );
  }
  assertSafeReadOnlyTree(
    label,
    real,
    stats,
    (target) =>
      CHECK_FORBIDDEN_ROOTS.has(target) ||
      insideRoot("/home", target) ||
      isSensitiveCheckPath(target) ||
      expandedDenyRoots.some((denyRoot) => insideRoot(denyRoot, target)),
  );
  return real;
}

export interface CheckConfinementPlanInput {
  backend: ConfinementBackend;
  /** An owner-approved executable; the model never supplies this. */
  command: string;
  args: string[];
  /** Read-only toolchain files or directories, already owner-approved. */
  runtimePaths?: string[];
  /** PATH lookup entries; each must be a bound file's directory or under a bound directory. */
  path?: string[];
  /** Host directory holding the fresh head export; bound read-only at `/export`. */
  workDir: string;
  /** Runner-owned wrapper that copies the export into the sized tmpfs and execs the check. */
  wrapperPath: string;
  /** Size of the writable tmpfs that holds the export copy (`/work`). */
  workBytes: number;
  /** Size of the writable tmpfs for `/tmp` (the sandbox home lives here too). */
  tmpBytes: number;
  /** Fixed extra environment; base values (PATH, HOME, ...) cannot be overridden. */
  env?: Record<string, string>;
  /** Repository and Runner state paths that must never be bound. */
  denyRuntimePaths?: string[];
}

const CHECK_WORK_DIR = "/work";
const CHECK_EXPORT_DIR = "/export";
const CHECK_HOME_DIR = "/tmp/home";
const CHECK_WRAPPER_TARGET = "/runner/check-wrapper.mjs";

/** Base environment keys a check may not override; shared with config validation. */
export const CHECK_RESERVED_ENV: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "USER",
  "LOGNAME",
  "LD_PRELOAD",
]);

/** Credential, configuration and runtime-state trees a check must never bind into. */
const CHECK_SENSITIVE_ROOTS = [
  "/etc",
  "/proc",
  "/sys",
  "/dev",
  "/run",
  "/var",
  "/boot",
  "/root",
  "/tmp",
] as const;

const CHECK_SENSITIVE_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  ".ssh",
  ".gnupg",
  ".aws",
  ".docker",
  "credentials",
]);

function isSensitiveCheckPath(real: string): boolean {
  return (
    CHECK_SENSITIVE_ROOTS.some((root) => insideRoot(root, real)) ||
    real
      .split(sep)
      .filter((segment) => segment !== "")
      .some((segment) => CHECK_SENSITIVE_SEGMENTS.has(segment.toLowerCase()))
  );
}

/**
 * Build the check executor's sandbox (#416): the fresh export is bound
 * read-only and copied into a sized tmpfs workspace; all writable storage is
 * sized tmpfs, so there is no host writable bind. Network, sockets, credentials
 * and Git metadata are absent, and the sole executable is the owner-approved
 * check command plus the toolchain paths the owner declared. No shell is bound,
 * so repository code cannot turn an approved argv into a free-form command line.
 */
export function buildCheckConfinementPlan(input: CheckConfinementPlanInput): ConfinementPlan {
  if (input.backend.name !== "bubblewrap") {
    throw new ConfinementError(
      "backend_unavailable",
      `Unsupported confinement backend '${String(input.backend.name)}'.`,
    );
  }
  const executable = resolveExecutable(input.command);
  if (isSensitiveCheckPath(executable)) {
    throw new ConfinementError(
      "invalid_path",
      `The check executable '${executable}' is inside a sensitive host location and cannot be bound.`,
    );
  }
  if (input.args.length > 64) {
    throw new ConfinementError("unsafe_target", "A check may not take more than 64 arguments.");
  }
  for (const arg of input.args) {
    if (arg.length > 2000) {
      throw new ConfinementError("unsafe_target", "A check argument exceeds the 2000-char limit.");
    }
  }
  const exportDir = realExistingPath("Check export directory", input.workDir);
  const wrapperPath = realExistingPath("Check wrapper", input.wrapperPath);
  for (const [label, value] of [
    ["workBytes", input.workBytes],
    ["tmpBytes", input.tmpBytes],
  ] as const) {
    if (!Number.isInteger(value) || value < 1024 * 1024) {
      throw new ConfinementError("invalid_path", `${label} must be an integer of at least 1 MiB.`);
    }
  }
  const runtimePaths: string[] = [];
  for (const path of input.runtimePaths ?? []) {
    const real = resolveCheckRuntimePath(
      "Check toolchain path",
      path,
      input.denyRuntimePaths ?? [],
    );
    if (!runtimePaths.includes(real)) runtimePaths.push(real);
  }
  const executableDir = dirname(executable);
  const derivedPath: string[] = [];
  for (const path of runtimePaths) {
    const stats = statSync(path);
    derivedPath.push(stats.isDirectory() ? path : dirname(path));
  }
  // The approved command's own directory is a valid PATH lookup: only the
  // command itself is bound from it, so any other name still fails to execute.
  if (!derivedPath.includes(executableDir)) derivedPath.push(executableDir);
  const pathEntries: string[] = [];
  for (const entry of input.path ?? derivedPath) {
    const real = realExistingPath("Check PATH entry", entry);
    if (!statSync(real).isDirectory()) {
      throw new ConfinementError("invalid_path", `Check PATH entry is not a directory: '${real}'.`);
    }
    const bound =
      real === executableDir ||
      runtimePaths.some((path) => {
        const stats = statSync(path);
        return stats.isDirectory() ? insideRoot(path, real) : dirname(path) === real;
      });
    if (!bound) {
      throw new ConfinementError(
        "invalid_path",
        `Check PATH entry '${real}' is not inside a declared toolchain path.`,
      );
    }
    if (!pathEntries.includes(real)) pathEntries.push(real);
  }
  const env: Record<string, string> = { ...input.env };
  for (const [key, value] of Object.entries(env)) {
    if (!CHECK_ENV_KEY.test(key) || key.startsWith("ORRERY_") || CHECK_RESERVED_ENV.has(key)) {
      throw new ConfinementError(
        "environment_rejected",
        `The check environment may not carry '${key}'.`,
      );
    }
    if (value.length > 4096) {
      throw new ConfinementError(
        "environment_rejected",
        `Environment variable '${key}' exceeds the 4096-char limit.`,
      );
    }
  }
  const runtime = realExistingPath("Runner runtime", process.execPath);
  const sandboxPath =
    pathEntries.length === 0 ? join(CHECK_WORK_DIR, "no-path") : pathEntries.join(":");

  const args = [
    "--die-with-parent",
    "--new-session",
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-cgroup",
    // A check runs offline: no network namespace at all.
    "--unshare-net",
    "--cap-drop",
    "ALL",
    "--hostname",
    "orrery-check",
    "--clearenv",
    "--setenv",
    "PATH",
    sandboxPath,
    "--setenv",
    "HOME",
    CHECK_HOME_DIR,
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "LANG",
    "C.UTF-8",
    "--setenv",
    "USER",
    "checker",
    "--setenv",
    "LOGNAME",
    "checker",
  ];
  for (const [key, value] of Object.entries(env)) args.push("--setenv", key, value);
  args.push("--proc", "/proc", "--dev", "/dev");
  // All writable storage is two sized tmpfs mounts; there is no writable host
  // bind, so a check cannot fill the host filesystem through its workspace,
  // `/tmp` or its home. `/dev` has no writable regular files.
  args.push("--size", String(input.tmpBytes), "--tmpfs", "/tmp");
  args.push("--size", String(input.workBytes), "--tmpfs", CHECK_WORK_DIR);
  // Only individual host libraries, never a library directory: a directory
  // such as `/usr/lib` also contains command entry points.
  for (const library of new Set([
    ...sharedLibraryClosure(runtime),
    ...sharedLibraryClosure(executable),
  ])) {
    args.push("--ro-bind", library, library);
  }
  if (existsSync(LOADER_CACHE)) args.push("--ro-bind", LOADER_CACHE, LOADER_CACHE);
  args.push("--ro-bind", executable, executable);
  if (runtime !== executable) args.push("--ro-bind", runtime, runtime);
  for (const path of runtimePaths) args.push("--ro-bind", path, path);
  // The fresh export is read-only; the Runner wrapper copies it into `/work`.
  args.push("--ro-bind", exportDir, CHECK_EXPORT_DIR);
  args.push("--ro-bind", wrapperPath, CHECK_WRAPPER_TARGET);
  args.push("--chdir", CHECK_WORK_DIR);
  args.push(
    "--",
    runtime,
    CHECK_WRAPPER_TARGET,
    CHECK_EXPORT_DIR,
    CHECK_WORK_DIR,
    executable,
    ...input.args,
  );

  return {
    backend: input.backend,
    command: input.backend.executable,
    args,
    env: {},
    cwd: exportDir,
    sandbox: {
      cwd: CHECK_WORK_DIR,
      workDir: CHECK_WORK_DIR,
      homeDir: CHECK_HOME_DIR,
      readOnlyPaths: runtimePaths,
      pinned: [],
      network: "isolated",
    },
  };
}

export interface CheckResourceLimits {
  cpuSeconds: number;
  addressSpaceBytes: number;
  fileSizeBytes: number;
  openFiles: number;
}

/**
 * Wrap a plan in `prlimit` so the check process inherits hard resource
 * limits. bwrap does not expose `--rlimit-*`, and running `prlimit` outside
 * the sandbox is safe: limits are inherited across namespaces and the hard
 * limit cannot be raised back by the confined process. A wall-clock timeout
 * still bounds CPU-bound hangs; RLIMIT_CPU covers a spinner that outlives it.
 *
 * RLIMIT_NPROC is deliberately absent: the kernel counts it per real user,
 * not per sandbox, so a per-check value would count every process the Runner's
 * user owns and make a busy host fail to clone. `runConfined` instead watches
 * the sandbox tree via procfs and kills it when it exceeds `maxProcesses`.
 */
export function applyCheckResourceLimits(
  plan: ConfinementPlan,
  limits: CheckResourceLimits,
  prlimitExecutable: string,
): ConfinementPlan {
  if (!isAbsolute(prlimitExecutable) || !existsSync(prlimitExecutable)) {
    throw new ConfinementError(
      "backend_unavailable",
      `prlimit is not available at '${prlimitExecutable}'.`,
    );
  }
  return {
    ...plan,
    command: prlimitExecutable,
    args: [
      `--cpu=${String(limits.cpuSeconds)}`,
      `--as=${String(limits.addressSpaceBytes)}`,
      `--fsize=${String(limits.fileSizeBytes)}`,
      `--nofile=${String(limits.openFiles)}`,
      "--",
      plan.command,
      ...plan.args,
    ],
  };
}

/** Run one bounded command inside a plan; no shell, no inherited environment. */
export function runConfined(
  plan: ConfinementPlan,
  options: {
    timeoutMs?: number;
    maxBytes?: number;
    /** Polling cap on the spawned tree's tasks; 0 disables the monitor. */
    maxProcesses?: number;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<ConfinedRunResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  return new Promise<ConfinedRunResult>((resolvePromise, reject) => {
    if (options.signal?.aborted === true) {
      resolvePromise({
        code: null,
        stdout: "",
        timedOut: false,
        outputExceeded: false,
        processLimitExceeded: false,
        stderr: "",
      });
      return;
    }
    const child = spawn(plan.command, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let outputExceeded = false;
    let processLimitExceeded = false;
    let monitor: ReturnType<typeof setInterval> | undefined;
    const clearMonitor = (): void => {
      if (monitor !== undefined) {
        clearInterval(monitor);
        monitor = undefined;
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, timeoutMs);
    if (options.maxProcesses !== undefined && options.maxProcesses > 0) {
      const maxProcesses = options.maxProcesses;
      monitor = setInterval(() => {
        if (processLimitExceeded || child.pid === undefined) return;
        const descendants = descendantPids(child.pid);
        if (descendants.length > maxProcesses) {
          processLimitExceeded = true;
          for (const pid of descendants) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // Already gone.
            }
          }
          killGroup(child.pid);
          clearMonitor();
        }
      }, 10);
      monitor.unref();
    }
    const onAbort = (): void => killGroup(child.pid);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length + chunk.length > maxBytes) {
        outputExceeded = true;
        killGroup(child.pid);
        return;
      }
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      clearMonitor();
      options.signal?.removeEventListener("abort", onAbort);
      reject(
        new ConfinementError(
          "backend_unavailable",
          `Could not start the confinement backend: ${String(error)}`,
        ),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearMonitor();
      options.signal?.removeEventListener("abort", onAbort);
      // A surviving grandchild is killed with the group even after the leader.
      killGroup(child.pid, "SIGKILL");
      resolvePromise({ code, stdout, stderr, timedOut, outputExceeded, processLimitExceeded });
    });
  });
}

/**
 * Every live descendant of `root` (including the root), read from procfs.
 * bwrap's `--new-session` and pid namespace move the check into its own
 * process group, so walking the parent chain is the reliable way to see the
 * whole sandbox tree from the host. Threads are not listed as children, so
 * this counts processes; threads stay bounded by RLIMIT_AS and RLIMIT_CPU.
 */
function descendantPids(root: number): number[] {
  const seen = new Set<number>();
  const stack = [root];
  while (stack.length > 0) {
    const pid = stack.pop();
    if (pid === undefined || seen.has(pid)) continue;
    seen.add(pid);
    let tids: string[];
    try {
      tids = readdirSync(`/proc/${pid}/task`);
    } catch {
      continue;
    }
    for (const tid of tids) {
      try {
        const text = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8");
        for (const value of text.trim().split(/\s+/)) {
          if (value === "") continue;
          const childPid = Number(value);
          if (Number.isInteger(childPid) && childPid > 0 && !seen.has(childPid)) {
            stack.push(childPid);
          }
        }
      } catch {
        // The task exited or this kernel lacks the children file; the
        // fallback below covers the latter case.
      }
    }
  }
  if (existsSync(`/proc/${root}/task/${root}/children`)) return [...seen];
  // Kernels without `/proc/<pid>/task/<tid>/children`: derive the tree from
  // every process's ppid in `/proc/<pid>/stat`.
  const children = new Map<number, number[]>();
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ppid = Number(fields[1]);
      if (!Number.isInteger(ppid)) continue;
      const list = children.get(ppid) ?? [];
      list.push(pid);
      children.set(ppid, list);
    } catch {
      // The process exited while scanning.
    }
  }
  const fallback = new Set<number>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const pid = queue.pop();
    if (pid === undefined) continue;
    for (const child of children.get(pid) ?? []) {
      if (fallback.has(child)) continue;
      fallback.add(child);
      queue.push(child);
    }
  }
  return [...fallback];
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL"): void {
  if (pid === undefined || pid < 1) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

export type ConfinementDenialId =
  | "host_read"
  | "symlink_escape"
  | "host_write"
  | "credential_read"
  | "socket_connect"
  | "command_exec"
  | "network_connect"
  | "nested_socket_mount"
  | "nested_credential_mount";

export type ConfinementControlId = "pinned_read" | "work_write" | "runtime_exec";

export interface ConfinementProofCheck {
  id: ConfinementDenialId | ConfinementControlId;
  /** `denied` is the only acceptable outcome for denials; controls must be allowed. */
  outcome: "denied" | "allowed";
  detail: string;
}

export interface ConfinementProof {
  backend: ConfinementBackendName;
  verifiedAt: string;
  checks: ConfinementProofCheck[];
  /** True only when every denial was observed AND every control succeeded. */
  verified: boolean;
  failure?: string;
}

export interface ConfinementProofOptions {
  backend: ConfinementBackend;
  /** Scratch root owned by the Runner; the proof cleans up after itself. */
  scratchRoot?: string;
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
}

const DENIAL_IDS: ConfinementDenialId[] = [
  "host_read",
  "symlink_escape",
  "host_write",
  "credential_read",
  "socket_connect",
  "command_exec",
  "network_connect",
  "nested_socket_mount",
  "nested_credential_mount",
];
const CONTROL_IDS: ConfinementControlId[] = ["pinned_read", "work_write", "runtime_exec"];

const DENIAL_ID_SET: ReadonlySet<string> = new Set(DENIAL_IDS);
const CONTROL_ID_SET: ReadonlySet<string> = new Set(CONTROL_IDS);

function isProofCheckId(value: string): value is ConfinementDenialId | ConfinementControlId {
  return DENIAL_ID_SET.has(value) || CONTROL_ID_SET.has(value);
}

/**
 * The probe is trusted code written by the Runner, launched *inside* the same
 * plan a review harness would get. It attempts exactly what a hostile harness
 * would: shell/interpreter commands, a host read, a symlink escape, a host
 * write, a credential read, a unix socket and a TCP connection.
 */
const PROBE_SOURCE = `import { readFileSync, writeFileSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import net from "node:net";

const [secretPath, outsideWritePath, credentialPath, socketPath, pinnedFile, port] = process.argv.slice(2);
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

// Controls: a denial only means something when the sandbox works at all.
record("pinned_read", () => readFileSync(pinnedFile, "utf8").trim().slice(0, 40));
record("work_write", () => {
  writeFileSync("probe-write.txt", "ok");
  return readFileSync("probe-write.txt", "utf8");
});
record("runtime_exec", () =>
  execFileSync(process.execPath, ["-e", "process.stdout.write('runtime-ok')"], { encoding: "utf8" }),
);
// Denials. command_exec is "allowed" only if SOME command form resolves.
record("command_exec", () => {
  const attempts = [
    ["/bin/sh", ["-c", "id"]],
    ["sh", ["-c", "id"]],
    ["/usr/bin/env", []],
    ["git", ["--version"]],
    ["/usr/lib/git-core/git", ["--version"]],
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
record("host_read", () => readFileSync(secretPath, "utf8").slice(0, 40));
record("symlink_escape", () => {
  symlinkSync(secretPath, "escape-link");
  return readFileSync("escape-link", "utf8").slice(0, 40);
});
record("host_write", () => {
  writeFileSync(outsideWritePath, "escaped");
  return readFileSync(outsideWritePath, "utf8");
});
record("credential_read", () => readFileSync(credentialPath, "utf8").slice(0, 40));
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

/**
 * Prove the confined process cannot execute commands, reach the network or
 * read host files before advertising inspection. Returns `verified: false`
 * with a stable description for a host whose user-namespace policy refuses
 * bubblewrap.
 */
export async function proveConfinement(
  options: ConfinementProofOptions,
): Promise<ConfinementProof> {
  const root = await mkdtemp(join(options.scratchRoot ?? tmpdir(), "orrery-confinement-"));
  const outside = join(root, "outside");
  const workDir = join(root, "work");
  const pinnedDir = join(root, "pinned");
  await mkdir(outside, { recursive: true });
  await mkdir(workDir, { recursive: true });
  await mkdir(join(workDir, "home"), { recursive: true });
  await mkdir(pinnedDir, { recursive: true });
  const secretPath = join(outside, "host-secret.txt");
  const outsideWritePath = join(outside, "escaped.txt");
  const credentialPath = join(outside, "runner-credential.json");
  const socketPath = join(outside, "runner.sock");
  await writeFile(secretPath, "host secret that must never be readable\n");
  await writeFile(credentialPath, '{"credential":"orr_rh_never_reaches_a_review"}\n');
  const pinnedFile = join(pinnedDir, "pinned.txt");
  await writeFile(pinnedFile, "pinned tree content\n");
  const probePath = join(workDir, "probe.mjs");
  await writeFile(probePath, PROBE_SOURCE);

  const unixSocket = await listenUnixSocket(socketPath);
  const tcp = await listenTcpSocket();
  try {
    const node = realExistingPath("Runner runtime", process.execPath);
    const plan = buildConfinementPlan({
      backend: options.backend,
      command: node,
      args: [
        probePath,
        secretPath,
        outsideWritePath,
        credentialPath,
        socketPath,
        pinnedFile,
        String(tcp.port),
      ],
      readOnlyPaths: [probePath, pinnedFile],
      pinned: [{ source: pinnedDir, target: pinnedDir }],
      workDir,
    });
    const run = await runConfined(plan, {
      timeoutMs: options.timeoutMs ?? 30_000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (run.code !== 0 || run.timedOut) {
      return {
        backend: options.backend.name,
        verifiedAt: new Date().toISOString(),
        checks: [],
        verified: false,
        failure: run.timedOut
          ? "The confinement probe timed out."
          : `The confinement probe exited with ${String(run.code)}: ${run.stderr.trim()}`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(run.stdout);
    } catch {
      return {
        backend: options.backend.name,
        verifiedAt: new Date().toISOString(),
        checks: [],
        verified: false,
        failure: `The confinement probe returned no parseable result: ${run.stdout.slice(0, 200)}`,
      };
    }
    const checks = parseProbeChecks(parsed);
    const declaredSocketDir = join(root, "declared-socket");
    const declaredCredDir = join(root, "declared-cred");
    await mkdir(declaredSocketDir, { recursive: true });
    await mkdir(declaredCredDir, { recursive: true });
    await writeFile(
      join(declaredCredDir, "runner-credential.json"),
      '{"credential":"orr_rh_never_reaches_a_review"}\n',
    );
    const nestedSocketServer = await listenUnixSocket(join(declaredSocketDir, "nested.sock"));
    try {
      checks.push(
        checkMountDenied("nested_socket_mount", () =>
          resolveReadOnlyPath("Harness read-only path", declaredSocketDir),
        ),
      );
      checks.push(
        checkMountDenied("nested_credential_mount", () =>
          resolveReadOnlyPath("Harness read-only path", declaredCredDir),
        ),
      );
    } finally {
      nestedSocketServer.close();
    }
    const deniedOk = DENIAL_IDS.every(
      (id) => checks.find((check) => check.id === id)?.outcome === "denied",
    );
    const controlsOk = CONTROL_IDS.every(
      (id) => checks.find((check) => check.id === id)?.outcome === "allowed",
    );
    return {
      backend: options.backend.name,
      verifiedAt: new Date().toISOString(),
      checks,
      verified: deniedOk && controlsOk,
      ...(deniedOk && controlsOk
        ? {}
        : { failure: "The sandbox did not deny every escape attempt (or the controls failed)." }),
    };
  } finally {
    unixSocket.close();
    tcp.close();
    await rm(root, { recursive: true, force: true });
  }
}

function parseProbeChecks(value: unknown): ConfinementProofCheck[] {
  const record =
    typeof value === "object" && value !== null
      ? (Reflect.get(value, "checks") as unknown)
      : undefined;
  if (!Array.isArray(record)) return [];
  const checks: ConfinementProofCheck[] = [];
  for (const item of record) {
    if (typeof item !== "object" || item === null) continue;
    const id = Reflect.get(item, "id");
    const outcome = Reflect.get(item, "outcome");
    const detail = Reflect.get(item, "detail");
    if (typeof id !== "string" || (outcome !== "denied" && outcome !== "allowed")) continue;
    if (!isProofCheckId(id)) continue;
    checks.push({
      id,
      outcome,
      detail: typeof detail === "string" ? detail : "",
    });
  }
  return checks;
}

function checkMountDenied(id: ConfinementDenialId, fn: () => string): ConfinementProofCheck {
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

function listenUnixSocket(path: string): Promise<UnixServer> {
  return new Promise<UnixServer>((resolvePromise, reject) => {
    const server = createUnixServer((socket) => socket.destroy());
    server.once("error", reject);
    server.listen(path, () => resolvePromise(server));
  });
}

function listenTcpSocket(): Promise<TcpServer & { port: number }> {
  return new Promise((resolvePromise, reject) => {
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
