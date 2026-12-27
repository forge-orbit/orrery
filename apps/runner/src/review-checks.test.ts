import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ReviewCheckLimits } from "@orrery/contract";
import {
  assertSafeReadOnlyTree,
  buildCheckConfinementPlan,
  detectConfinementBackend,
  resolveCheckRuntimePath,
  type ConfinementBackend,
} from "./confinement.ts";
import {
  DEFAULT_REVIEW_CHECK_LIMITS,
  loadReviewChecksConfig,
  parseReviewChecksConfig,
  proveCheckIsolation,
  reclaimAbandonedReviewChecks,
  resolvePrlimit,
  reviewChecksCatalogRevision,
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
  "fill-work.mjs": [
    "import { writeFileSync } from 'node:fs';",
    "const chunk = Buffer.alloc(1024 * 1024, 1);",
    "let total = 0;",
    "try {",
    "  for (let i = 0; i < 100; i++) { writeFileSync(`fill-${i}.bin`, chunk); total += chunk.length; }",
    "} catch (error) {",
    "  console.log(JSON.stringify({ total, code: error.code }));",
    "  process.exit(3);",
    "}",
    "console.log(JSON.stringify({ total, code: 'none' }));",
  ].join("\n"),
  "fill-tmp.mjs": [
    "import { writeFileSync } from 'node:fs';",
    "const chunk = Buffer.alloc(1024 * 1024, 1);",
    "let total = 0;",
    "try {",
    "  for (let i = 0; i < 100; i++) { writeFileSync(`/tmp/fill-${i}.bin`, chunk); total += chunk.length; }",
    "} catch (error) {",
    "  console.log(JSON.stringify({ total, code: error.code }));",
    "  process.exit(3);",
    "}",
    "console.log(JSON.stringify({ total, code: 'none' }));",
  ].join("\n"),
  "tamper.mjs": [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "let exportDenied = false;",
    "try { writeFileSync('/export/README.md', 'tampered'); } catch (error) { exportDenied = error.code === 'EROFS' || error.code === 'EACCES'; }",
    "if (!exportDenied) process.exit(4);",
    "if (readFileSync('README.md', 'utf8') !== '# fixture\\n') process.exit(5);",
    "writeFileSync('README.md', 'changed inside the sandbox');",
    "process.stdout.write('tamper-denied');",
  ].join("\n"),
  "spawn-many.mjs": [
    "import { spawn } from 'node:child_process';",
    "const children = [];",
    "for (let i = 0; i < 24; i++) {",
    "  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });",
    "  children.push(child);",
    "  console.log('spawned', child.pid);",
    "}",
    "setTimeout(() => {}, 30000);",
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
    const { repo } = makeRepo();
    const proof = await proveCheckIsolation({
      backend: requireBackend(),
      config: config([check("unit", ["pass.mjs"])]),
      limits: limits(),
      prlimitPath: requirePrlimit(),
      repoPath: repo,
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
      "nested_runtime_socket",
      "nested_runtime_credential",
    ] as const;
    for (const id of denied) {
      expect(outcomes.get(id)).toBe("denied");
    }
    const allowed = ["export_read", "work_write", "runtime_exec", "limits_applied"] as const;
    for (const id of allowed) {
      expect(outcomes.get(id)).toBe("allowed");
    }
  });

  it("refuses a changed approved declaration before proving or running any check", async () => {
    const { repo, head } = makeRepo();
    const original = config([check("pass", ["pass.mjs"])]);
    const changedSameIdLabel = config([check("pass", ["slow.mjs"])]);
    expect(reviewChecksCatalogRevision(changedSameIdLabel)).not.toBe(
      reviewChecksCatalogRevision(original),
    );
    let proved = false;
    await expect(
      runReviewChecks({
        repoPath: repo,
        head,
        config: changedSameIdLabel,
        expectedCatalogRevision: reviewChecksCatalogRevision(original),
        backend: { name: "bubblewrap", executable: "/definitely/not/bwrap" },
        prlimitPath: "/definitely/not/prlimit",
        prove: async () => {
          proved = true;
          throw new Error("proof must not run after a catalog revision mismatch");
        },
      }),
    ).rejects.toMatchObject({ reason: "review_catalog_changed" });
    expect(proved).toBe(false);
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
    expect(() => resolveCheckRuntimePath("Check toolchain path", "/usr/bin")).toThrow(
      /too broad or sensitive/,
    );
    expect(() => resolveCheckRuntimePath("Check toolchain path", "/etc")).toThrow(
      /too broad or sensitive/,
    );
    expect(() => resolveCheckRuntimePath("Check toolchain path", "/etc/passwd")).toThrow(
      /too broad or sensitive/,
    );
    expect(() => resolveCheckRuntimePath("Check toolchain path", "/var/log")).toThrow(
      /too broad or sensitive/,
    );
    const root = mkdtempSync("/tmp/orrery-review-checks-command-");
    roots.push(root);
    const executable = join(root, "tool");
    writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(() =>
      buildCheckConfinementPlan({
        backend: requireBackend(),
        command: executable,
        args: [],
        workDir: join(root, "missing"),
        wrapperPath: join(root, "missing-wrapper"),
        workBytes: 16 * 1024 * 1024,
        tmpBytes: 8 * 1024 * 1024,
      }),
    ).toThrow(/sensitive host location/);
  });

  it("refuses check runtime directories containing sockets, credentials, sensitive dirs, or escaping symlinks", async () => {
    const scanRoot = mkdtempSync(join(tmpdir(), "orrery-review-checks-runtime-"));
    roots.push(scanRoot);

    const socketDir = join(scanRoot, "rt-socket");
    mkdirSync(join(socketDir, "sub"), { recursive: true });
    const server = createServer((socket) => socket.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(join(socketDir, "sub", "daemon.sock"), () => resolve());
      });
      expect(() =>
        assertSafeReadOnlyTree("Check toolchain path", socketDir, statSync(socketDir), () => false),
      ).toThrow(/Unix socket/);
    } finally {
      server.close();
    }

    const credDir = join(scanRoot, "rt-cred");
    mkdirSync(join(credDir, "sub"), { recursive: true });
    writeFileSync(join(credDir, "sub", "runner-credential.json"), '{"token":"secret"}\n');
    expect(() =>
      assertSafeReadOnlyTree("Check toolchain path", credDir, statSync(credDir), () => false),
    ).toThrow(/credential or secret file/);

    const gitDir = join(scanRoot, "rt-git");
    mkdirSync(join(gitDir, ".git"), { recursive: true });
    expect(() =>
      assertSafeReadOnlyTree("Check toolchain path", gitDir, statSync(gitDir), () => false),
    ).toThrow(/sensitive directory/);

    const cleanDir = join(scanRoot, "rt-clean");
    mkdirSync(join(cleanDir, "bin"), { recursive: true });
    writeFileSync(join(cleanDir, "bin", "tool"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(() =>
      assertSafeReadOnlyTree("Check toolchain path", cleanDir, statSync(cleanDir), () => false),
    ).not.toThrow();
    // Root-level check policy also refuses /tmp itself regardless of contents.
    expect(() => resolveCheckRuntimePath("Check toolchain path", cleanDir)).toThrow(
      /too broad or sensitive/,
    );
  });

  it("mounts only sized tmpfs for writable storage and keeps the host export read-only", async () => {
    const { repo, head } = makeRepo();
    const run = await runReviewChecks({
      repoPath: repo,
      head,
      checkRoot: makeRoot("orrery-review-checks-tamper-"),
      config: config([check("tamper", ["tamper.mjs"])]),
      backend: requireBackend(),
      prlimitPath: requirePrlimit(),
    });
    expect(run.checks[0]?.status).toBe("passed");
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# fixture\n");

    const root = makeRoot("orrery-review-checks-plan-");
    const exportDir = join(root, "export");
    const wrapperPath = join(root, "wrapper.mjs");
    mkdirSync(exportDir);
    writeFileSync(wrapperPath, "// wrapper\n");
    const plan = buildCheckConfinementPlan({
      backend: requireBackend(),
      command: process.execPath,
      args: ["pass.mjs"],
      workDir: exportDir,
      wrapperPath,
      workBytes: 64 * 1024 * 1024,
      tmpBytes: 16 * 1024 * 1024,
    });
    expect(plan.args).not.toContain("--bind");
    expect(plan.args).toContain("--size");
    expect(plan.args).toContain("--tmpfs");
    const exportBind = plan.args.findIndex(
      (value, index) =>
        value === "--ro-bind" &&
        plan.args[index + 1] === exportDir &&
        plan.args[index + 2] === "/export",
    );
    expect(exportBind).toBeGreaterThan(-1);
    expect(plan.args[plan.args.indexOf("--chdir") + 1]).toBe("/work");
    expect(plan.sandbox.workDir).toBe("/work");
    expect(plan.sandbox.homeDir).toBe("/tmp/home");
  });

  it("bounds workspace and tmp storage with ENOSPC inside the sandbox", async () => {
    const { repo, head } = makeRepo();
    const workRun = await runReviewChecks({
      repoPath: repo,
      head,
      checkRoot: makeRoot("orrery-review-checks-fill-work-"),
      config: config([check("fill-work", ["fill-work.mjs"])]),
      limits: { maxWorkBytes: 16 * 1024 * 1024, maxTmpBytes: 8 * 1024 * 1024 },
      backend: requireBackend(),
      prlimitPath: requirePrlimit(),
    });
    expect(workRun.checks[0]?.status).toBe("failed");
    expect(workRun.checks[0]?.exitCode).toBe(3);
    const workLog = parseFillLog(workRun.logs[0]?.stdoutTail);
    expect(workLog.code).toBe("ENOSPC");
    expect(workLog.total).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# fixture\n");

    const tmpRun = await runReviewChecks({
      repoPath: repo,
      head,
      checkRoot: makeRoot("orrery-review-checks-fill-tmp-"),
      config: config([check("fill-tmp", ["fill-tmp.mjs"])]),
      limits: { maxWorkBytes: 16 * 1024 * 1024, maxTmpBytes: 8 * 1024 * 1024 },
      backend: requireBackend(),
      prlimitPath: requirePrlimit(),
    });
    expect(tmpRun.checks[0]?.status).toBe("failed");
    expect(tmpRun.checks[0]?.exitCode).toBe(3);
    const tmpLog = parseFillLog(tmpRun.logs[0]?.stdoutTail);
    expect(tmpLog.code).toBe("ENOSPC");
    expect(tmpLog.total).toBeLessThanOrEqual(8 * 1024 * 1024);
  }, 60_000);

  it("refuses a pinned export larger than maxWorkBytes before any check starts", async () => {
    const { repo } = makeRepo();
    writeFileSync(join(repo, "large.bin"), Buffer.alloc(17 * 1024 * 1024, 7));
    const head = commit(repo, "large");
    await expect(
      runReviewChecks({
        repoPath: repo,
        head,
        checkRoot: makeRoot("orrery-review-checks-large-export-"),
        config: config([check("pass", ["pass.mjs"])]),
        limits: { maxWorkBytes: 16 * 1024 * 1024 },
        backend: requireBackend(),
        prlimitPath: requirePrlimit(),
      }),
    ).rejects.toMatchObject({
      name: "ReviewCheckRefusalError",
      reason: "review_verification_unsupported",
    });
  }, 60_000);

  it("kills a check tree that exceeds the process budget and leaves no descendants", async () => {
    const { repo, head } = makeRepo();
    const checkRoot = makeRoot("orrery-review-checks-processes-");
    const marker = randomUUID();
    const run = await runReviewChecks({
      repoPath: repo,
      head,
      checkRoot,
      config: config([
        check("spawner", ["spawn-many.mjs"], {
          timeoutMs: 30_000,
          env: { CHECK_TEST_MARKER: marker },
        }),
      ]),
      limits: { maxProcesses: 12, timeoutMs: 30_000 },
      backend: requireBackend(),
      prlimitPath: requirePrlimit(),
    });
    const outcome = run.checks[0];
    expect(outcome?.status).toBe("failed");
    expect(outcome?.processLimitExceeded).toBe(true);
    expect(outcome?.timedOut).toBe(false);
    expect(outcome?.durationMs).toBeLessThan(15_000);
    expect(readdirSync(checkRoot)).toEqual([]);
    const pids = [...(run.logs[0]?.stdoutTail ?? "").matchAll(/spawned (\d+)/g)].map((match) =>
      Number(match[1]),
    );
    expect(pids.length).toBeGreaterThan(0);
    expect(processesWithEnv("CHECK_TEST_MARKER", marker)).toEqual([]);
  }, 60_000);
});

function markerFor(pid: number, startedAt: string): string {
  return `${JSON.stringify({ version: 1, pid, startedAt, head: "0".repeat(40) })}\n`;
}

function parseFillLog(raw: string | undefined): { total?: number; code?: string } {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? "{}");
  } catch {
    return {};
  }
  if (typeof value !== "object" || value === null) return {};
  const total = Reflect.get(value, "total");
  const code = Reflect.get(value, "code");
  return {
    ...(typeof total === "number" ? { total } : {}),
    ...(typeof code === "string" ? { code } : {}),
  };
}

function processesWithEnv(name: string, value: string): number[] {
  const needle = `${name}=${value}\0`;
  const found: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (readFileSync(`/proc/${entry}/environ`, "utf8").includes(needle)) {
        found.push(Number(entry));
      }
    } catch {
      // The process exited while scanning.
    }
  }
  return found;
}

describe("check isolation proof runtime path guard", () => {
  it("refuses a configured runtime path inside the repository or Runner state during the proof", async () => {
    const withRepoPath = config([], { runtimePaths: ["/usr/bin/env"] });
    await expect(
      proveCheckIsolation({
        backend: { name: "bubblewrap", executable: "/usr/bin/bwrap" },
        config: withRepoPath,
        limits: limits(),
        prlimitPath: "/usr/bin/prlimit",
        repoPath: "/usr/bin",
      }),
    ).rejects.toThrow(/inside Runner or repository state/);

    const saved = process.env.ORRERY_RUNNER_CONFIG_DIR;
    process.env.ORRERY_RUNNER_CONFIG_DIR = "/usr/bin";
    try {
      await expect(
        proveCheckIsolation({
          backend: { name: "bubblewrap", executable: "/usr/bin/bwrap" },
          config: withRepoPath,
          limits: limits(),
          prlimitPath: "/usr/bin/prlimit",
          repoPath: makeRepo().repo,
        }),
      ).rejects.toThrow(/inside Runner or repository state/);
    } finally {
      if (saved === undefined) delete process.env.ORRERY_RUNNER_CONFIG_DIR;
      else process.env.ORRERY_RUNNER_CONFIG_DIR = saved;
    }
  });

  it("refuses a symlink inside a denied root even when its target lies outside", () => {
    const root = makeRoot("orrery-runtime-symlink-");
    const denyDir = join(root, "repo");
    const linkInside = join(denyDir, "env");
    mkdirSync(denyDir, { recursive: true });
    symlinkSync("/usr/bin/env", linkInside);

    expect(() => resolveCheckRuntimePath("Check toolchain path", linkInside, [denyDir])).toThrow(
      /inside Runner or repository state/,
    );
  });
});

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
