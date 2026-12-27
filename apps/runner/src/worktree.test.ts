import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  captureReviewHandoff,
  createWorktree,
  inspectWorktree,
  type WorktreeHandle,
} from "./worktree.ts";

let root: string;
let repo: string;
let handle: WorktreeHandle;

const git = (cwd: string, args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "orrery-handoff-"));
  repo = join(root, "repo");
  execFileSync("git", ["init", "-q", repo]);
  git(repo, ["config", "user.email", "runner@example.com"]);
  git(repo, ["config", "user.name", "Runner Test"]);
  writeFileSync(join(repo, "README.md"), "base\n");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-q", "-m", "Base"]);
  handle = await createWorktree(repo, "ABC-1", "handoff-test", {
    root: join(root, "worktrees"),
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("review handoff capture (#405)", () => {
  it("captures the original base and final commit of a clean worktree", async () => {
    writeFileSync(join(handle.path, "change.txt"), "work\n");
    git(handle.path, ["add", "change.txt"]);
    git(handle.path, ["commit", "-q", "-m", "Implement the issue"]);
    const head = git(handle.path, ["rev-parse", "HEAD"]);

    const state = await inspectWorktree(handle);
    expect(state).toMatchObject({ dirty: false, head });
    await expect(captureReviewHandoff(handle, state)).resolves.toEqual({
      state: "captured",
      baseCommit: handle.baseSha,
      headCommit: head,
      branchName: handle.branch,
    });
  });

  it("keeps uncommitted work awaiting a human commit instead of inventing one", async () => {
    writeFileSync(join(handle.path, "dirty.txt"), "uncommitted\n");
    const state = await inspectWorktree(handle);

    expect(state.dirty).toBe(true);
    await expect(captureReviewHandoff(handle, state)).resolves.toEqual({
      state: "awaiting_commit",
      baseCommit: handle.baseSha,
      branchName: handle.branch,
    });
  });

  it("reports no_commit when a clean worktree never committed", async () => {
    const state = await inspectWorktree(handle);
    expect(state.head).toBe(handle.baseSha);
    await expect(captureReviewHandoff(handle, state)).resolves.toEqual({
      state: "manual",
      reason: "no_commit",
    });
  });

  it("reports capture_failed when the branch does not descend from the base", async () => {
    const mainBranch = git(repo, ["branch", "--show-current"]);
    git(repo, ["checkout", "-q", "--orphan", "other"]);
    git(repo, ["rm", "-r", "-f", "-q", "."]);
    writeFileSync(join(repo, "other.txt"), "other\n");
    git(repo, ["add", "other.txt"]);
    git(repo, ["commit", "-q", "-m", "Other"]);
    const other = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", mainBranch]);

    git(handle.path, ["reset", "-q", "--hard", other]);
    const state = await inspectWorktree(handle);
    expect(state.dirty).toBe(false);
    await expect(captureReviewHandoff(handle, state)).resolves.toEqual({
      state: "manual",
      reason: "capture_failed",
    });
  });
});
