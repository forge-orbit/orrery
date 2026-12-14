import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { afterAll, describe, expect, it } from "vitest";
import { readRunnerRequestError, RunnerRequestError } from "./client.ts";
import {
  createStreamSpool,
  spoolAttemptDir,
  spoolDirectory,
  spoolFilePath,
  sweepOrphanedSpools,
  type StreamSpoolOptions,
} from "./spool.ts";

const directories: string[] = [];
const makeDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), "orrery-spool-test-"));
  directories.push(dir);
  return dir;
};

afterAll(async () => {
  await Promise.all(directories.map((dir) => rm(dir, { recursive: true, force: true })));
});

const SendSchema = z.object({
  fromSeq: z.number(),
  toSeq: z.number(),
  chunks: z.array(z.object({ seq: z.number() })),
});
type Send = z.infer<typeof SendSchema>;
const bodyAsSend = (init: RequestInit | undefined): Send =>
  SendSchema.parse(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const ackAllFetch: typeof fetch = async (_input, init) => {
  const body = bodyAsSend(init);
  return json(200, { ackedSeq: body.toSeq });
};

async function options(
  spoolDir: string,
  overrides: Partial<StreamSpoolOptions> = {},
): Promise<StreamSpoolOptions> {
  return {
    spoolDir,
    dispatchAttemptId: "attempt-199",
    apiBaseUrl: "http://127.0.0.1:8080",
    runnerId: "runner-1",
    dispatchId: "dispatch-1",
    credential: "orr_rh_test",
    sleep: async () => {},
    ...overrides,
  };
}

describe("local JSONL stream spool (ADR-0014)", () => {
  it("resolves spools under <stateDir>/runs/<dispatchAttemptId>/stream.jsonl and rejects path traversal", async () => {
    const stateDir = await makeDir();
    const runsDir = spoolDirectory(stateDir);
    expect(runsDir).toBe(join(stateDir, "runs"));
    expect(spoolFilePath(runsDir, "attempt-199")).toBe(
      join(stateDir, "runs", "attempt-199", "stream.jsonl"),
    );

    for (const badId of ["", ".", "..", "../escape", "a/b", "a\\b", "bad id", "a\0b"]) {
      expect(() => spoolFilePath(runsDir, badId)).toThrow(/dispatchAttemptId/i);
      await expect(
        createStreamSpool(await options(runsDir, { dispatchAttemptId: badId })),
      ).rejects.toThrow(/dispatchAttemptId/i);
    }
  });

  it("enforces 0700 directory and 0600 file permissions on runs/, attempt dir, owner.lock, and stream.jsonl", async () => {
    const stateDir = await makeDir();
    const runsDir = spoolDirectory(stateDir);
    const spool = await createStreamSpool(await options(runsDir));
    await spool.append({ kind: "raw_output", visibility: "owner_only", data: { line: "secret" } });

    const attemptDir = spoolAttemptDir(runsDir, "attempt-199");
    expect((await stat(runsDir)).mode & 0o777).toBe(0o700);
    expect((await stat(attemptDir)).mode & 0o777).toBe(0o700);
    expect((await stat(spool.file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(attemptDir, "owner.lock"))).mode & 0o777).toBe(0o600);
  });

  it("appends idempotent sequence numbers and survives a restart", async () => {
    const dir = await makeDir();
    const spool = await createStreamSpool(await options(dir));
    await spool.append({ kind: "event", eventType: "tool_call", summary: "npm test" });
    await spool.append({
      kind: "diagnostic",
      diagnostic: { kind: "usage_limit", version: 1, message: "rate limited" },
    });
    await spool.append({ kind: "raw_output", visibility: "owner_only", data: { line: "secret" } });

    const lines = (await readFile(spool.file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => z.object({ seq: z.number() }).parse(JSON.parse(line)));
    expect(lines.map((line) => line.seq)).toEqual([1, 2, 3]);

    const reopened = await createStreamSpool(await options(dir));
    const next = await reopened.append({ kind: "event", eventType: "file_diff" });
    expect(next.seq).toBe(4);
  });

  it("leaves zero sequence gap if a disk write fails during append", async () => {
    const dir = await makeDir();
    const sends: Send[] = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      const body = bodyAsSend(init);
      sends.push(body);
      return json(200, { ackedSeq: body.toSeq });
    };
    const spool = await createStreamSpool(await options(dir, { fetch: fetchStub }));
    await spool.append({ kind: "event", summary: "first" });

    // Force a transient write failure by removing write permission on stream.jsonl.
    await chmod(spool.file, 0o400);
    await expect(spool.append({ kind: "event", summary: "fails" })).rejects.toThrow(/EACCES/);

    // Restore permission: next append must allocate seq 2 (not 3), so contiguous acks advance.
    await chmod(spool.file, 0o600);
    const second = await spool.append({ kind: "event", summary: "second" });
    expect(second.seq).toBe(2);
    expect(await spool.flush()).toBe(2);
    expect(sends[0]?.chunks.map((chunk) => chunk.seq)).toEqual([1, 2]);
  });

  it("flushes in steady state from its in-memory queue without re-reading stream.jsonl", async () => {
    const dir = await makeDir();
    const sends: Send[] = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      const body = bodyAsSend(init);
      sends.push(body);
      return json(200, { ackedSeq: body.toSeq });
    };
    const spool = await createStreamSpool(await options(dir, { fetch: fetchStub }));
    await spool.append({ kind: "event", summary: "one" });
    expect(await spool.flush()).toBe(1);

    await spool.append({ kind: "event", summary: "two" });
    // Remove read permission from stream.jsonl (keep write) to prove steady-state
    // flush does not re-read the whole file from disk.
    await chmod(spool.file, 0o200);
    try {
      expect(await spool.flush()).toBe(2);
      expect(sends.map((s) => [s.fromSeq, s.toSeq])).toEqual([
        [1, 1],
        [2, 2],
      ]);
    } finally {
      await chmod(spool.file, 0o600);
    }
  });

  it("replays the same window after 429 Retry-After backpressure", async () => {
    const dir = await makeDir();
    const sends: Send[] = [];
    let backpressured = false;
    const fetchStub: typeof fetch = async (_input, init) => {
      sends.push(bodyAsSend(init));
      if (!backpressured) {
        backpressured = true;
        return json(429, { code: "stream_rate_limited" }, { "retry-after": "0" });
      }
      return json(200, { ackedSeq: 2 });
    };
    const spool = await createStreamSpool(await options(dir, { fetch: fetchStub }));
    await spool.append({ kind: "event", summary: "one" });
    await spool.append({ kind: "event", summary: "two" });

    expect(await spool.flush()).toBe(2);
    expect(sends).toHaveLength(2);
    expect(sends[0]).toMatchObject({ fromSeq: 1, toSeq: 2 });
    expect(sends[1]).toEqual(sends[0]);
    expect(await spool.flush()).toBe(2);
    expect(sends).toHaveLength(2);
  });

  it("re-slices from the acked cursor after a partial ack", async () => {
    const dir = await makeDir();
    const sends: Send[] = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      const body = bodyAsSend(init);
      sends.push(body);
      return json(200, { ackedSeq: body.fromSeq === 1 ? 1 : body.toSeq });
    };
    const spool = await createStreamSpool(
      await options(dir, { maxBatchSize: 2, fetch: fetchStub }),
    );
    for (const summary of ["one", "two", "three", "four"]) {
      await spool.append({ kind: "event", summary });
    }

    expect(await spool.flush()).toBe(4);
    expect(sends.map((send) => [send.fromSeq, send.toSeq])).toEqual([
      [1, 2],
      [2, 3],
      [4, 4],
    ]);
    expect(await spool.flush()).toBe(4);
    expect(sends).toHaveLength(3);
  });

  it("skips a truncated trailing JSONL line (with or without newline) and survives a second crash", async () => {
    const dir = await makeDir();
    const spool = await createStreamSpool(await options(dir));
    await spool.append({ kind: "event", summary: "valid" });
    // Hard crash mid-write without a trailing newline.
    await appendFile(spool.file, '{"seq":2,"kind":"event"', "utf8");

    const reopened = await createStreamSpool(await options(dir));
    expect((await reopened.append({ kind: "event", summary: "next" })).seq).toBe(2);

    // Simulate a second crash before flush: seq 2 must NOT have concatenated onto the corrupt tail.
    const sends: Send[] = [];
    const fetchStub: typeof fetch = async (_input, init) => {
      sends.push(bodyAsSend(init));
      return json(200, { ackedSeq: 2 });
    };
    const reopenedAgain = await createStreamSpool(await options(dir, { fetch: fetchStub }));
    expect(await reopenedAgain.flush()).toBe(2);
    expect(sends[0]?.chunks.map((entry) => entry.seq)).toEqual([1, 2]);
  });

  it("prunes the attempt dir on closeAndCleanup when fully acked and blocks late appends", async () => {
    const dir = await makeDir();
    const spool = await createStreamSpool(await options(dir, { fetch: ackAllFetch }));
    await spool.append({ kind: "event", summary: "done" });
    await spool.flush();

    const attemptDir = spoolAttemptDir(dir, "attempt-199");
    expect(existsSync(attemptDir)).toBe(true);
    const result = await spool.closeAndCleanup();
    expect(result).toEqual({ pruned: true, ackedSeq: 1 });
    expect(existsSync(attemptDir)).toBe(false);

    // Late post-close append must not resurrect the pruned directory.
    await expect(spool.append({ kind: "event", summary: "late" })).rejects.toThrow(/closed/i);
    expect(existsSync(attemptDir)).toBe(false);
  });

  it("preserves stream.jsonl and removes owner.lock on closeAndCleanup when unacked chunks remain", async () => {
    const dir = await makeDir();
    const spool = await createStreamSpool(
      await options(dir, {
        fetch: async () => json(503, { title: "offline" }),
        maxAttempts: 1,
      }),
    );
    await spool.append({ kind: "event", summary: "unacked" });
    await spool.flush().catch(() => {});

    const attemptDir = spoolAttemptDir(dir, "attempt-199");
    const result = await spool.closeAndCleanup();
    expect(result).toEqual({ pruned: false, ackedSeq: 0 });
    expect(existsSync(spool.file)).toBe(true);
    expect(existsSync(join(attemptDir, "owner.lock"))).toBe(false);
  });

  it("sweeps orphaned spools older than 7 days while preserving recent ones and live owner PIDs", async () => {
    const dir = await makeDir();
    const now = Date.now();
    const eightDaysAgo = new Date(now - 8 * 24 * 60 * 60 * 1000);
    const twoDaysAgo = new Date(now - 2 * 24 * 60 * 60 * 1000);

    // 1. Expired orphan (no owner.lock, >7d old) -> removed
    const expiredDir = join(dir, "attempt-expired");
    await mkdir(expiredDir, { recursive: true, mode: 0o700 });
    await writeFile(join(expiredDir, "stream.jsonl"), "{}\n");
    await utimes(join(expiredDir, "stream.jsonl"), eightDaysAgo, eightDaysAgo);
    await utimes(expiredDir, eightDaysAgo, eightDaysAgo);

    // 2. Expired orphan with dead PID owner.lock (>7d old) -> removed
    const deadOwnerDir = join(dir, "attempt-dead-owner");
    await mkdir(deadOwnerDir, { recursive: true, mode: 0o700 });
    await writeFile(join(deadOwnerDir, "stream.jsonl"), "{}\n");
    await writeFile(join(deadOwnerDir, "owner.lock"), JSON.stringify({ pid: 2147483647 }));
    await utimes(join(deadOwnerDir, "stream.jsonl"), eightDaysAgo, eightDaysAgo);
    await utimes(deadOwnerDir, eightDaysAgo, eightDaysAgo);

    // 3. Active attempt with LIVE PID owner.lock (even with >7d mtime!) -> preserved
    const liveDir = join(dir, "attempt-live");
    await mkdir(liveDir, { recursive: true, mode: 0o700 });
    await writeFile(join(liveDir, "stream.jsonl"), "{}\n");
    await writeFile(join(liveDir, "owner.lock"), JSON.stringify({ pid: process.pid }));
    await utimes(join(liveDir, "stream.jsonl"), eightDaysAgo, eightDaysAgo);
    await utimes(liveDir, eightDaysAgo, eightDaysAgo);

    // 4. Recent unacked attempt (no owner.lock, <7d old) -> preserved
    const recentDir = join(dir, "attempt-recent");
    await mkdir(recentDir, { recursive: true, mode: 0o700 });
    await writeFile(join(recentDir, "stream.jsonl"), "{}\n");
    await utimes(join(recentDir, "stream.jsonl"), twoDaysAgo, twoDaysAgo);
    await utimes(recentDir, twoDaysAgo, twoDaysAgo);

    // 5. Old stream.jsonl (>7d) whose attempt dir mtime was refreshed at teardown -> preserved
    const refreshedDir = join(dir, "attempt-refreshed");
    await mkdir(refreshedDir, { recursive: true, mode: 0o700 });
    await writeFile(join(refreshedDir, "stream.jsonl"), "{}\n");
    await utimes(join(refreshedDir, "stream.jsonl"), eightDaysAgo, eightDaysAgo);
    await utimes(refreshedDir, twoDaysAgo, twoDaysAgo);

    const removed = await sweepOrphanedSpools({ spoolDir: dir, nowMs: now });
    expect(removed).toBe(2);
    expect(existsSync(expiredDir)).toBe(false);
    expect(existsSync(deadOwnerDir)).toBe(false);
    expect(existsSync(liveDir)).toBe(true);
    expect(existsSync(recentDir)).toBe(true);
    expect(existsSync(refreshedDir)).toBe(true);
  });

  it("throws a typed RunnerRequestError with Problem Details on 409", async () => {
    const dir = await makeDir();
    const spool = await createStreamSpool(
      await options(dir, {
        fetch: async () =>
          json(409, {
            code: "dispatch_not_pending",
            title: "The dispatch is not pending.",
            detail: "Dispatch already ended.",
          }),
      }),
    );
    await spool.append({ kind: "event", summary: "late chunk" });

    const caught = await spool.flush().catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(RunnerRequestError);
    expect(caught).toMatchObject({
      status: 409,
      code: "dispatch_not_pending",
      message: "Orrery returned 409 (dispatch_not_pending): Dispatch already ended.",
    });
  });

  it("formats proxy 502 HTML/empty responses without a dangling colon", async () => {
    const html502 = new Response("<html><body>502 Bad Gateway</body></html>", {
      status: 502,
      headers: { "content-type": "text/html" },
    });
    const err1 = await readRunnerRequestError(html502);
    expect(err1.status).toBe(502);
    expect(err1.code).toBeNull();
    expect(err1.message).toBe("Orrery returned 502");

    const plain502 = new Response("upstream unavailable", {
      status: 502,
      headers: { "content-type": "text/plain" },
    });
    const err2 = await readRunnerRequestError(plain502);
    expect(err2.message).toBe("Orrery returned 502: upstream unavailable");
  });

  it("rethrows non-ENOENT filesystem errors instead of silently returning empty chunks", async () => {
    const dir = await makeDir();
    await mkdir(spoolFilePath(dir, "attempt-199"), { recursive: true });
    await expect(createStreamSpool(await options(dir))).rejects.toThrow(/EISDIR/);
  });
});
