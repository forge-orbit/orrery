import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { acquireCheckoutLock, lockPath } from "./lock.ts";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orrery-lock-"));
  dirs.push(dir);
  return dir;
}

describe("per-checkout PID lockfile (#264, ADR-0014)", () => {
  it("stores locks under <stateDir>/locks/ (0700/0600), fails fast on live PID, and recovers stale locks", async () => {
    const dir = await makeDir();
    const fp = "a".repeat(64);
    const release = await acquireCheckoutLock({
      fingerprint: fp,
      server: "http://127.0.0.1:8080",
      repoRoot: "/tmp/repo",
      stateDir: dir,
    });
    const expectedPath = join(dir, "locks", `runner-${fp}.lock`);
    expect(lockPath(fp, dir)).toBe(expectedPath);
    expect((await stat(join(dir, "locks"))).mode & 0o777).toBe(0o700);
    expect((await stat(expectedPath)).mode & 0o777).toBe(0o600);

    await expect(
      acquireCheckoutLock({
        fingerprint: fp,
        server: "http://127.0.0.1:8080",
        repoRoot: "/tmp/repo",
        stateDir: dir,
      }),
    ).rejects.toThrow(new RegExp(`pid ${process.pid}`));
    await release();
    expect(existsSync(expectedPath)).toBe(false);

    // After release, acquisition succeeds again.
    const release2 = await acquireCheckoutLock({
      fingerprint: fp,
      server: "http://127.0.0.1:8080",
      repoRoot: "/tmp/repo",
      stateDir: dir,
    });
    await release2();

    // Stale lock from a dead PID is cleaned up.
    const staleFp = "b".repeat(64);
    await writeFile(
      lockPath(staleFp, dir),
      JSON.stringify({
        pid: 2147483647,
        startedAt: new Date().toISOString(),
        server: "x",
        repoRoot: "y",
      }),
      { mode: 0o600 },
    );
    const release3 = await acquireCheckoutLock({
      fingerprint: staleFp,
      server: "http://127.0.0.1:8080",
      repoRoot: "/tmp/repo",
      stateDir: dir,
    });
    const text = await readFile(lockPath(staleFp, dir), "utf8");
    expect(JSON.parse(text).pid).toBe(process.pid);
    await release3();
  });

  it("releases the newly acquired state lock and fails fast when a live legacy configDir lock exists", async () => {
    const stateDir = await makeDir();
    const legacyDir = await makeDir();
    const fp = "c".repeat(64);
    // Use parent PID (guaranteed alive and distinct from process.pid).
    const liveOtherPid = process.ppid;
    await mkdir(legacyDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(legacyDir, `runner-${fp}.lock`),
      JSON.stringify({
        pid: liveOtherPid,
        startedAt: new Date().toISOString(),
        server: "http://127.0.0.1:8080",
        repoRoot: "/tmp/repo",
      }),
      { mode: 0o600 },
    );

    await expect(
      acquireCheckoutLock({
        fingerprint: fp,
        server: "http://127.0.0.1:8080",
        repoRoot: "/tmp/repo",
        stateDir,
        legacyDir,
      }),
    ).rejects.toThrow(new RegExp(`pid ${liveOtherPid}`));
    // The state lock must be released on abort so no orphan lock remains.
    expect(existsSync(lockPath(fp, stateDir))).toBe(false);
  });

  it("ignores a stale legacy configDir lock with a dead PID", async () => {
    const stateDir = await makeDir();
    const legacyDir = await makeDir();
    const fp = "d".repeat(64);
    await writeFile(
      join(legacyDir, `runner-${fp}.lock`),
      JSON.stringify({
        pid: 2147483647,
        startedAt: new Date().toISOString(),
        server: "http://127.0.0.1:8080",
        repoRoot: "/tmp/repo",
      }),
      { mode: 0o600 },
    );

    const release = await acquireCheckoutLock({
      fingerprint: fp,
      server: "http://127.0.0.1:8080",
      repoRoot: "/tmp/repo",
      stateDir,
      legacyDir,
    });
    expect(existsSync(lockPath(fp, stateDir))).toBe(true);
    await release();
  });

  it("ignores corrupt legacy or state lockfiles with non-positive PIDs (0 or -1)", async () => {
    const stateDir = await makeDir();
    const legacyDir = await makeDir();
    for (const [suffix, badPid] of [
      ["e", 0],
      ["f", -1],
    ] as const) {
      const fp = suffix.repeat(64);
      await writeFile(
        join(legacyDir, `runner-${fp}.lock`),
        JSON.stringify({
          pid: badPid,
          startedAt: new Date().toISOString(),
          server: "http://127.0.0.1:8080",
          repoRoot: "/tmp/repo",
        }),
        { mode: 0o600 },
      );
      const release = await acquireCheckoutLock({
        fingerprint: fp,
        server: "http://127.0.0.1:8080",
        repoRoot: "/tmp/repo",
        stateDir,
        legacyDir,
      });
      expect(existsSync(lockPath(fp, stateDir))).toBe(true);
      await release();
    }
  });
});
