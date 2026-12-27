import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { exportReviewTrees, ReviewExportError } from "./review-export.ts";
import { resolveReviewTarget } from "./review-git.ts";

const Manifest = z.object({
  base: z.object({ ref: z.string(), commit: z.string() }),
  head: z.object({ ref: z.string(), commit: z.string() }),
  fileCount: z.number(),
  additions: z.number(),
  deletions: z.number(),
  files: z.array(
    z.object({
      path: z.string(),
      status: z.string(),
      previousPath: z.string().optional(),
      additions: z.number(),
      deletions: z.number(),
      binary: z.boolean(),
    }),
  ),
  diffTruncated: z.boolean(),
  deniedSymlinks: z.array(z.object({ path: z.string(), target: z.string() })),
  submodules: z.array(z.string()),
  generatedAt: z.string(),
});

function exportReason(error: unknown): string | undefined {
  return error instanceof ReviewExportError ? error.reason : undefined;
}

const directories: string[] = [];

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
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

function makeRepo(): { dir: string; scratch: string } {
  const root = mkdtempSync(join(tmpdir(), "orrery-review-export-"));
  directories.push(root);
  const dir = join(root, "repo");
  const scratch = join(root, "scratch");
  execFileSync("mkdir", ["-p", dir, scratch]);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "readme.txt"), "base content\n");
  writeFileSync(join(dir, "run.sh"), "#!/bin/sh\necho base\n");
  git(dir, ["add", "-A"]);
  git(dir, ["update-index", "--chmod=+x", "run.sh"]);
  commitAll(dir, "base");
  return { dir, scratch };
}

describe("exportReviewTrees", () => {
  it("exports the exact base and head trees plus the comparison manifest", async () => {
    const { dir, scratch } = makeRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "readme.txt"), "head content\n");
    writeFileSync(join(dir, "added.txt"), "added at head\n");
    symlinkSync("readme.txt", join(dir, "pointer"));
    const head = commitAll(dir, "head");
    // Uncommitted work is never part of a review target.
    writeFileSync(join(dir, "uncommitted.txt"), "never exported\n");

    const target = await resolveReviewTarget(dir, { base, head });
    const exported = await exportReviewTrees(dir, target, { root: scratch });

    expect(readFileSync(join(exported.baseDir, "readme.txt"), "utf8")).toBe("base content\n");
    expect(readFileSync(join(exported.headDir, "readme.txt"), "utf8")).toBe("head content\n");
    expect(readFileSync(join(exported.headDir, "added.txt"), "utf8")).toBe("added at head\n");
    // A relative symlink that stays inside the export is preserved as a symlink.
    expect(readFileSync(join(exported.headDir, "pointer"), "utf8")).toBe("head content\n");
    // Nothing outside the pinned commits, and no Git metadata, reaches the model.
    expect(() => readFileSync(join(exported.headDir, "uncommitted.txt"))).toThrow("ENOENT");
    expect(() => readFileSync(join(exported.headDir, ".git", "config"))).toThrow("ENOENT");
    expect(readFileSync(join(exported.metaDir, "changes.diff"), "utf8")).toContain("+head content");

    const manifest = Manifest.parse(JSON.parse(readFileSync(exported.manifestPath, "utf8")));
    expect(manifest.base).toEqual({ ref: base, commit: base });
    expect(manifest.head).toEqual({ ref: head, commit: head });
    expect(manifest.fileCount).toBe(3);
    expect(manifest.files.map((file) => file.path)).toEqual(["added.txt", "pointer", "readme.txt"]);
    expect(manifest.diffTruncated).toBe(false);
    expect(manifest.deniedSymlinks).toEqual([]);
  });

  it("never materialises a symlink that escapes the pin", async () => {
    const { dir, scratch } = makeRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    symlinkSync("/etc/passwd", join(dir, "absolute-escape"));
    symlinkSync("../../outside", join(dir, "relative-escape"));
    const head = commitAll(dir, "escapes");

    const target = await resolveReviewTarget(dir, { base, head });
    const exported = await exportReviewTrees(dir, target, { root: scratch });
    const manifest = Manifest.parse(JSON.parse(readFileSync(exported.manifestPath, "utf8")));

    expect(manifest.deniedSymlinks.map((entry) => entry.path)).toEqual([
      "absolute-escape",
      "relative-escape",
    ]);
    for (const path of ["absolute-escape", "relative-escape"]) {
      expect(() => readFileSync(join(exported.headDir, path))).toThrow("ENOENT");
    }
  });

  it("refuses an export larger than the configured budget", async () => {
    const { dir, scratch } = makeRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "large.txt"), "x".repeat(4096));
    const head = commitAll(dir, "large");

    const target = await resolveReviewTarget(dir, { base, head });
    const error = await exportReviewTrees(dir, target, { root: scratch, maxBytes: 1024 }).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(ReviewExportError);
    expect(exportReason(error)).toBe("too_large");
  });
});
