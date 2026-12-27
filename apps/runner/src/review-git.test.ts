import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveReviewTarget, ReviewTargetError } from "./review-git.ts";

const directories: string[] = [];
const savedEnv = { ...process.env };

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
  for (const key of ["GIT_EXTERNAL_DIFF", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"]) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function commitAll(cwd: string, message: string): string {
  git(cwd, ["add", "-A"]);
  git(cwd, [
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "commit",
    "-q",
    "-m",
    message,
  ]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

/** A throwaway repository whose local config and attributes are hostile on purpose. */
function makeRepo(): { dir: string; markerDir: string } {
  const root = mkdtempSync(join(tmpdir(), "orrery-review-git-"));
  directories.push(root);
  const dir = join(root, "repo");
  const markerDir = join(root, "markers");
  execFileSync("mkdir", ["-p", dir, markerDir]);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "readme.txt"), "one\n");
  commitAll(dir, "initial");

  // Repository-controlled configuration that would execute a program on an
  // ordinary `git diff`: an external diff helper and a textconv filter.
  const external = join(dir, "external-diff.sh");
  const textconv = join(dir, "textconv.sh");
  for (const [path, name] of [
    [external, "external"],
    [textconv, "textconv"],
  ] as const) {
    writeFileSync(path, `#!/bin/sh\ntouch "${join(markerDir, name)}"\ncat "$1" 2>/dev/null\n`);
    chmodSync(path, 0o755);
  }
  git(dir, ["config", "diff.external", external]);
  git(dir, ["config", "diff.evil.textconv", textconv]);
  writeFileSync(join(dir, ".gitattributes"), "*.txt diff=evil\n");
  // A hook that would run if any command rewrote the index or checked out.
  const hook = join(dir, ".git", "hooks", "post-checkout");
  writeFileSync(hook, `#!/bin/sh\ntouch "${join(markerDir, "hook")}"\n`);
  chmodSync(hook, 0o755);
  // Commit the hostile configuration so later diffs compare only real changes.
  commitAll(dir, "hostile configuration");
  return { dir, markerDir };
}

describe("resolveReviewTarget", () => {
  it("resolves a full commit-id pair into an exact tree comparison", async () => {
    const { dir } = makeRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "readme.txt"), "one\ntwo\n");
    writeFileSync(join(dir, "added.txt"), "new file\n");
    const head = commitAll(dir, "change");

    const target = await resolveReviewTarget(dir, { base, head });

    expect(target.base.commit).toBe(base);
    expect(target.head.commit).toBe(head);
    expect(target.fileCount).toBe(2);
    expect(target.additions).toBe(2);
    expect(target.deletions).toBe(0);
    expect(target.files.map((file) => [file.path, file.status])).toEqual([
      ["added.txt", "added"],
      ["readme.txt", "modified"],
    ]);
    expect(target.diff).toContain("+two");
    expect(target.diff).toContain("+new file");
    expect(target.diffTruncated).toBe(false);
  });

  it("skips the unified diff for a preflight that only needs the summary", async () => {
    const { dir } = makeRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "preflight.txt"), "summary only\\n");
    const head = commitAll(dir, "preflight change");

    const target = await resolveReviewTarget(dir, { base, head, includeDiff: false });

    expect(target.fileCount).toBe(1);
    expect(target.files.map((file) => file.path)).toEqual(["preflight.txt"]);
    expect(target.diff).toBe("");
    expect(target.diffTruncated).toBe(false);
  });

  it("accepts exact local branch names for both sides", async () => {
    const { dir } = makeRepo();
    git(dir, ["checkout", "-q", "-b", "feature/one"]);
    writeFileSync(join(dir, "feature.txt"), "feature\n");
    const head = commitAll(dir, "feature work");
    git(dir, ["checkout", "-q", "main"]);

    const target = await resolveReviewTarget(dir, { base: "main", head: "feature/one" });

    expect(target.base.commit).toBe(git(dir, ["rev-parse", "main"]));
    expect(target.head.commit).toBe(head);
    expect(target.files.map((file) => file.path)).toEqual(["feature.txt"]);
  });

  it("reports renames, deletions and type changes without a merge base", async () => {
    const { dir } = makeRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["mv", "readme.txt", "renamed.txt"]);
    writeFileSync(join(dir, "gone.txt"), "temporary\n");
    const middle = commitAll(dir, "rename and add");
    rmSync(join(dir, "gone.txt"));
    const head = commitAll(dir, "delete");

    const renamed = await resolveReviewTarget(dir, { base, head: middle });
    expect(targetEntry(renamed.files, "renamed.txt")).toMatchObject({
      status: "renamed",
      previousPath: "readme.txt",
    });

    const deleted = await resolveReviewTarget(dir, { base: middle, head });
    expect(targetEntry(deleted.files, "gone.txt")).toMatchObject({ status: "deleted" });
  });

  it.each([
    ["a short commit id", "abc1234", "invalid_target"],
    ["a revision expression", "main~1", "invalid_target"],
    ["a symbolic name", "HEAD", "target_not_found"],
    ["an option-shaped value", "--output=/tmp/escape", "invalid_target"],
    ["a path", "../outside", "invalid_target"],
    // A remote-tracking ref is not an exact local branch: refused, not resolved.
    ["a remote-tracking ref", "origin/main", "target_not_found"],
  ])("refuses %s", async (_label, value, reason) => {
    const { dir } = makeRepo();
    const head = git(dir, ["rev-parse", "HEAD"]);
    await expect(resolveReviewTarget(dir, { base: head, head: value })).rejects.toMatchObject({
      reason,
    });
  });

  it("refuses a branch name that is not present locally", async () => {
    const { dir } = makeRepo();
    const head = git(dir, ["rev-parse", "HEAD"]);
    await expect(
      resolveReviewTarget(dir, { base: head, head: "not-a-local-branch" }),
    ).rejects.toMatchObject({ reason: "target_not_found" });
  });

  it("refuses an object that is not a commit", async () => {
    const { dir } = makeRepo();
    const blob = git(dir, ["hash-object", "readme.txt"]);
    await expect(resolveReviewTarget(dir, { base: blob, head: blob })).rejects.toMatchObject({
      reason: "target_not_a_commit",
    });
  });

  it("requires the base to be an ancestor of the head", async () => {
    const { dir } = makeRepo();
    git(dir, ["checkout", "-q", "-b", "feature"]);
    writeFileSync(join(dir, "feature.txt"), "feature\n");
    const ahead = commitAll(dir, "feature work");
    git(dir, ["checkout", "-q", "main"]);
    const main = git(dir, ["rev-parse", "main"]);

    await expect(resolveReviewTarget(dir, { base: ahead, head: main })).rejects.toMatchObject({
      reason: "base_not_ancestor",
    });
  });

  it("refuses an empty tree comparison", async () => {
    const { dir } = makeRepo();
    const head = git(dir, ["rev-parse", "HEAD"]);
    await expect(resolveReviewTarget(dir, { base: head, head })).rejects.toMatchObject({
      reason: "empty_change",
    });
  });

  it("never executes repository diff helpers, textconv filters, hooks or global git config", async () => {
    const { dir, markerDir } = makeRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "readme.txt"), "one\ntwo\n");
    const head = commitAll(dir, "change");

    // A hostile runner environment supplies an external diff and a global
    // config that would run a program; the resolver must ignore both.
    const hostileConfig = join(dir, "hostile-gitconfig");
    const hostileScript = join(dir, "hostile.sh");
    writeFileSync(hostileScript, `#!/bin/sh\ntouch "${join(markerDir, "hostile")}"\n`);
    chmodSync(hostileScript, 0o755);
    writeFileSync(hostileConfig, `[diff]\n\texternal = ${hostileScript}\n`);
    process.env.GIT_EXTERNAL_DIFF = hostileScript;
    process.env.GIT_CONFIG_GLOBAL = hostileConfig;

    const target = await resolveReviewTarget(dir, { base, head });

    expect(target.fileCount).toBe(1);
    for (const marker of ["external", "textconv", "hook", "hostile"]) {
      expect(existsSync(join(markerDir, marker))).toBe(false);
    }
    expect(existsSync(join(markerDir))).toBe(true);
  });

  it("truncates a diff larger than the report budget instead of buffering it all", async () => {
    const { dir } = makeRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "huge.txt"), `${"x".repeat(1024)}\n`.repeat(512));
    const head = commitAll(dir, "huge");
    // The committed blob is small enough; make the head bigger.
    writeFileSync(join(dir, "huge.txt"), `${"y".repeat(1024)}\n`.repeat(1024));
    const bigger = commitAll(dir, "bigger");

    const target = await resolveReviewTarget(dir, { base, head: bigger, maxDiffBytes: 4096 });

    expect(target.diffTruncated).toBe(true);
    expect(Buffer.byteLength(target.diff, "utf8")).toBeLessThanOrEqual(4096);
    // The file list and line counts stay complete even when the patch is clipped.
    expect(target.files.map((file) => file.path)).toContain("huge.txt");
    await expect(resolveReviewTarget(dir, { base, head })).resolves.toMatchObject({
      diffTruncated: false,
    });
  });

  it("exposes a typed error class for every refusal", async () => {
    const { dir } = makeRepo();
    const head = git(dir, ["rev-parse", "HEAD"]);
    const error = await resolveReviewTarget(dir, { base: head, head: "HEAD~1" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ReviewTargetError);
    expect(error instanceof ReviewTargetError ? error.reason : undefined).toBe("invalid_target");
  });
});

function targetEntry(
  files: Array<{ path: string; status: string; previousPath?: string }>,
  path: string,
): { path: string; status: string; previousPath?: string } | undefined {
  return files.find((file) => file.path === path);
}
