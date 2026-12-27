/**
 * A pinned, deliberately legacy Runner client (#402).
 *
 * It speaks only the Runner wire protocol served at revision `5aa2cda` — the
 * commit before the #401 review slices: device enrollment, register, heartbeat,
 * command poll, accept, lease renew, stream ingest and stop. It imports neither
 * the server nor `@orrery/contract`, so a protocol change cannot silently
 * update this fixture. If a newer server stops serving this baseline, the
 * compatibility test fails instead of drifting.
 *
 * This is a faithful protocol fixture, not a shipped Runner. It also refuses a
 * command kind the pinned revision did not know, so a future review command
 * cannot be delivered to an older client unnoticed.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";

export const LEGACY_PROTOCOL_REVISION = "5aa2cda";

/** The outbox kinds an older Runner knew how to apply. */
const KNOWN_COMMAND_KINDS = new Set([
  "dispatch",
  "cancel",
  "input_resolved",
  "probe_model",
  "probe_catalog",
]);

export class LegacyProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LegacyProtocolError";
  }
}

// Local narrowing helpers, deliberately not imported from the live fixture:
// the pinned client must stay independent of the harness that evolves with the
// server.
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : undefined;

const requiredRecord = (value: unknown, label: string): Record<string, unknown> => {
  const record = recordOf(value);
  if (record === undefined) throw new LegacyProtocolError(`${label} is not an object`);
  return record;
};

const requiredString = (value: unknown, label: string): string => {
  if (typeof value !== "string" || value === "") {
    throw new LegacyProtocolError(`${label} is not a nonempty string`);
  }
  return value;
};

/** Runner-level probe commands carried null dispatch ids at the pinned revision. */
const nullableString = (value: unknown, label: string): string | null => {
  if (value === null) return null;
  return requiredString(value, label);
};

const requiredNumber = (value: unknown, label: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new LegacyProtocolError(`${label} is not a number`);
  }
  return value;
};

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

export interface LegacyCommand {
  readonly seq: number;
  readonly kind: string;
  /** Null for runner-level probe commands in the pinned revision. */
  readonly dispatchId: string | null;
  readonly dispatchAttemptId: string | null;
  readonly expiresAt: string;
  readonly payload: Record<string, unknown>;
}

/** A dispatch command always carries both ids. */
export interface LegacyDispatchCommand extends LegacyCommand {
  readonly kind: "dispatch";
  readonly dispatchId: string;
  readonly dispatchAttemptId: string;
}

export interface LegacyAcceptance {
  readonly dispatchId: string;
  readonly dispatchAttemptId: string;
  readonly issueId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly token: string;
}

export interface LegacyStreamChunk {
  readonly seq: number;
  readonly kind: "event";
  readonly visibility?: "project_readers" | "owner_only";
  readonly eventType?: string;
  readonly summary?: string;
  readonly data?: Record<string, unknown>;
}

export interface LegacyEnrollInput {
  readonly baseUrl: string;
  /** The approving human's authenticated browser cookie. */
  readonly humanCookie: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly agentId: string;
  readonly repoPath: string;
  readonly displayName: string;
}

export interface LegacyEnrollment {
  readonly baseUrl: string;
  readonly credential: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly agentId: string;
  readonly repoFingerprint: string;
  readonly displayName: string;
}

export class LegacyRunnerClient {
  readonly baseUrl: string;
  readonly displayName: string;
  readonly hostId: string;
  /** Assigned by {@link register}; a pre-review Runner had no purpose field. */
  runnerId = "";
  /** Command kinds this pinned client has observed from the server. */
  readonly seenCommandKinds: string[] = [];
  private acceptance: LegacyAcceptance | undefined;
  private cursor = 0;
  private readonly credential: string;
  private readonly workspaceId: string;
  private readonly projectId: string;
  private readonly agentId: string;
  private readonly repoFingerprint: string;

  private constructor(enrollment: LegacyEnrollment, hostId: string) {
    this.baseUrl = enrollment.baseUrl;
    this.displayName = enrollment.displayName;
    this.hostId = hostId;
    this.credential = enrollment.credential;
    this.workspaceId = enrollment.workspaceId;
    this.projectId = enrollment.projectId;
    this.agentId = enrollment.agentId;
    this.repoFingerprint = enrollment.repoFingerprint;
  }

  /** Enroll a real Runner host through the pinned device-code flow. */
  static async enroll(input: LegacyEnrollInput): Promise<LegacyRunnerClient> {
    const verifier = randomBytes(32).toString("hex");
    const created = await fetchJson(`${input.baseUrl}/api/runners/device-codes`, {
      method: "POST",
      body: {
        hostDisplayName: input.displayName,
        platform: "linux-x64",
        verifierHash: sha256(verifier),
      },
    });
    const deviceCode = requiredString(created.deviceCode, "deviceCode");
    const userCode = requiredString(created.userCode, "userCode");

    await fetchJson(
      `${input.baseUrl}/api/runners/device-codes/${encodeURIComponent(userCode)}/approve`,
      { method: "POST", cookie: input.humanCookie },
    );
    const exchanged = await fetchJson(`${input.baseUrl}/api/runners/device-codes/token`, {
      method: "POST",
      body: { deviceCode, verifier },
    });
    const repoRoot = realpathSync(
      execFileSync("git", ["-C", input.repoPath, "rev-parse", "--show-toplevel"], {
        encoding: "utf8",
      }).trim(),
    );
    return new LegacyRunnerClient(
      {
        baseUrl: input.baseUrl,
        credential: requiredString(exchanged.credential, "credential"),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        agentId: input.agentId,
        repoFingerprint: sha256(repoRoot),
        displayName: input.displayName,
      },
      requiredString(exchanged.hostId, "hostId"),
    );
  }

  /**
   * Register with exactly the pre-review body: no review purpose, typed
   * capabilities or review catalog fields a newer Runner may send.
   */
  async register(): Promise<Record<string, unknown>> {
    const body = await this.request("POST", "/api/runners/register", {
      workspaceId: this.workspaceId,
      projectId: this.projectId,
      agentId: this.agentId,
      displayName: this.displayName,
      repoFingerprint: this.repoFingerprint,
      capabilities: [],
      maxConcurrency: 1,
      ephemeral: false,
    });
    const runner = requiredRecord(body, "Runner");
    this.runnerId = requiredString(runner.id, "runner.id");
    if (requiredString(runner.hostId, "runner.hostId") !== this.hostId) {
      throw new LegacyProtocolError("register returned a different Runner host");
    }
    return runner;
  }

  async heartbeat(activeSlotCount = 0): Promise<void> {
    await this.request("POST", `/api/runners/${encodeURIComponent(this.runnerId)}/heartbeat`, {
      activeSlotCount,
    });
  }

  /** Poll the durable outbox with the pinned cursor semantics. */
  async poll(waitMs = 0): Promise<LegacyCommand[]> {
    const path = `/api/runners/${encodeURIComponent(this.runnerId)}/commands?afterSeq=${String(this.cursor)}&waitMs=${String(waitMs)}`;
    const body = requiredRecord(await this.request("GET", path), "command batch");
    const commands = Array.isArray(body.commands) ? body.commands : [];
    const parsed = commands.map((raw): LegacyCommand => {
      const command = requiredRecord(raw, "command");
      const kind = requiredString(command.kind, "command.kind");
      if (!KNOWN_COMMAND_KINDS.has(kind)) {
        throw new LegacyProtocolError(
          `the server sent command kind '${kind}', which revision ${LEGACY_PROTOCOL_REVISION} does not support`,
        );
      }
      if (!this.seenCommandKinds.includes(kind)) this.seenCommandKinds.push(kind);
      const dispatchId = nullableString(command.dispatchId, "command.dispatchId");
      const dispatchAttemptId = nullableString(
        command.dispatchAttemptId,
        "command.dispatchAttemptId",
      );
      const probe = kind === "probe_model" || kind === "probe_catalog";
      if (!probe && (dispatchId === null || dispatchAttemptId === null)) {
        throw new LegacyProtocolError(`${kind} command is missing its dispatch ids`);
      }
      return {
        seq: requiredNumber(command.seq, "command.seq"),
        kind,
        dispatchId,
        dispatchAttemptId,
        expiresAt: requiredString(command.expiresAt, "command.expiresAt"),
        payload: requiredRecord(command.payload, "command.payload"),
      };
    });
    this.cursor = parsed.reduce((max, command) => Math.max(max, command.seq), this.cursor);
    return parsed;
  }

  /** Acknowledge the contiguous command cursor, as the Runner's outbox loop does. */
  async ack(upToSeq = this.cursor): Promise<void> {
    await this.request("POST", `/api/runners/${encodeURIComponent(this.runnerId)}/commands/ack`, {
      upToSeq,
    });
  }

  /** Wait for the next dispatch command this Runner is expected to accept. */
  async waitForDispatch(timeoutMs = 20_000): Promise<LegacyDispatchCommand> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const commands = await this.poll();
      const dispatch = commands.find((command) => command.kind === "dispatch");
      if (dispatch !== undefined) {
        if (dispatch.dispatchId === null || dispatch.dispatchAttemptId === null) {
          throw new LegacyProtocolError("dispatch command is missing its dispatch ids");
        }
        return {
          seq: dispatch.seq,
          kind: "dispatch",
          dispatchId: dispatch.dispatchId,
          dispatchAttemptId: dispatch.dispatchAttemptId,
          expiresAt: dispatch.expiresAt,
          payload: dispatch.payload,
        };
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50);
      });
    }
    throw new LegacyProtocolError("no dispatch command arrived before the timeout");
  }

  async accept(dispatchId: string): Promise<LegacyAcceptance> {
    const body = requiredRecord(
      await this.request(
        "POST",
        `/api/runners/${encodeURIComponent(this.runnerId)}/dispatches/${encodeURIComponent(dispatchId)}/accept`,
      ),
      "DispatchAcceptance",
    );
    const dispatch = requiredRecord(body.dispatch, "acceptance.dispatch");
    const session = requiredRecord(body.session, "acceptance.session");
    const run = requiredRecord(body.run, "acceptance.run");
    const acceptance: LegacyAcceptance = {
      dispatchId: requiredString(dispatch.id, "acceptance.dispatch.id"),
      dispatchAttemptId: requiredString(
        dispatch.dispatchAttemptId,
        "acceptance.dispatch.dispatchAttemptId",
      ),
      issueId: requiredString(dispatch.issueId, "acceptance.dispatch.issueId"),
      sessionId: requiredString(session.id, "acceptance.session.id"),
      runId: requiredString(run.id, "acceptance.run.id"),
      token: requiredString(body.dispatchToken, "acceptance.dispatchToken"),
    };
    this.acceptance = acceptance;
    return acceptance;
  }

  /** Renew through the REST lease route with the Dispatch token. */
  async renew(): Promise<Record<string, unknown>> {
    const acceptance = this.requireAcceptance();
    return requiredRecord(
      await this.request(
        "POST",
        `/api/issues/${encodeURIComponent(acceptance.issueId)}/work-sessions/renew`,
        { sessionId: acceptance.sessionId },
        acceptance.token,
      ),
      "renewed session",
    );
  }

  /** Flush one pinned stream batch; returns the acknowledged sequence. */
  async stream(chunks: readonly LegacyStreamChunk[]): Promise<number> {
    const acceptance = this.requireAcceptance();
    const first = chunks[0];
    const last = chunks[chunks.length - 1];
    if (first === undefined || last === undefined) {
      throw new LegacyProtocolError("stream batch is empty");
    }
    if (first.seq !== 1) {
      throw new LegacyProtocolError("the fixture always starts a fresh sequence at 1");
    }
    const body = requiredRecord(
      await this.request(
        "POST",
        `/api/runners/${encodeURIComponent(this.runnerId)}/dispatches/${encodeURIComponent(
          acceptance.dispatchId,
        )}/stream`,
        {
          dispatchAttemptId: acceptance.dispatchAttemptId,
          fromSeq: first.seq,
          toSeq: last.seq,
          chunks,
        },
      ),
      "stream ack",
    );
    return requiredNumber(body.ackedSeq, "ackedSeq");
  }

  async stop(
    outcome: "review" | "completed" | "released" = "review",
  ): Promise<Record<string, unknown>> {
    const acceptance = this.requireAcceptance();
    return requiredRecord(
      await this.request(
        "POST",
        `/api/issues/${encodeURIComponent(acceptance.issueId)}/work-sessions/stop`,
        { sessionId: acceptance.sessionId, outcome },
        acceptance.token,
      ),
      "stopped session",
    );
  }

  private requireAcceptance(): LegacyAcceptance {
    if (this.acceptance === undefined) {
      throw new LegacyProtocolError("the pinned client has not accepted a dispatch");
    }
    return this.acceptance;
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    credential: string = this.credential,
  ): Promise<unknown> {
    return await fetchJson(`${this.baseUrl}${path}`, {
      method,
      ...(body === undefined ? {} : { body }),
      credential,
    });
  }
}

interface FetchJsonOptions {
  method: string;
  body?: unknown;
  cookie?: string;
  credential?: string;
}

async function fetchJson(url: string, options: FetchJsonOptions): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: options.method,
    headers: {
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.cookie === undefined ? {} : { cookie: options.cookie }),
      ...(options.credential === undefined
        ? {}
        : { authorization: `Bearer ${options.credential}` }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new LegacyProtocolError(
      `legacy request ${new URL(url).pathname} returned ${String(response.status)}: ${text.slice(0, 500)}`,
    );
  }
  const body: unknown = text === "" ? {} : JSON.parse(text);
  return requiredRecord(body, "response body");
}
