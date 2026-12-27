import { spawn } from "node:child_process";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { insideRoot } from "./review-paths.ts";
import type { ReviewFileChange, ResolvedReviewTarget } from "./review-git.ts";
import { hardenedGitArgs, hardenedGitEnv, runHardenedGit } from "./review-git.ts";

/**
 * The trusted inspection component's materialisation step (#401, #406).
 *
 * A reviewer model never sees the real checkout: it reads two immutable
 * exports of the pinned trees, produced by reading Git objects directly. No
 * checkout, no `git archive`, no submodule fetch and no repository-supplied
 * process runs here. The result is then exposed read-only to the confined
 * harness (see `inspection.ts`).
 */

export type ReviewInspectionSourceErrorCode =
  | "inventory_failed"
  | "materialise_failed"
  | "too_large";

export class ReviewExportError extends Error {
  readonly reason: ReviewInspectionSourceErrorCode;

  constructor(reason: ReviewInspectionSourceErrorCode, message: string) {
    super(message);
    this.name = "ReviewExportError";
    this.reason = reason;
  }
}

/** Per-tree safety bounds; a review target larger than this needs a human. */
export const REVIEW_MAX_EXPORT_FILES = 20_000;
export const REVIEW_MAX_EXPORT_BYTES = 256 * 1024 * 1024;

export interface ReviewExportManifest {
  base: { ref: string; commit: string };
  head: { ref: string; commit: string };
  fileCount: number;
  additions: number;
  deletions: number;
  files: ReviewFileChange[];
  diffTruncated: boolean;
  /** Files omitted because the tracked symlink would leave the pin. */
  deniedSymlinks: Array<{ path: string; target: string }>;
  /** Gitlinks (submodules) are not readable from this checkout's own objects. */
  submodules: string[];
  generatedAt: string;
}

export interface ReviewExport {
  root: string;
  baseDir: string;
  headDir: string;
  metaDir: string;
  manifestPath: string;
  diffPath: string;
}

export interface ReviewExportOptions {
  root: string;
  maxFiles?: number;
  maxBytes?: number;
}

interface TreeEntry {
  mode: string;
  type: string;
  sha: string;
  path: string;
}

const SYMLINK_MODE = "120000";
const GITLINK_TYPE = "commit";

function parseTreeListing(raw: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const record of raw.split("\u0000")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const header = record.slice(0, tab).split(" ");
    const [mode, type, sha] = header;
    if (mode === undefined || type === undefined || sha === undefined) continue;
    entries.push({ mode, type, sha, path: record.slice(tab + 1) });
  }
  return entries;
}

/** Read the exact tree listing of one commit; no attributes or filters apply. */
async function listTree(repoPath: string, commit: string): Promise<TreeEntry[]> {
  const result = await runHardenedGit(repoPath, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  if (result.code !== 0) {
    throw new ReviewExportError(
      "inventory_failed",
      `Could not list the tree of ${commit}: ${result.stderr.trim()}`,
    );
  }
  return parseTreeListing(result.stdout);
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (typeof chunk === "string") return Buffer.from(chunk);
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  throw new ReviewExportError("materialise_failed", "Unexpected Git object stream chunk.");
}

/**
 * Stream every requested blob out of one `git cat-file --batch` process and
 * hand its bytes to the caller in request order. Nothing is written until the
 * matching entry has passed the path/size policy above.
 */
async function forEachBlob(
  repoPath: string,
  entries: TreeEntry[],
  onBlob: (entry: TreeEntry, bytes: Buffer) => Promise<void>,
): Promise<void> {
  if (entries.length === 0) return;
  const child = spawn("git", ["-C", repoPath, ...hardenedGitArgs(["cat-file", "--batch"])], {
    env: hardenedGitEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => {
    // A reader that dies mid-request surfaces through the exit status below.
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < 64 * 1024) stderr += chunk;
  });
  // A failed spawn emits `error` before `close`; without a listener the runner
  // would crash instead of returning a typed export error.
  child.on("error", (error) => {
    stderr = `could not start git: ${String(error)}`;
  });
  // Every blob is requested up front; `--batch` answers in request order, so a
  // response can be matched to its entry by index without a lookup table.
  child.stdin.write(`${entries.map((entry) => entry.sha).join("\n")}\n`);
  child.stdin.end();

  let buffer = Buffer.alloc(0);
  let index = 0;
  try {
    for await (const chunk of child.stdout) {
      buffer = Buffer.concat([buffer, toBuffer(chunk)]);
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const header = buffer.subarray(0, newline).toString("utf8");
        const parts = header.split(" ");
        const size = Number(parts[2]);
        if (parts[1] === "missing" || !Number.isFinite(size) || size < 0) {
          throw new ReviewExportError(
            "materialise_failed",
            `A pinned Git object is missing from this checkout: ${header}`,
          );
        }
        const end = newline + 1 + size + 1;
        if (buffer.length < end) break;
        const bytes = buffer.subarray(newline + 1, newline + 1 + size);
        buffer = buffer.subarray(end);
        const entry = entries[index];
        index += 1;
        if (entry === undefined) continue;
        await onBlob(entry, Buffer.from(bytes));
      }
    }
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
  const exit = await new Promise<number | null>((resolveExit) => {
    if (child.exitCode !== null) {
      resolveExit(child.exitCode);
      return;
    }
    child.once("close", (code) => resolveExit(code));
  });
  if (exit !== 0) {
    throw new ReviewExportError(
      "materialise_failed",
      `Reading pinned Git objects failed: ${stderr.trim() || `exit ${String(exit)}`}`,
    );
  }
  if (index !== entries.length) {
    throw new ReviewExportError(
      "materialise_failed",
      `Expected ${entries.length} pinned objects, received ${index}.`,
    );
  }
}

interface BlobObjectInfo {
  type: string;
  size: number;
}

async function checkBlobObjects(
  repoPath: string,
  shas: readonly string[],
): Promise<Map<string, BlobObjectInfo>> {
  if (shas.length === 0) return new Map();
  const child = spawn("git", ["-C", repoPath, ...hardenedGitArgs(["cat-file", "--batch-check"])], {
    env: hardenedGitEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => {
    // A child that exits early reports its status below.
  });
  const stdout: Buffer[] = [];
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < 64 * 1024) stderr += chunk;
  });
  child.on("error", (error) => {
    stderr = `could not start git: ${String(error)}`;
  });
  child.stdin.end(`${shas.join("\n")}\n`);
  const exit = await new Promise<number | null>((finish) => {
    child.once("close", (code) => finish(code));
  });
  if (exit !== 0) {
    throw new ReviewExportError(
      "materialise_failed",
      `Checking pinned Git objects failed: ${stderr.trim() || `exit ${String(exit)}`}`,
    );
  }
  const lines = Buffer.concat(stdout).toString("utf8").trim().split("\n");
  if (lines.length !== shas.length) {
    throw new ReviewExportError(
      "materialise_failed",
      `Expected ${shas.length} pinned Git object headers, received ${lines.length}.`,
    );
  }
  const result = new Map<string, BlobObjectInfo>();
  for (const line of lines) {
    const match = /^([0-9a-f]{40,64}) (blob|tree|commit|tag) (\d+)$/.exec(line);
    if (match === null) {
      throw new ReviewExportError(
        "materialise_failed",
        `A pinned Git object is missing from this checkout: ${line}`,
      );
    }
    const [, sha, type, rawSize] = match;
    result.set(sha!, { type: type!, size: Number(rawSize) });
  }
  return result;
}

/**
 * Pre-claim revalidation (#401, #411): verify both pinned trees and every
 * required blob/tree object are present locally, within the same file/byte
 * bounds the later export enforces. This is read-only and never materialises
 * files; a missing object is refused before any work claim.
 */
export async function verifyPinnedReviewContent(
  repoPath: string,
  target: { base: string; head: string },
  options: { maxFiles?: number; maxBytes?: number } = {},
): Promise<void> {
  const maxFiles = options.maxFiles ?? REVIEW_MAX_EXPORT_FILES;
  const maxBytes = options.maxBytes ?? REVIEW_MAX_EXPORT_BYTES;
  for (const commit of [target.base, target.head]) {
    const entries = await listTree(repoPath, commit);
    const blobs = entries.filter((entry) => entry.type === "blob");
    if (blobs.length > maxFiles) {
      throw new ReviewExportError(
        "too_large",
        `The pinned tree has ${blobs.length} files, more than the ${maxFiles}-file review limit.`,
      );
    }
    for (const entry of blobs) {
      if (
        entry.path === "" ||
        entry.path.startsWith("/") ||
        entry.path.split("/").some((part) => part === "" || part === "." || part === "..")
      ) {
        throw new ReviewExportError(
          "materialise_failed",
          `Refusing unsafe pinned tree path '${entry.path}'.`,
        );
      }
    }
    const objects = await checkBlobObjects(
      repoPath,
      blobs.map((entry) => entry.sha),
    );
    let bytes = 0;
    for (const entry of blobs) {
      const info = objects.get(entry.sha);
      if (info === undefined || info.type !== "blob") {
        throw new ReviewExportError(
          "materialise_failed",
          `A pinned Git blob is missing from this checkout: ${entry.sha}`,
        );
      }
      bytes += info.size;
      if (bytes > maxBytes) {
        throw new ReviewExportError(
          "too_large",
          `The pinned tree exceeds the ${maxBytes}-byte review limit.`,
        );
      }
    }
  }
}

export interface WrittenTree {
  files: number;
  bytes: number;
  deniedSymlinks: Array<{ path: string; target: string }>;
  submodules: string[];
}

async function writeTree(
  repoPath: string,
  commit: string,
  destination: string,
  maxFiles: number,
  maxBytes: number,
): Promise<WrittenTree> {
  const entries = await listTree(repoPath, commit);
  const blobs: TreeEntry[] = [];
  const deniedSymlinks: Array<{ path: string; target: string }> = [];
  const submodules: string[] = [];
  for (const entry of entries) {
    if (entry.type === GITLINK_TYPE) {
      submodules.push(entry.path);
      continue;
    }
    if (entry.type !== "blob") continue;
    blobs.push(entry);
  }
  if (blobs.length > maxFiles) {
    throw new ReviewExportError(
      "too_large",
      `The pinned tree has ${blobs.length} files, more than the ${maxFiles}-file review limit.`,
    );
  }
  const written: WrittenTree = { files: 0, bytes: 0, deniedSymlinks, submodules };
  await forEachBlob(repoPath, blobs, async (entry, bytes) => {
    const target = resolve(destination, entry.path);
    if (!insideRoot(destination, target)) {
      throw new ReviewExportError(
        "materialise_failed",
        `Refusing to write '${entry.path}' outside the pinned export.`,
      );
    }
    written.files += 1;
    written.bytes += bytes.length;
    if (written.bytes > maxBytes) {
      throw new ReviewExportError(
        "too_large",
        `The pinned tree exceeds the ${maxBytes}-byte review limit.`,
      );
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o755 });
    if (entry.mode === SYMLINK_MODE) {
      const link = bytes.toString("utf8");
      const resolvedLink = isAbsolute(link) ? link : resolve(dirname(target), link);
      if (isAbsolute(link) || !insideRoot(destination, resolvedLink)) {
        // A tracked symlink is repository-controlled: never let it point the
        // reviewer at a host path, even though Git itself stores only text.
        deniedSymlinks.push({ path: entry.path, target: link });
        return;
      }
      await rm(target, { force: true });
      await symlink(link, target);
      return;
    }
    const executable = entry.mode === "100755";
    await writeFile(target, bytes, { mode: executable ? 0o755 : 0o644 });
  });
  return written;
}

/**
 * Materialise one pinned commit as a fresh, writable export (#416). The check
 * executor copies the head tree here instead of binding the repository: no
 * shared Git metadata, no checkout, no hooks and no filters. The caller owns
 * the destination and its lifetime.
 */
export async function exportReviewTree(
  repoPath: string,
  commit: string,
  destination: string,
  options: { maxFiles?: number; maxBytes?: number } = {},
): Promise<WrittenTree> {
  const root = resolve(destination);
  await mkdir(root, { recursive: true, mode: 0o755 });
  return writeTree(
    repoPath,
    commit,
    root,
    options.maxFiles ?? REVIEW_MAX_EXPORT_FILES,
    options.maxBytes ?? REVIEW_MAX_EXPORT_BYTES,
  );
}

/**
 * Resolve one target into `<root>/{base,head,meta}`: two immutable tree
 * exports, the bounded patch, and a manifest the prompt can point at.
 */
export async function exportReviewTrees(
  repoPath: string,
  target: ResolvedReviewTarget,
  options: ReviewExportOptions,
): Promise<ReviewExport> {
  const maxFiles = options.maxFiles ?? REVIEW_MAX_EXPORT_FILES;
  const maxBytes = options.maxBytes ?? REVIEW_MAX_EXPORT_BYTES;
  const root = resolve(options.root);
  const baseDir = join(root, "base");
  const headDir = join(root, "head");
  const metaDir = join(root, "meta");
  await mkdir(baseDir, { recursive: true, mode: 0o755 });
  await mkdir(headDir, { recursive: true, mode: 0o755 });
  await mkdir(metaDir, { recursive: true, mode: 0o755 });

  const base = await writeTree(repoPath, target.base.commit, baseDir, maxFiles, maxBytes);
  const head = await writeTree(repoPath, target.head.commit, headDir, maxFiles, maxBytes);

  const diffPath = join(metaDir, "changes.diff");
  const manifestPath = join(metaDir, "manifest.json");
  await writeFile(diffPath, target.diff, { mode: 0o644 });
  const manifest: ReviewExportManifest = {
    base: target.base,
    head: target.head,
    fileCount: target.fileCount,
    additions: target.additions,
    deletions: target.deletions,
    files: target.files,
    diffTruncated: target.diffTruncated,
    deniedSymlinks: [...base.deniedSymlinks, ...head.deniedSymlinks],
    submodules: [...new Set([...base.submodules, ...head.submodules])].toSorted(),
    generatedAt: new Date().toISOString(),
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });

  return { root, baseDir, headDir, metaDir, manifestPath, diffPath };
}
