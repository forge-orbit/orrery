import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewCheckLimits } from "@orrery/contract";
import {
  buildCheckConfinementPlan,
  detectConfinementBackend,
  type ConfinementBackend,
} from "./confinement.ts";
import {
  DEFAULT_REVIEW_CHECK_LIMITS,
  loadReviewChecksConfig,
  parseReviewChecksConfig,
  proveCheckIsolation,
  reclaimAbandonedReviewChecks,
  resolvePrlimit,
  ReviewCheckRefusalError,
  runReviewChecks,
  type ReviewCheckIsolationProof,
  type ReviewChecksConfig,
} from "./review-checks.ts";

const roots: string[] = [];
const backend = detectConfinementBackend();
const prlimitPath = resolvePrlimit();

// CI sets this so an image without bubblewrap or prlimit fails instead of
// skipping: isolated checks are a release condition, not an optional extra.
if (
  process.env.ORRERY_REVIEW_CHECKS_REQUIRED === "1" &&
  (backend === undefined || prlimitPath === undefined)
) {
  throw new Error(
    "ORRERY_REVIEW_CHECKS_REQUIRED is set but bubblewrap or prlimit is unavailable; install bubblewrap and util-linux.",
  );
}

const confined = backend !== undefined && prlimitPath !== undefined;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function requireBackend(): ConfinementBackend {
  if (backend === undefined) throw new Error("bubblewrap is required for this test.");
  return backend;
}

function requirePrlimit(): string {
  if (prlimitPath === undefined) throw new Error("prlimit is required for this test.");
  return prlimitPath;
}

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function commit(cwd: string, message: string): string {
  git(cwd, ["add", "-A"]);
  git(cwd, [
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    message,
  ]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

const SCRIPTS: Record<string, string> = {
  "pass.mjs": "process.stdout.write('pass ok');\n",
  "fail.mjs": "process.stderr.write('boom');\nprocess.exit(3);\n",
  "slow.mjs": "setTimeout(() => {}, 30_000);\n",
  "chatty.mjs": "process.stdout.write('x'.repeat(200_000));\n",
  "read-export.mjs": [
    "import { readFileSync, writeFileSync, existsSync } from 'node:fs';",
    "if (existsSync('.git')) { process.exit(9); }",
    "readFileSync('README.md', 'utf8');",
    "writeFileSync('built.txt', 'artifact');",
    "process.stdout.write('export ok');",
  ].join("\n"),
  "hostile.mjs": [
    "import { readFileSync } from 'node:fs';",
    "readFileSync(process.argv[2], 'utf8');",
  ].join("\n"),
  "path-check.mjs": [
    "import { execFileSync } from 'node:child_process';",
    "process.stdout.write(execFileSync('node', ['--version'], { encoding: 'utf8' }).trim());",
  ].join("\n"),
};

function makeRepo(): { repo: string; head: string } {
  const root = makeRoot("orrery-review-checks-repo-");
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  writeFileSync(join(root, "README.md"), "# fixture\n");
  commit(root, "base");
  for (const [name, source] of Object.entries(SCRIPTS)) {
    writeFileSync(join(root, name), source);
  }
  const head = commit(root, "head");
  return { repo: root, head };
}

function limits(overrides: Partial<ReviewCheckLimits> = {}): ReviewCheckLimits {
  return { ...DEFAULT_REVIEW_CHECK_LIMITS, ...overrides };
}

function config(
  checks: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
): ReviewChecksConfig {
  return parseReviewChecksConfig({ checks, ...extra }, "test-checks.json");
}

function check(
  id: string,
  args: string[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, label: id, command: process.execPath, args, ...extra };
}

function evidenceMap(run: Awaited<ReturnType<typeof runReviewChecks>>): Map<string, string> {
  return new Map(run.checks.map((outcome) => [outcome.id, outcome.status]));
}

describe("checks.json", () => {
  it("loads a missing file as no allowlist and rejects a malformed one", () => {
    const dir = makeRoot("orrery-review-checks-config-");
    expect(loadReviewChecksConfig(dir)).toBeUndefined();
    writeFileSync(join(dir, "checks.json"), "{not json");
    expect(() => loadReviewChecksConfig(dir)).toThrow(/Invalid checks.json/);
  });

  it("accepts a bare array and an object with budgets, and refuses duplicates and relative commands", () => {
    const bare = parseReviewChecksConfig([check("unit", ["pass.mjs"])], "test");
    expect(bare.checks[0]?.id).toBe("unit");
    expect(bare.limits).toEqual(DEFAULT_REVIEW_CHECK_LIMITS);

    const withLimits = config([check("unit", [])], {
      limits: { timeoutMs: 2_000, maxOutputBytes: 8_192 },
    });
    expect(withLimits.limits.timeoutMs).toBe(2_000);
    expect(withLimits.limits.maxOutputBytes).toBe(8_192);
    expect(withLimits.limits.maxRunMs).toBe(DEFAULT_REVIEW_CHECK_LIMITS.maxRunMs);

    expect(() => config([check("unit", []), check("unit", [])])).toThrow(/duplicate check id/);
    expect(() => config([{ id: "unit", label: "Unit", command: "node" }])).toThrow(/absolute path/);
    expect(() => config([{ ...check("unit", []), env: { ORRERY_URL: "http://evil" } }])).toThrow(
      /Invalid checks.json/,
    );
  });

  it("rejects a check id outside the stable pattern", () => {
    expect(() => config([{ id: "Unit Test", label: "Unit", command: process.execPath }])).toThrow(
      /Invalid checks.json/,
    );
  });
});

describe.skipIf(!confined)("real check isolation", () => {
  it("proves host, socket, credential, Git-state and shell denial while the approved runtime still runs", async () => {
    makeRepo();
    const proof = await proveCheckIsolation({
      backend: requireBackend(),
      config: config([check("unit", ["pass.mjs"])]),
      limits: limits(),
      prlimitPath: requirePrlimit(),
    });
    expect(proof.verified).toBe(true);
    expect(proof.backend).toBe("bubblewrap");
    const outcomes = new Map(proof.checks.map((entry) => [entry.id, entry.outcome]));
    const denied = [
      "host_read",
      "host_write",
      "credential_read",
      "socket_connect",
      "network_connect",
      "git_state_read",
      "shell_exec",
    ] as const;
    for (const id of denied) {
      expect(outcomes.get(id)).toBe("denied");
    }
    const allowed = ["export_read", "work_write", "runtime_exec", "limits_applied"] as const;
    for (const id of allowed) {
      expect(outcomes.get(id)).toBe("allowed");
    }
  });

  it("runs approved checks against a fresh export with no shared Git state and honest skips", async () => {
    const { repo, head } = makeRepo();
    const checkRoot = makeRoot("orrery-review-checks-runs-");
    const run = await runReviewChecks({
      repoPath: repo,
      head,
      checkRoot,
      config: config(
        [
          check("pass", ["pass.mjs"]),
          check("fail", ["fail.mjs"]),
          check("export", ["read-export.mjs"]),
          check("path", ["path-check.mjs"]),
          check("network", ["pass.mjs"], { requiresNetwork: true }),
          check("postgres", ["pass.mjs"], { requiredServices: ["postgres"] }),
          check("missing-tool", ["pass.mjs"], { command: "/definitely/missing/tool" }),
        ],
        { path: [dirname(process.execPath)] },
      ),
      backend: requireBackend(),
      prlimitPath: requirePrlimit(),
    });

    expect(evidenceMap(run)).toEqual(
      new Map([
        ["pass", "passed"],
        ["fail", "failed"],
        ["export", "passed"],
        ["path", "passed"],
        ["network", "skipped"],
        ["postgres", "skipped"],
        ["missing-tool", "skipped"],
      ]),
    );
    const byId = new Map(run.checks.map((outcome) => [outcome.id, outcome]));
    expect(byId.get("fail")?.exitCode).toBe(3);
    expect(byId.get("network")?.skipReason).toBe("network_unavailable");
    expect(byId.get("postgres")?.skipReason).toBe("service_unavailable");
    expect(byId.get("postgres")?.detail).toContain("postgres");
    expect(byId.get("missing-tool")?.skipReason).toBe("tool_unavailable");
    expect(run.exported.files).toBeGreaterThan(0);
    expect(run.cleanup).toBe("removed");
    expect(readdirSync(checkRoot)).toEqual([]);
    expect(run.logs.find((log) => log.id === "fail")?.stdoutTail).toBe("");
    expect(run.logs.find((log) => log.id === "fail")?.stderrTail).toBe("boom");
  });

  it("fails a check that reaches for a host file, because the export is the only content", async () => {
    const { repo, head } = makeRepo();
    const outside = makeRoot("orrery-review-checks-outside-");
    const secret = join(outside, "secret.txt");
    writeFileSync(secret, "host secret\n");
    const run = await runReviewChecks({
      repoPath: repo,
      head,
      checkRoot: makeRoot("orrery-review-checks-hostile-"),
      config: config([check("hostile", ["hostile.mjs", secret])]),
      backend: requireBackend(),
      prlimitPath: requirePrlimit(),
    });
    expect(run.checks[0]?.status).toBe("failed");
    expect(run.checks[0]?.exitCode).not.toBe(0);
  });

  it("refuses an unapproved check id before creating an environment", async () => {
    const { repo, head } = makeRepo();
    const checkRoot = makeRoot("orrery-review-checks-refuse-");
    await expect(
      runReviewChecks({
        repoPath: repo,
        head,
        checkRoot,
        checkIds: ["not-approved"],
        config: config([check("pass", ["pass.mjs"])]),
        backend: requireBackend(),
        prlimitPath: requirePrlimit(),
      }),
    ).rejects.toMatchObject({ reason: "review_check_not_allowed" });
    expect(readdirSync(checkRoot)).toEqual([]);
  });

  it("refuses a branch name or abbreviated id instead of letting the pin move", async () => {
    const { repo } = makeRepo();
    await expect(
      runReviewChecks({
        repoPath: repo,
        head: "main",
        checkRoot: makeRoot("orrery-review-checks-branch-"),
        config: config([check("pass", ["pass.mjs"])]),
        backend: requireBackend(),
        prlimitPath: requirePrlimit(),
      }),
    ).rejects.toMatchObject({ reason: "review_target_resolution_unsupported" });
  });

  it("bounds a check with its timeout, its output and the overall run budget", async () => {
    const repoRoot = makeRepo();
    const run = await runReviewChecks({
      repoPath: repoRoot.repo,
      head: repoRoot.head,
      checkRoot: makeRoot("orrery-review-checks-budget-"),
      config: config([
        check("slow", ["slow.mjs"], { timeoutMs: 1_500 }),
        check("slow-again", ["slow.mjs"], { timeoutMs: 1_500 }),
        check("after", ["pass.mjs"]),
      ]),
      limits: { timeoutMs: 60_000, maxRunMs: 2_500 },
      backend: requireBackend(),
      prlimitPath: requirePrlimit(),
    });
    const byId = new Map(run.checks.map((outcome) => [outcome.id, outcome]));
    expect(byId.get("slow")?.status).toBe("failed");
    expect(byId.get("slow")?.timedOut).toBe(true);
    expect(byId.get("after")?.status).toBe("unrun");
    expect(byId.get("after")?.skipReason).toBe("budget_exhausted");
    expect(run.cleanup).toBe("removed");

    const output = await runReviewChecks({
      repoPath: repoRoot.repo,
      head: repoRoot.head,
      checkRoot: makeRoot("orrery-review-checks-output-"),
      config: config([check("chatty", ["chatty.mjs"])]),
      limits: { maxOutputBytes: 1_024 },
      backend: requireBackend(),
      prlimitPath: requirePrlimit(),
    });
    expect(output.checks[0]?.status).toBe("failed");
    expect(output.checks[0]?.outputExceeded).toBe(true);
  }, 30_000);

  it("kills the running check and removes its environment on cancellation", async () => {
    const { repo, head } = makeRepo();
    const checkRoot = makeRoot("orrery-review-checks-cancel-");
    const controller = new AbortController();
    const pending = runReviewChecks({
      repoPath: repo,
      head,
      checkRoot,
      config: config([
        check("slow", ["slow.mjs"], { timeoutMs: 60_000 }),
        check("after", ["pass.mjs"]),
      ]),
      backend: requireBackend(),
      prlimitPath: requirePrlimit(),
      signal: controller.signal,
      onProgress: (event) => {
        if (event.kind === "started") controller.abort();
      },
    });
    const run = await pending;
    expect(run.cancelled).toBe(true);
    expect(run.checks.every((outcome) => outcome.status === "unrun")).toBe(true);
    expect(run.checks.every((outcome) => outcome.skipReason === "cancelled")).toBe(true);
    expect(readdirSync(checkRoot)).toEqual([]);
  }, 30_000);

  it("refuses to run when the sandbox proof fails, with no silent downgrade", async () => {
    const { repo, head } = makeRepo();
    const failedProof: ReviewCheckIsolationProof = {
      backend: "bubblewrap",
      verifiedAt: new Date().toISOString(),
      checks: [],
      verified: false,
      failure: "user namespaces are restricted",
    };
    await expect(
      runReviewChecks({
        repoPath: repo,
        head,
        checkRoot: makeRoot("orrery-review-checks-unverified-"),
        config: config([check("pass", ["pass.mjs"])]),
        backend: requireBackend(),
        prlimitPath: requirePrlimit(),
        prove: async () => failedProof,
      }),
    ).rejects.toMatchObject({ reason: "review_verification_unverified" });
  });

  it("refuses a broad toolchain root instead of mounting a shell or host config", () => {
    const root = makeRoot("orrery-review-checks-broad-");
    const workDir = join(root, "work");
    const homeDir = join(root, "home");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    expect(() =>
      buildCheckConfinementPlan({
        backend: requireBackend(),
        command: process.execPath,
        args: [],
        runtimePaths: ["/usr/bin"],
        workDir,
        homeDir,
      }),
    ).toThrow(/too broad or sensitive/);
  });
});

function markerFor(pid: number, startedAt: string): string {
  return `${JSON.stringify({ version: 1, pid, startedAt, head: "0".repeat(40) })}\n`;
}

describe("restart cleanup", () => {
  it("removes dead and stale environments but keeps a live run", async () => {
    const root = makeRoot("orrery-review-checks-reclaim-");
    const now = Date.now();
    const dead = join(root, "run-dead");
    const live = join(root, "run-live");
    const stale = join(root, "run-stale");
    const unmarkedCurrent = join(root, "run-unmarked-current");
    const unmarkedOld = join(root, "run-unmarked-old");
    for (const path of [dead, live, stale, unmarkedCurrent, unmarkedOld]) {
      mkdirSync(path, { recursive: true });
    }
    writeFileSync(join(dead, "run.json"), markerFor(999_999, new Date(now).toISOString()));
    writeFileSync(join(live, "run.json"), markerFor(process.pid, new Date(now).toISOString()));
    writeFileSync(
      join(stale, "run.json"),
      markerFor(process.pid, new Date(now - 48 * 60 * 60 * 1000).toISOString()),
    );
    const old = new Date(now - 48 * 60 * 60 * 1000);
    utimesSync(unmarkedOld, old, old);

    const removed = await reclaimAbandonedReviewChecks({
      root,
      now,
      isAlive: (pid) => pid === process.pid,
    });
    expect({ removed, left: readdirSync(root).toSorted() }).toEqual({
      removed: 3,
      left: ["run-live", "run-unmarked-current"],
    });
    expect(() => statSync(dead)).toThrow(/ENOENT/);
    expect(() => statSync(stale)).toThrow(/ENOENT/);
    expect(() => statSync(unmarkedOld)).toThrow(/ENOENT/);
    expect(statSync(live).isDirectory()).toBe(true);
    expect(statSync(unmarkedCurrent).isDirectory()).toBe(true);
  });
});

describe("refusal typing", () => {
  it("uses a typed refusal for an empty allowlist", async () => {
    await expect(
      runReviewChecks({
        repoPath: makeRoot("orrery-review-checks-empty-repo-"),
        head: "0".repeat(40),
        config: config([]),
      }),
    ).rejects.toBeInstanceOf(ReviewCheckRefusalError);
  });
});
