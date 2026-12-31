import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveFixCommitPreflight } from "./fix-commit-preflight.ts";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeRepo() {
  const repo = await mkdtemp(join(tmpdir(), "orrery-fix-commit-"));
  dirs.push(repo);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "t@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "T"]);
  await writeFile(join(repo, "a.txt"), "one\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "init"]);
  const base = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "feature/fix"]);
  await writeFile(join(repo, "b.txt"), "two\n");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "fix"]);
  const fix = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const tree = execFileSync("git", ["-C", repo, "rev-parse", "HEAD^{tree}"], {
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["-C", repo, "checkout", "-q", "-"]);
  return { repo, base, fix, tree };
}

describe("resolveFixCommitPreflight (#443)", () => {
  it("resolves an exact local branch or full commit id without a base or substituting HEAD", async () => {
    const { repo, base, fix, tree } = await makeRepo();

    expect(
      await resolveFixCommitPreflight(repo, {
        preflightId: "pf-1",
        issueId: "i-1",
        revision: "feature/fix",
      }),
    ).toEqual({ state: "resolved", resolvedCommit: fix });

    expect(
      await resolveFixCommitPreflight(repo, {
        preflightId: "pf-2",
        issueId: "i-1",
        revision: fix,
      }),
    ).toEqual({ state: "resolved", resolvedCommit: fix });

    // HEAD is never accepted as an explicit revision or substituted.
    expect(
      await resolveFixCommitPreflight(repo, {
        preflightId: "pf-3",
        issueId: "i-1",
        revision: "HEAD",
      }),
    ).toEqual({ state: "failed", reason: "target_not_found" });

    // Abbreviated commit ids are refused.
    expect(
      await resolveFixCommitPreflight(repo, {
        preflightId: "pf-4",
        issueId: "i-1",
        revision: base.slice(0, 12),
      }),
    ).toEqual({ state: "failed", reason: "invalid_target" });

    // Non-commit objects are refused.
    expect(
      await resolveFixCommitPreflight(repo, {
        preflightId: "pf-5",
        issueId: "i-1",
        revision: tree,
      }),
    ).toEqual({ state: "failed", reason: "target_not_a_commit" });

    // Missing commit objects fail explicitly without fetching.
    expect(
      await resolveFixCommitPreflight(repo, {
        preflightId: "pf-6",
        issueId: "i-1",
        revision: "d".repeat(40),
      }),
    ).toEqual({ state: "failed", reason: "target_not_found" });
  });
});
