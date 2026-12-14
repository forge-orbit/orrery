import { execFileSync } from "node:child_process";
import {
  appendFile,
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  StreamBatchResponse,
  StreamChunk,
  type StreamChunk as StreamChunkType,
} from "@orrery/contract";
import { mainCheckoutRoot } from "./checkout.ts";
import { readRunnerRequestError, RunnerRequestError } from "./client.ts";
import { isEnoent, isPidAlive, readPidFromJson } from "./fs-utils.ts";
import { assertSecureOrigin, canonicalizeServerUrl } from "./origin.ts";
import { stateDirectory } from "./paths.ts";

const OWNER_LOCK_FILENAME = "owner.lock";
const STREAM_FILENAME = "stream.jsonl";
const SAFE_ATTEMPT_ID = /^[A-Za-z0-9._-]+$/;

/** Default retention window for orphaned spool directories (7 days). */
export const DEFAULT_ORPHAN_SPOOL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SWEEP_MAX_ENTRIES = 200;

/**
 * Local spool for structured ACP events (#199, ADR-0014). This module never
 * imports the server: it writes JSONL durably to `<stateDir>/runs/` (outside
 * any target git repository) and flushes idempotent HTTP batches from an
 * O(batch) in-memory pending queue, so a dropped connection can replay
 * `fromSeq..toSeq` without duplicating chunks or re-parsing the full file on
 * every tick.
 */

/** The main checkout root, even when called from an isolated runner worktree. */
export function mainRepositoryRoot(repoPath: string): string {
  // First `worktree ` entry: uniform for main checkouts, linked worktrees and
  // submodules. The old `--git-common-dir` dirname escaped submodules into
  // the superproject's `.git/modules` directory.
  try {
    return mainCheckoutRoot(repoPath);
  } catch {
    const commonGitDir = execFileSync(
      "git",
      ["-C", repoPath, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8" },
    ).trim();
    return dirname(commonGitDir);
  }
}

/** Validate `dispatchAttemptId` as a single safe path segment (no traversal). */
export function validateDispatchAttemptId(dispatchAttemptId: string): string {
  if (
    dispatchAttemptId === "" ||
    dispatchAttemptId === "." ||
    dispatchAttemptId === ".." ||
    !SAFE_ATTEMPT_ID.test(dispatchAttemptId)
  ) {
    throw new Error(
      `Invalid dispatchAttemptId '${dispatchAttemptId}': must be a single path segment matching [A-Za-z0-9._-]+.`,
    );
  }
  return dispatchAttemptId;
}

/** Spool files live under the Runner's XDG state directory, never inside a repo. */
export function spoolDirectory(stateDir?: string): string {
  return join(stateDir ?? stateDirectory(), "runs");
}

export function spoolAttemptDir(spoolDir: string, dispatchAttemptId: string): string {
  return join(spoolDir, validateDispatchAttemptId(dispatchAttemptId));
}

export function spoolFilePath(spoolDir: string, dispatchAttemptId: string): string {
  return join(spoolAttemptDir(spoolDir, dispatchAttemptId), STREAM_FILENAME);
}

export interface SpoolEntry {
  kind: StreamChunkType["kind"];
  visibility?: StreamChunkType["visibility"];
  eventType?: string;
  summary?: string;
  data?: Record<string, unknown>;
  diagnostic?: StreamChunkType["diagnostic"];
}

export interface StreamSpoolOptions {
  /** Explicit spool root (`runs/`); defaults to `spoolDirectory()`. */
  spoolDir?: string | undefined;
  dispatchAttemptId: string;
  /** Server origin, e.g. http://127.0.0.1:8080. */
  apiBaseUrl: string;
  runnerId: string;
  dispatchId: string;
  /** Host credential (`orr_rh_...`) sent as a Bearer token. */
  credential: string;
  fetch?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  maxBatchSize?: number;
  maxAttempts?: number;
}

export interface SpoolCleanupResult {
  pruned: boolean;
  ackedSeq: number;
}

const noop = (): void => {};

const defaultSleep = (milliseconds: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref();
  });

export class StreamSpool {
  readonly attemptDir: string;
  readonly file: string;
  private readonly ownerLockFile: string;
  private readonly spoolRoot: string;
  private readonly options: StreamSpoolOptions;
  private nextSeq = 1;
  private ackedSeq = 0;
  private pending: StreamChunkType[] = [];
  private closed = false;
  private dirPrepared = false;
  private writeChain: Promise<void> = Promise.resolve();
  private flushTail: Promise<void> = Promise.resolve();
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (milliseconds: number) => Promise<void>;
  private readonly maxBatchSize: number;
  private readonly maxAttempts: number;
  private readonly apiBaseUrl: string;

  constructor(options: StreamSpoolOptions) {
    this.options = options;
    this.spoolRoot = options.spoolDir ?? spoolDirectory();
    this.attemptDir = spoolAttemptDir(this.spoolRoot, options.dispatchAttemptId);
    this.file = join(this.attemptDir, STREAM_FILENAME);
    this.ownerLockFile = join(this.attemptDir, OWNER_LOCK_FILENAME);
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.sleepFn = options.sleep ?? defaultSleep;
    this.maxBatchSize = options.maxBatchSize ?? 100;
    this.maxAttempts = options.maxAttempts ?? 4;
    // Credentialed flushes share the origin trust boundary: canonicalize and
    // enforce the insecure-HTTP gate up front (warning is once per origin).
    this.apiBaseUrl = canonicalizeServerUrl(options.apiBaseUrl);
    assertSecureOrigin(this.apiBaseUrl);
  }

  /**
   * Restore sequence numbers and pending unacked chunks after a process
   * restart; the JSONL file on disk is the recovery source of truth.
   *
   * When the attempt directory already exists, refreshes `owner.lock` BEFORE
   * reading `stream.jsonl` so a concurrent peer `sweepOrphanedSpools()` cannot
   * race and remove an aging spool during reopen. If a crash left a truncated
   * trailing line without a newline, appends `\n` so subsequent chunks never
   * concatenate onto the corrupt tail.
   */
  async open(): Promise<this> {
    let dirExists = false;
    try {
      dirExists = (await stat(this.attemptDir)).isDirectory();
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
    if (dirExists) {
      await this.ensureDirReady();
    }
    let contents: string;
    try {
      contents = await readFile(this.file, "utf8");
    } catch (error) {
      if (isEnoent(error)) return this;
      throw error;
    }
    const bySeq = new Map<number, StreamChunkType>();
    let highest = 0;
    for (const line of contents.split("\n")) {
      if (line === "") continue;
      let value: unknown;
      try {
        value = JSON.parse(line) as unknown;
      } catch {
        // A truncated trailing line after a crash must not drop valid chunks.
        continue;
      }
      const parsed = StreamChunk.safeParse(value);
      if (parsed.success) {
        bySeq.set(parsed.data.seq, parsed.data);
        highest = Math.max(highest, parsed.data.seq);
      }
    }
    this.nextSeq = highest + 1;
    this.pending = [...bySeq.values()].toSorted((a, b) => a.seq - b.seq);
    if (contents.length > 0 && !contents.endsWith("\n")) {
      await appendFile(this.file, "\n", { encoding: "utf8", mode: 0o600 });
      await chmod(this.file, 0o600);
    }
    return this;
  }

  private async ensureDirReady(): Promise<void> {
    if (this.dirPrepared) return;
    await mkdir(this.spoolRoot, { recursive: true, mode: 0o700 });
    await chmod(this.spoolRoot, 0o700);
    await mkdir(this.attemptDir, { recursive: true, mode: 0o700 });
    await chmod(this.attemptDir, 0o700);
    const lockPayload = `${JSON.stringify({ pid: process.pid, openedAt: new Date().toISOString() })}\n`;
    await writeFile(this.ownerLockFile, lockPayload, { encoding: "utf8", mode: 0o600 });
    await chmod(this.ownerLockFile, 0o600);
    this.dirPrepared = true;
  }

  /**
   * Append one ordered line to the JSONL spool. Sequence allocation and
   * pending-queue insertion happen inside the serialized write queue ONLY after
   * `appendFile` succeeds, so a failed disk write never creates a sequence gap.
   */
  async append(entry: SpoolEntry): Promise<StreamChunkType> {
    const write = this.writeChain.then(async () => {
      if (this.closed) {
        throw new Error("StreamSpool is closed; cannot append further chunks.");
      }
      const seq = this.nextSeq;
      const chunk = StreamChunk.parse({
        ...entry,
        ...(entry.kind === "raw_output" ? { visibility: "owner_only" as const } : {}),
        seq,
      });
      try {
        await this.ensureDirReady();
        await appendFile(this.file, `${JSON.stringify(chunk)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
        await chmod(this.file, 0o600);
      } catch (error) {
        this.dirPrepared = false;
        throw error;
      }
      this.nextSeq = seq + 1;
      this.pending.push(chunk);
      return chunk;
    });
    this.writeChain = write.then(noop, noop);
    return write;
  }

  /**
   * Flush every unacknowledged line as idempotent `fromSeq..toSeq` windows in
   * O(batchSize) steady-state work from the in-memory pending queue. Concurrent
   * callers (periodic tick, final flush, reconnect) are coalesced: each waits
   * for the previous flush instead of sending a duplicate window.
   */
  async flush(): Promise<number> {
    const previous = this.flushTail;
    let release: () => void = noop;
    this.flushTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      // A fire-and-forget append may still be in flight; never slice before its
      // write promise settles or the final chunk is missed.
      await this.writeChain;
      for (;;) {
        this.dropAcked();
        const window = this.pending.slice(0, this.maxBatchSize);
        if (window.length === 0) return this.ackedSeq;
        const before = this.ackedSeq;
        const advanced = await this.sendWindow(window);
        this.dropAcked();
        if (!advanced || this.ackedSeq === before) return this.ackedSeq;
      }
    } finally {
      release();
    }
  }

  /**
   * Latch the spool closed inside `writeChain`, wait for any in-flight flush,
   * and remove the attempt directory if every appended chunk was acknowledged.
   * When an unacknowledged tail remains, preserve `stream.jsonl` and unlink
   * `owner.lock` (refreshing the attempt directory mtime for a fresh 7-day
   * inspection window).
   */
  async closeAndCleanup(): Promise<SpoolCleanupResult> {
    const latch = this.writeChain.then(() => {
      this.closed = true;
    });
    this.writeChain = latch.then(noop, noop);
    await latch;
    await this.flushTail.catch(noop);
    this.dropAcked();
    const fullyAcked = this.pending.length === 0 && this.ackedSeq >= this.nextSeq - 1;
    if (fullyAcked) {
      await rm(this.attemptDir, { recursive: true, force: true });
      return { pruned: true, ackedSeq: this.ackedSeq };
    }
    try {
      await unlink(this.ownerLockFile);
    } catch {
      // Best-effort owner lock release; preserved stream.jsonl remains intact.
    }
    return { pruned: false, ackedSeq: this.ackedSeq };
  }

  private dropAcked(): void {
    if (this.pending.length === 0) return;
    let keepFrom = 0;
    while (keepFrom < this.pending.length && this.pending[keepFrom]!.seq <= this.ackedSeq) {
      keepFrom += 1;
    }
    if (keepFrom > 0) {
      this.pending = this.pending.slice(keepFrom);
    }
  }

  private async sendWindow(window: readonly StreamChunkType[]): Promise<boolean> {
    const fromSeq = window[0]?.seq;
    const toSeq = window.at(-1)?.seq;
    if (fromSeq === undefined || toSeq === undefined) return false;
    const { runnerId, dispatchId, credential, dispatchAttemptId } = this.options;
    const url = `${this.apiBaseUrl}/api/runners/${encodeURIComponent(runnerId)}/dispatches/${encodeURIComponent(dispatchId)}/stream`;
    let attempt = 0;
    for (;;) {
      const response = await this.fetchFn(url, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${credential}`,
        },
        body: JSON.stringify({ dispatchAttemptId, fromSeq, toSeq, chunks: window }),
      });
      if (response.status === 429) {
        // Native backpressure: wait for Retry-After, then replay the same window.
        const header = Number(response.headers.get("retry-after") ?? "1");
        const retryAfter = Math.max(0, Number.isFinite(header) ? header : 1);
        attempt += 1;
        if (attempt >= this.maxAttempts) {
          const parsed = await readRunnerRequestError(response);
          throw new RunnerRequestError(
            429,
            parsed.code ?? "stream_rate_limited",
            `stream batch still backpressured after ${attempt} attempts`,
          );
        }
        await this.sleepFn(retryAfter * 1000);
        continue;
      }
      if (!response.ok) {
        if (response.status >= 500 && attempt + 1 < this.maxAttempts) {
          attempt += 1;
          await this.sleepFn(100 * 2 ** attempt);
          continue;
        }
        throw await readRunnerRequestError(response);
      }
      const body = StreamBatchResponse.parse(await response.json());
      const acked = Math.min(body.ackedSeq, toSeq);
      const advanced = acked > this.ackedSeq;
      this.ackedSeq = Math.max(this.ackedSeq, acked);
      return advanced;
    }
  }
}

export async function createStreamSpool(options: StreamSpoolOptions): Promise<StreamSpool> {
  return new StreamSpool(options).open();
}

export interface SweepOrphanedSpoolsOptions {
  spoolDir?: string | undefined;
  maxAgeMs?: number | undefined;
  maxEntries?: number | undefined;
  nowMs?: number | undefined;
}

/**
 * Bounded, best-effort startup sweep of `<stateDir>/runs/`. Removes orphaned
 * attempt directories whose newest mtime (`max(dir.mtime, stream.jsonl.mtime)`)
 * exceeds `maxAgeMs` (default 7 days), while unconditionally skipping any
 * directory whose `owner.lock` names a live PID.
 */
export async function sweepOrphanedSpools(
  options: SweepOrphanedSpoolsOptions = {},
): Promise<number> {
  const dir = options.spoolDir ?? spoolDirectory();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_ORPHAN_SPOOL_MAX_AGE_MS;
  const maxEntries = options.maxEntries ?? DEFAULT_SWEEP_MAX_ENTRIES;
  const nowMs = options.nowMs ?? Date.now();

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }

  let inspected = 0;
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (inspected >= maxEntries) break;
    inspected += 1;
    const attemptDir = join(dir, entry.name);
    try {
      // Never sweep a spool held by a live Runner process regardless of mtime.
      let ownerPid: number | undefined;
      try {
        ownerPid = readPidFromJson(await readFile(join(attemptDir, OWNER_LOCK_FILENAME), "utf8"));
      } catch {
        ownerPid = undefined;
      }
      if (ownerPid !== undefined && isPidAlive(ownerPid)) continue;

      const dirStat = await stat(attemptDir);
      let newestMtime = dirStat.mtimeMs;
      try {
        const streamStat = await stat(join(attemptDir, STREAM_FILENAME));
        newestMtime = Math.max(newestMtime, streamStat.mtimeMs);
      } catch {
        // Missing stream.jsonl: directory mtime alone decides age.
      }
      if (nowMs - newestMtime > maxAgeMs) {
        await rm(attemptDir, { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // Ignore individual entry races/errors so startup sweep never fails.
    }
  }
  return removed;
}
