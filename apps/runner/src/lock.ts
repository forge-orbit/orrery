import { chmod, mkdir, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { errorCode, isPidAlive, readPidFromJson } from "./fs-utils.ts";
import { resolveRunnerPaths, stateDirectory } from "./paths.ts";

export interface CheckoutLockInfo {
  pid: number;
  startedAt: string;
  server: string;
  repoRoot: string;
}

export interface AcquireLockOptions {
  fingerprint: string;
  server: string;
  repoRoot: string;
  stateDir?: string | undefined;
  /** Optional legacy config directory checked for live PIDs after acquiring the state lock. */
  legacyDir?: string | undefined;
}

/** Local single-instance lockfile `<stateDir>/locks/runner-<fingerprint>.lock` (0600). */
export function lockPath(fingerprint: string, stateDir?: string): string {
  const dir = stateDir ?? stateDirectory();
  return join(dir, "locks", `runner-${fingerprint}.lock`);
}

function legacyLockPath(fingerprint: string, legacyDir: string): string {
  return join(legacyDir, `runner-${fingerprint}.lock`);
}

async function readLiveLegacyPid(path: string): Promise<number | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  const pid = readPidFromJson(text);
  if (pid !== undefined && pid !== process.pid && isPidAlive(pid)) return pid;
  return undefined;
}

/**
 * Acquire the per-checkout lock with `O_CREAT | O_EXCL` in
 * `<stateDir>/locks/runner-<fingerprint>.lock`. On contention with a live PID,
 * fail fast naming the PID; on a dead PID, unlink the stale lock and retry
 * once.
 *
 * After acquiring the state lock (closing the check-then-acquire TOCTOU window
 * during rolling upgrades, ADR-0014), verify no live legacy lock exists in
 * `legacyDir`; if one does, immediately release the state lock and fail fast.
 */
export async function acquireCheckoutLock(
  options: AcquireLockOptions,
): Promise<() => Promise<void>> {
  const paths = options.stateDir === undefined ? resolveRunnerPaths() : undefined;
  const dir = options.stateDir ?? paths!.stateDir;
  const legacyDir = options.stateDir !== undefined ? options.legacyDir : paths!.legacyStateDir;
  const locksDir = join(dir, "locks");
  await mkdir(locksDir, { recursive: true, mode: 0o700 });
  await chmod(locksDir, 0o700);
  const path = lockPath(options.fingerprint, dir);
  const payload = JSON.stringify(
    {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      server: options.server,
      repoRoot: options.repoRoot,
    } satisfies CheckoutLockInfo,
    null,
    2,
  );

  const writeExclusive = async (): Promise<boolean> => {
    try {
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(`${payload}\n`, "utf8");
      } finally {
        await handle.close();
      }
      await chmod(path, 0o600);
      return true;
    } catch (error) {
      if (errorCode(error) === "EEXIST") return false;
      throw error;
    }
  };

  const releaseOnce = async (): Promise<void> => {
    try {
      const text = await readFile(path, "utf8");
      if (readPidFromJson(text) === process.pid) await unlink(path);
    } catch {
      // Our lock is already gone (or unreadable): nothing to release.
    }
  };

  const idempotentRelease = (): (() => Promise<void>) => {
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await releaseOnce();
    };
  };

  let release: (() => Promise<void>) | undefined;
  if (await writeExclusive()) {
    release = idempotentRelease();
  } else {
    // Contention: inspect the existing lockfile.
    let pid: number | undefined;
    try {
      pid = readPidFromJson(await readFile(path, "utf8"));
    } catch {
      pid = undefined;
    }
    if (pid !== undefined && isPidAlive(pid)) {
      throw new Error(
        `Another orrery-runner start is already running in this checkout (pid ${pid}). ` +
          `Stop it before starting a second Runner here.`,
      );
    }
    // Stale lock from a dead process: remove and retry once.
    try {
      await unlink(path);
    } catch {
      // Raced with another recovery: fall through to the retry.
    }
    if (await writeExclusive()) {
      release = idempotentRelease();
    } else {
      throw new Error(
        "Another orrery-runner start is already running in this checkout. Stop it before starting again.",
      );
    }
  }

  // Rolling-upgrade safety (ADR-0014): check any legacy configDir lock AFTER
  // holding the state lock so a concurrent older binary cannot slip past.
  if (legacyDir !== undefined) {
    const legacyPid = await readLiveLegacyPid(legacyLockPath(options.fingerprint, legacyDir));
    if (legacyPid !== undefined) {
      await release();
      throw new Error(
        `Another orrery-runner start is already running in this checkout (pid ${legacyPid}). ` +
          `Stop it before starting a second Runner here.`,
      );
    }
  }

  return release;
}
