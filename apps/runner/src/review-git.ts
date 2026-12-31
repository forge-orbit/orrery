import { spawn } from "node:child_process";
import { devNull } from "node:os";

/**
 * Local, owner-only review target resolution (#401, #406).
 *
 * The Runner resolves a base/head pair inside the checkout's own repository,
 * compares the exact trees, and never asks the network for objects. Everything
 * Git could execute on the way — repository hooks, external diff helpers,
 * textconv filters, fsmonitor, project config and system/global config — is
 * disabled here, because a review runs on an untrusted checkout whose `.git`
 * directory is part of the handoff.
 */

/** A hard refusal; `reason` is stable enough to map onto a Problem later. */
export type ReviewTargetErrorReason =
  | "git_unavailable"
  | "invalid_target"
  | "target_not_found"
  | "target_not_a_commit"
  | "base_not_ancestor"
  | "empty_change";

export type ReviewTargetSide = "base" | "head";

export class ReviewTargetError extends Error {
  readonly reason: ReviewTargetErrorReason;
  /** Which input failed when one side could not be resolved to a commit. */
  readonly side: ReviewTargetSide | undefined;

  constructor(reason: ReviewTargetErrorReason, message: string, side?: ReviewTargetSide) {
    super(message);
    this.name = "ReviewTargetError";
    this.reason = reason;
    this.side = side;
  }
}

/** The diff text a report may carry; the file list and counts always stay complete. */
export const REVIEW_MAX_DIFF_BYTES = 1024 * 1024;

const MAX_METADATA_BYTES = 16 * 1024 * 1024;

const FULL_COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Reject ref syntax before Git sees it: no expressions, options, paths or revs. */
export function isValidLocalBranchName(value: string): boolean {
  if (value.length === 0 || value.length > 200) return false;
  if (value.startsWith("-") || value.startsWith("/") || value.endsWith("/")) return false;
  if (value.endsWith(".") || value.includes("..") || value.includes("//")) return false;
  if (value.includes("@{")) return false;
  // eslint-disable-next-line no-useless-escape -- the character class is intentional
  if (/[\s~^:?*[\]\\]/.test(value)) return false;
  return /^[A-Za-z0-9._/-]+$/.test(value);
}

/**
 * Every Git invocation in this module goes through this prefix: fixed config
 * wins over repository config, and the environment cannot reintroduce a helper.
 */
export function hardenedGitArgs(args: string[]): string[] {
  return [
    "--no-pager",
    "-c",
    `core.hooksPath=${devNull}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    `core.attributesFile=${devNull}`,
    "-c",
    `core.excludesFile=${devNull}`,
    "-c",
    "diff.external=",
    "-c",
    "diff.renames=true",
    "-c",
    "diff.algorithm=myers",
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    "-c",
    "protocol.allow=never",
    "-c",
    "submodule.recurse=false",
    "-c",
    "core.quotePath=false",
    ...args,
  ];
}

export function hardenedGitEnv(): NodeJS.ProcessEnv {
  /**
   * Build from scratch instead of filtering a copy: any inherited `GIT_*`
   * (GIT_DIR, GIT_WORK_TREE, GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES,
   * GIT_CONFIG_PARAMETERS, GIT_INDEX_FILE, GIT_NAMESPACE, a diff helper, ...)
   * can redirect resolution or execute a program. Runner secrets never reach a
   * Git child either.
   */
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("GIT_") || key.startsWith("ORRERY_")) continue;
    env[key] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = devNull;
  env.GIT_ATTR_NOSYSTEM = "1";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  // A partial clone or promisor remote must never trigger a lazy fetch.
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_PAGER = "cat";
  env.PAGER = "cat";
  env.LC_ALL = "C";
  return env;
}

export interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
  overflow: boolean;
}

function runGit(
  repoPath: string,
  args: string[],
  maxBytes = MAX_METADATA_BYTES,
): Promise<GitResult> {
  return new Promise<GitResult>((resolve, reject) => {
    const child = spawn("git", ["-C", repoPath, ...hardenedGitArgs(args)], {
      env: hardenedGitEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let overflow = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes + chunk.length > maxBytes) {
        overflow = true;
        child.kill("SIGKILL");
        return;
      }
      outBytes += chunk.length;
      out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes < 64 * 1024) {
        errBytes += chunk.length;
        err.push(chunk);
      }
    });
    child.on("error", (error) => {
      reject(new Error(`Failed to run git: ${String(error)}`, { cause: error }));
    });
    child.on("close", (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        overflow,
      });
    });
  });
}

function requireGitResult(result: GitResult, args: string[]): string {
  if (result.code !== 0) {
    throw new ReviewTargetError(
      "git_unavailable",
      `git ${args.join(" ")} failed in the checkout: ${result.stderr.trim() || `exit ${String(result.code)}`}`,
    );
  }
  return result.stdout;
}

/**
 * The one hardened Git seam for review inspection. Exported so the pinned-tree
 * export reads objects through exactly the same overrides as target resolution.
 */
export async function runHardenedGit(
  repoPath: string,
  args: string[],
  maxBytes = MAX_METADATA_BYTES,
): Promise<GitResult> {
  return await runGit(repoPath, args, maxBytes);
}

async function requireGit(repoPath: string, args: string[]): Promise<string> {
  return requireGitResult(await runGit(repoPath, args), args);
}

async function tryGit(repoPath: string, args: string[]): Promise<string | undefined> {
  const result = await runGit(repoPath, args);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

/** Resolve one side of a comparison to a full commit id, or refuse it. */
async function resolveCommit(repoPath: string, raw: string): Promise<string> {
  const value = raw.trim();
  if (FULL_COMMIT_ID.test(value)) {
    const lower = value.toLowerCase();
    const exists = await tryGit(repoPath, ["cat-file", "-e", lower]);
    if (exists === undefined) {
      throw new ReviewTargetError("target_not_found", `Commit ${value} is not in this checkout.`);
    }
    const commit = await tryGit(repoPath, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${lower}^{commit}`,
    ]);
    if (commit === undefined) {
      throw new ReviewTargetError(
        "target_not_a_commit",
        `Object ${value} is not a commit, so it cannot bound a review.`,
      );
    }
    return commit;
  }
  if (!isValidLocalBranchName(value)) {
    throw new ReviewTargetError(
      "invalid_target",
      `'${value}' is not a full commit id or an exact local branch name.`,
    );
  }
  const commit = await tryGit(repoPath, [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${value}^{commit}`,
  ]);
  if (commit !== undefined) return commit;
  if (/^[0-9a-f]{4,64}$/i.test(value)) {
    // Never let an abbreviated object id pass as a branch: a typo would
    // otherwise resolve to a different commit than the requester reviewed.
    throw new ReviewTargetError(
      "invalid_target",
      `'${value}' looks like an abbreviated commit id. Pass the full 40- or 64-character id.`,
    );
  }
  throw new ReviewTargetError(
    "target_not_found",
    `There is no local branch '${value}' in this checkout.`,
  );
}

/** Resolve one local branch name or full commit id to a commit sha, or refuse it. */
export async function resolveLocalCommit(repoPath: string, raw: string): Promise<string> {
  return await resolveCommit(repoPath, raw);
}

export type ReviewFileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "type_changed";

export interface ReviewFileChange {
  path: string;
  previousPath?: string;
  status: ReviewFileStatus;
  additions: number;
  deletions: number;
  /** Git reports `-` for both counts on a binary file. */
  binary: boolean;
}

export interface ResolvedReviewTarget {
  base: { ref: string; commit: string };
  head: { ref: string; commit: string };
  files: ReviewFileChange[];
  fileCount: number;
  additions: number;
  deletions: number;
  /** Unified diff of the exact trees, clipped to `maxDiffBytes`. */
  diff: string;
  diffTruncated: boolean;
}

export interface ReviewTargetInput {
  base: string;
  head: string;
  /** Defaults to `REVIEW_MAX_DIFF_BYTES`. */
  maxDiffBytes?: number;
  /**
   * A preflight (#407) only needs the exact pair and bounded file summary, so
   * it skips generating the unified diff entirely.
   */
  includeDiff?: boolean;
}

function statusOf(letter: string): ReviewFileStatus {
  switch (letter.charAt(0)) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "T":
      return "type_changed";
    default:
      return "modified";
  }
}

/** Parse `--name-status -z`: `M\0path\0` or `R100\0old\0new\0`. */
function parseNameStatus(
  raw: string,
): Map<string, { status: ReviewFileStatus; previousPath?: string }> {
  const fields = raw.split("\u0000");
  const files = new Map<string, { status: ReviewFileStatus; previousPath?: string }>();
  let index = 0;
  while (index < fields.length) {
    const letter = fields[index];
    if (letter === undefined || fields[index + 1] === undefined) break;
    index += 1;
    const status = statusOf(letter);
    if (status === "renamed" || status === "copied") {
      const previousPath = fields[index];
      const path = fields[index + 1];
      index += 2;
      if (previousPath === undefined || path === undefined) break;
      files.set(path, { status, previousPath });
      continue;
    }
    files.set(fields[index] ?? "", { status });
    index += 1;
  }
  return files;
}

/** Parse `--numstat -z`: `3\t1\tpath\0` or `0\t0\t\0old\0new\0`. */
function parseNumstat(
  raw: string,
): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const fields = raw.split("\u0000");
  const stats = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  let index = 0;
  while (index < fields.length) {
    const header = fields[index];
    index += 1;
    if (header === undefined || header === "") continue;
    const [rawAdditions = "", rawDeletions = "", inlinePath = ""] = header.split("\t");
    let path = inlinePath;
    if (path === "") {
      // A rename prints an empty inline path, then the old and new paths.
      index += 2;
      path = fields[index - 1] ?? "";
    }
    const binary = rawAdditions === "-" || rawDeletions === "-";
    stats.set(path, {
      additions: binary ? 0 : Number(rawAdditions),
      deletions: binary ? 0 : Number(rawDeletions),
      binary,
    });
  }
  return stats;
}

/**
 * Resolve and verify one review comparison: both sides are commits in this
 * checkout, the base is an ancestor of the head, and the trees differ.
 */
export async function resolveReviewTarget(
  repoPath: string,
  input: ReviewTargetInput,
): Promise<ResolvedReviewTarget> {
  const resolveSide = async (side: ReviewTargetSide, raw: string): Promise<string> => {
    try {
      return await resolveCommit(repoPath, raw);
    } catch (error) {
      if (error instanceof ReviewTargetError && error.side === undefined) {
        throw new ReviewTargetError(error.reason, error.message, side);
      }
      throw error;
    }
  };
  const base = await resolveSide("base", input.base);
  const head = await resolveSide("head", input.head);
  const maxDiffBytes = input.maxDiffBytes ?? REVIEW_MAX_DIFF_BYTES;

  const ancestry = await runGit(repoPath, ["merge-base", "--is-ancestor", base, head]);
  if (ancestry.code === 1) {
    throw new ReviewTargetError(
      "base_not_ancestor",
      `Base ${base} is not an ancestor of head ${head}, so there is no exact change to review.`,
    );
  }
  if (ancestry.code !== 0) {
    throw new ReviewTargetError(
      "git_unavailable",
      `Could not compare ${base}..${head}: ${ancestry.stderr.trim()}`,
    );
  }

  const names = parseNameStatus(
    await requireGit(repoPath, [
      "diff-tree",
      "-r",
      "-z",
      "--no-commit-id",
      "--name-status",
      "-M",
      base,
      head,
    ]),
  );
  if (names.size === 0) {
    throw new ReviewTargetError(
      "empty_change",
      `Base ${base} and head ${head} have identical trees.`,
    );
  }
  const stats = parseNumstat(
    await requireGit(repoPath, [
      "diff-tree",
      "-r",
      "-z",
      "--no-commit-id",
      "--numstat",
      "-M",
      base,
      head,
    ]),
  );

  const files: ReviewFileChange[] = [];
  for (const [path, entry] of names) {
    const stat = stats.get(path) ?? { additions: 0, deletions: 0, binary: false };
    files.push({
      path,
      status: entry.status,
      ...(entry.previousPath === undefined ? {} : { previousPath: entry.previousPath }),
      additions: stat.additions,
      deletions: stat.deletions,
      binary: stat.binary,
    });
  }

  let diff = "";
  let diffTruncated = false;
  if (input.includeDiff !== false) {
    const patch = await runGit(
      repoPath,
      [
        "diff-tree",
        "-r",
        "-p",
        "--no-commit-id",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "-M",
        base,
        head,
      ],
      Math.max(1, maxDiffBytes),
    );
    const diffBytes = Buffer.from(patch.stdout, "utf8");
    diffTruncated = patch.overflow || diffBytes.length > maxDiffBytes;
    diff = diffTruncated ? diffBytes.subarray(0, maxDiffBytes).toString("utf8") : patch.stdout;
  }

  return {
    base: { ref: input.base.trim(), commit: base },
    head: { ref: input.head.trim(), commit: head },
    files,
    fileCount: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    diff,
    diffTruncated,
  };
}
