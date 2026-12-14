import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Extract a Node errno string (e.g. `ENOENT`, `EEXIST`, `EPERM`) when present. */
export function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return typeof error.code === "string" ? error.code : undefined;
  }
  return undefined;
}

export function isEnoent(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

/** Strict positive-integer PID check: rejects 0, negatives, NaN, and floats. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means a live process owned by another user; anything else is dead.
    return errorCode(error) === "EPERM";
  }
}

/** Parse a positive integer `pid` field from a JSON lockfile payload. */
export function readPidFromJson(text: string): number | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (typeof value === "object" && value !== null && "pid" in value) {
    return typeof value.pid === "number" && Number.isInteger(value.pid) && value.pid > 0
      ? value.pid
      : undefined;
  }
  return undefined;
}

export interface ReadWithFallbackResult {
  path: string;
  text: string;
}

/**
 * Read `<primaryDir>/<filename>`, falling back to `<legacyDir>/<filename>`
 * strictly on `ENOENT` when `legacyDir` is defined. Returns `null` when
 * neither file exists; rethrows any non-`ENOENT` I/O error.
 */
export async function readFileWithLegacyFallback(
  primaryDir: string,
  filename: string,
  legacyDir: string | undefined,
): Promise<ReadWithFallbackResult | null> {
  const primaryPath = join(primaryDir, filename);
  try {
    return { path: primaryPath, text: await readFile(primaryPath, "utf8") };
  } catch (error) {
    if (!isEnoent(error)) throw error;
    if (legacyDir === undefined) return null;
    const legacyPath = join(legacyDir, filename);
    try {
      return { path: legacyPath, text: await readFile(legacyPath, "utf8") };
    } catch (legacyError) {
      if (isEnoent(legacyError)) return null;
      throw legacyError;
    }
  }
}

/**
 * Write `<dir>/<filename>` atomically via temp-file + `rename` with strict
 * `0700` directory and `0600` file permissions (explicitly enforced regardless
 * of umask). When `legacyDir` is defined, best-effort removes any superseded
 * copy at `<legacyDir>/<filename>` after the atomic rename succeeds.
 */
export async function writePrivateFileAtomic(
  dir: string,
  filename: string,
  content: string,
  legacyDir: string | undefined,
): Promise<string> {
  const path = join(dir, filename);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const tmp = join(dir, `${filename}.${process.pid}.${randomUUID()}.tmp`);
  await writeFile(tmp, content, { mode: 0o600 });
  // writeFile's mode is masked by the process umask; enforce it explicitly.
  await chmod(tmp, 0o600);
  await rename(tmp, path);
  await chmod(path, 0o600);
  if (legacyDir !== undefined) {
    const legacyPath = join(legacyDir, filename);
    try {
      const [writtenReal, legacyReal] = await Promise.all([realpath(path), realpath(legacyPath)]);
      if (writtenReal !== legacyReal) {
        await unlink(legacyPath);
      }
    } catch {
      // Best-effort cleanup of the superseded legacy file; never fail the save.
    }
  }
  return path;
}
