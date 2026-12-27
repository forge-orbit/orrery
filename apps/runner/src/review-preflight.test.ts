import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveReviewPreflight } from "./review-preflight.ts";

const git = (dir: string, args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "review-preflight-runner-"));
  cleanup.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "runner@example.com"]);
  git(dir, ["config", "user.name", "Runner"]);
  writeFileSync(join(dir, "README.md"), "initial\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "initial"]);
  return dir;
}

function commitAll(dir: string, message: string): string {
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

describe("resolveReviewPreflight", () => {
  it("returns the exact resolved pair and bounded summary without a diff", async () => {
    const dir = makeRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "change.txt"), "changed\n");
    const head = commitAll(dir, "change");

    const result = await resolveReviewPreflight(dir, {
      preflightId: "preflight-1",
      issueId: "issue-1",
      base,
      head,
    });

    expect(result).toMatchObject({
      state: "resolved",
      baseCommit: base,
      headCommit: head,
      fileCount: 1,
      additions: 1,
      deletions: 0,
      files: [{ path: "change.txt", status: "added", additions: 1, deletions: 0, binary: false }],
    });
    expect(JSON.stringify(result)).not.toContain(dir);
  });

  it("maps a hardened resolver refusal to a stable failed reason", async () => {
    const dir = makeRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "change.txt"), "changed\n");
    const head = commitAll(dir, "change");

    const result = await resolveReviewPreflight(dir, {
      preflightId: "preflight-2",
      issueId: "issue-1",
      base: head,
      head: base,
    });
    expect(result).toEqual({ state: "failed", reason: "base_not_ancestor" });
  });

  it("identifies which side could not be resolved locally", async () => {
    const dir = makeRepo();
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "change.txt"), "changed\n");
    const head = commitAll(dir, "change");

    expect(
      await resolveReviewPreflight(dir, {
        preflightId: "preflight-3",
        issueId: "issue-1",
        base: "missing-base",
        head,
      }),
    ).toEqual({ state: "failed", reason: "target_not_found", side: "base" });
    expect(
      await resolveReviewPreflight(dir, {
        preflightId: "preflight-4",
        issueId: "issue-1",
        base,
        head: "HEAD",
      }),
    ).toEqual({ state: "failed", reason: "target_not_found", side: "head" });
    expect(
      await resolveReviewPreflight(dir, {
        preflightId: "preflight-5",
        issueId: "issue-1",
        base,
        head: head.slice(0, 12),
      }),
    ).toEqual({ state: "failed", reason: "invalid_target", side: "head" });
  });
});
