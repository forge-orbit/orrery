import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EMPTY_HARNESS_CATALOG } from "@orrery/contract";
import { detectPinnedCommitSupport, withPinnedCommitSupport } from "./pinned-commit-support.ts";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orrery-pinned-support-"));
  dirs.push(dir);
  return dir;
}

describe("detectPinnedCommitSupport (#443)", () => {
  it("advertises preflight only and never falsely advertises execution in #443", async () => {
    const repo = await makeTempDir();
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "t@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
    await writeFile(join(repo, "a.txt"), "hello\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "init"]);

    const support = await detectPinnedCommitSupport(repo);
    expect(support.version).toBe(1);
    expect(support.preflight).toEqual({ version: 1, supported: true });
    expect(support.execution.supported).toBe(false);
    expect(support.execution.version).toBe(1);
    expect(support.execution.reason).toBeTruthy();

    const catalog = withPinnedCommitSupport(EMPTY_HARNESS_CATALOG, support);
    expect(catalog.pinnedCommitSupport).toEqual(support);
  });

  it("fails closed when the checkout is not a git repository", async () => {
    const nonGit = await makeTempDir();
    await mkdir(join(nonGit, "plain"), { recursive: true });
    const support = await detectPinnedCommitSupport(join(nonGit, "plain"));
    expect(support.preflight.supported).toBe(false);
    expect(support.preflight.reason).toBeTruthy();
    expect(support.execution.supported).toBe(false);
  });
});
