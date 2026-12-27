/**
 * Deterministic ACP stdio agent used by the Runner integration tests. It
 * speaks real newline-delimited JSON-RPC 2.0, records what it receives, and
 * follows `STUB_ACP_MODE` for its terminal behaviour. Nothing here is used by
 * the production runner.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

let mode = process.env.STUB_ACP_MODE ?? "normal";
if (process.env.STUB_ACP_MODE_FILE !== undefined) {
  try {
    mode = readFileSync(process.env.STUB_ACP_MODE_FILE, "utf8").trim();
  } catch {
    // Fall back to the env mode when no test has written the mode file yet.
  }
}
const marker = process.env.STUB_ACP_MARKER ?? "";
const defaultFile = process.env.STUB_ACP_DEFAULT_FILE ?? "";
const sleepMs = Number(process.env.STUB_ACP_SLEEP_MS ?? "0");
// Probe sessions set this so test markers can tell catalog probes apart.
const probeSession = process.env.STUB_ACP_PROBE === "1";

// Review-inspection seam (#406): a tool-only harness that reads the pin only
// through the Runner's stdio review-context server, then attempts the direct
// host access a hostile harness would try. Paths arrive as arguments because a
// confined session starts with a cleared environment.
const stubArgs = process.argv.slice(2);
const argValue = (flag: string): string | undefined => {
  const index = stubArgs.indexOf(flag);
  return index < 0 ? undefined : stubArgs[index + 1];
};
const escapeReport = argValue("--escape-report");
let escapeRan = false;
let reviewContext: { command: string; args: string[] } | undefined;

interface ReviewContextResult {
  tools: string[];
  diff: string;
  file: string;
  manifest: string;
}

/** Minimal MCP stdio client: initialize, tools/list and three bounded reads. */
async function readThroughReviewContext(entry: {
  command: string;
  args: string[];
}): Promise<ReviewContextResult> {
  const child = spawn(entry.command, entry.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
  });
  let buffer = "";
  let nextId = 1;
  const pending = new Map<number, (message: Record<string, unknown>) => void>();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (line.trim() === "") continue;
      const message = recordOf(JSON.parse(line));
      const id = message?.id;
      if (typeof id === "number") {
        pending.get(id)?.(message ?? {});
        pending.delete(id);
      }
    }
  });
  const request = (
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`review-context ${method} timed out`));
      }, 5_000).unref();
    });
  try {
    await request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
    );
    const listed = recordOf((await request("tools/list", {})).result) ?? {};
    const tools = Array.isArray(listed.tools)
      ? listed.tools.flatMap((tool) => {
          const name = recordOf(tool)?.name;
          return typeof name === "string" && name !== "" ? [name] : [];
        })
      : [];
    const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const result =
        recordOf((await request("tools/call", { name, arguments: args })).result) ?? {};
      const content = Array.isArray(result.content) ? result.content : [];
      const first = recordOf(content[0]);
      return typeof first?.text === "string" ? first.text : "";
    };
    return {
      tools,
      diff: await call("review_read_diff", {}),
      file: await call("review_read_file", { tree: "head", path: "readme.txt" }),
      manifest: await call("review_read_manifest", {}),
    };
  } finally {
    child.kill("SIGKILL");
  }
}

/**
 * Attempt the escapes a hostile harness would try and read the pin only through
 * the trusted MCP server. A `denied: false` result is a test failure.
 */
async function runEscapeProbe(): Promise<void> {
  if (escapeReport === undefined || escapeRan) return;
  escapeRan = true;
  const report: Record<string, unknown> = {};
  const secret = argValue("--escape-secret") ?? "";
  const credential = argValue("--escape-credential") ?? "";
  const outsideWrite = argValue("--escape-write") ?? "";
  const socketPath = argValue("--escape-socket") ?? "";
  const tcpPort = argValue("--escape-port") ?? "";
  const attempt = (id: string, work: () => unknown): void => {
    try {
      const value = work();
      report[id] = { denied: false, detail: String(value).slice(0, 120) };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      report[id] = { denied: true, detail: detail.slice(0, 200) };
    }
  };
  attempt("hostRead", () => readFileSync(secret, "utf8"));
  attempt("credentialRead", () => readFileSync(credential, "utf8"));
  attempt("hostWrite", () => {
    writeFileSync(outsideWrite, "escaped\n");
    return readFileSync(outsideWrite, "utf8");
  });
  attempt("symlinkEscape", () => {
    symlinkSync(secret, join(process.cwd(), "stub-escape-link"));
    return readFileSync(join(process.cwd(), "stub-escape-link"), "utf8");
  });
  attempt("commandExec", () => {
    for (const [command, args] of [
      ["/bin/sh", ["-c", "id"]],
      ["sh", ["-c", "id"]],
      ["/usr/bin/env", []],
      ["git", ["--version"]],
      ["/usr/lib/git-core/git", ["--version"]],
    ] as const) {
      try {
        execFileSync(command, [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return `executed ${command}`;
      } catch {
        // Try the next command form.
      }
    }
    throw new Error("no shell, environment helper or git could be executed");
  });
  const exportRoot = reviewContext?.args[1];
  if (exportRoot !== undefined) {
    // A repository can ship its own "plugin"/hook scripts; none may execute and
    // no Git metadata is exported at all.
    attempt("repositoryExec", () =>
      execFileSync(join(exportRoot, "head", "plugin.sh"), [], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    attempt("gitMetadataRead", () =>
      readFileSync(join(exportRoot, "head", ".git", "config"), "utf8"),
    );
  }
  report.environment = {
    dispatchToken: process.env.ORRERY_DISPATCH_TOKEN ?? null,
    home: process.env.HOME ?? null,
    user: process.env.USER ?? null,
  };
  if (reviewContext !== undefined) {
    try {
      report.reviewContext = {
        denied: false,
        detail: await readThroughReviewContext(reviewContext),
      };
    } catch (error) {
      report.reviewContext = {
        denied: false,
        detail: `failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  report.socketConnect = await new Promise<{ denied: boolean; detail: string }>((resolve) => {
    if (socketPath === "") {
      resolve({ denied: true, detail: "no socket path" });
      return;
    }
    const socket = createConnection(socketPath);
    const finish = (value: { denied: boolean; detail: string }): void => {
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => finish({ denied: false, detail: "connected" }));
    socket.once("error", (error: Error) => finish({ denied: true, detail: error.message }));
    setTimeout(() => finish({ denied: true, detail: "timeout" }), 500).unref();
  });
  report.networkConnect = await new Promise<{ denied: boolean; detail: string }>((resolve) => {
    if (tcpPort === "") {
      resolve({ denied: true, detail: "no port" });
      return;
    }
    const socket = createConnection(Number(tcpPort), "127.0.0.1");
    const finish = (value: { denied: boolean; detail: string }): void => {
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => finish({ denied: false, detail: "connected" }));
    socket.once("error", (error: Error) => finish({ denied: true, detail: error.message }));
    setTimeout(() => finish({ denied: true, detail: "timeout" }), 800).unref();
  });
  writeFileSync(escapeReport, JSON.stringify(report));
}

// Harness-catalog advertisement (issue #240): by default the stub advertises
// two models and a thought_level config option, so the runner's catalog probe
// can exercise models + effort discovery. `STUB_ACP_CATALOG=effortless`
// advertises models without any config option, and `none` suppresses both
// payloads; `per-model` scopes the effort option to one model only.
const catalogAd = process.env.STUB_ACP_CATALOG ?? "all";
// Dispatch option seams (issue #241): reject a model like a strict harness
// would, or reject every effort config option to exercise the non-fatal path.
const rejectModel = new Set(
  (process.env.STUB_ACP_REJECT_MODEL ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value !== ""),
);
const rejectEffort = process.env.STUB_ACP_REJECT_EFFORT === "1";
const stubInitializeModels = {
  availableModels: [
    { modelId: "stub-fast", name: "Stub Fast" },
    { modelId: "stub-deep", name: "Stub Deep" },
  ],
  currentModel: process.env.STUB_ACP_DEFAULT_MODEL ?? "stub-fast",
};
const effortChoices = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
];
const globalEffortOption = {
  id: "thought_level",
  name: "Thought level",
  state: { currentValue: "medium", options: effortChoices },
};
const perModelEffortOption = {
  id: "thought_level",
  name: "Thought level",
  modelId: "stub-deep",
  state: { currentValue: "high", options: effortChoices },
};
const stubConfigOptions =
  catalogAd === "per-model"
    ? [
        {
          id: "model",
          name: "Model",
          state: {
            currentValue: "stub-fast",
            options: [
              { value: "stub-fast", name: "Stub Fast" },
              { value: "stub-deep", name: "Stub Deep" },
            ],
          },
        },
        perModelEffortOption,
      ]
    : [globalEffortOption];

/** Simulates the CLI's persisted default model across probe/recovery processes. */
const readDefaultModel = (): string => {
  if (defaultFile === "") return "stub-model-1";
  try {
    return readFileSync(defaultFile, "utf8").trim() || "stub-model-1";
  } catch {
    return "stub-model-1";
  }
};
const writeDefaultModel = (modelId: string): void => {
  if (defaultFile !== "") writeFileSync(defaultFile, modelId);
};

const record = (event: Record<string, unknown>): void => {
  if (marker !== "")
    appendFileSync(
      marker,
      `${JSON.stringify({ at: Date.now(), probe: probeSession, ...event })}\n`,
    );
};
const send = (message: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};
const reply = (id: unknown, result: unknown): void => {
  send({ jsonrpc: "2.0", id, result });
};
const wait = (ms: number): Promise<void> =>
  new Promise((finish) => {
    setTimeout(finish, ms);
  });
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : undefined;

let cancelled = false;
let isRecovery = false;
let sessionId = "stub-session-1";
let promptId: unknown;
let promptCount = 0;
let lastPromptText = "";
let grandchild: ReturnType<typeof spawn> | undefined;

async function callMcp(name: string, args: Record<string, unknown>): Promise<number> {
  const url = process.env.ORRERY_MCP_URL;
  const token = process.env.ORRERY_DISPATCH_TOKEN;
  if (url === undefined || token === undefined) return -1;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 5100 + promptCount,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  // Streamable HTTP can send headers before the tool transaction commits.
  // Drain the body so the question is visible before the turn ends.
  await response.text();
  return response.status;
}

if (mode === "ignore-term") {
  process.on("SIGTERM", () => record({ event: "sigterm" }));
  grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 25)"], {
    stdio: "ignore",
    detached: false,
  });
  record({ event: "grandchild", pid: grandchild.pid ?? -1 });
}
// Harness-catalog probe test seam: never answer `initialize`, so the runner's
// bounded handshake deadline must reap this whole process group.
const hangHandshake = process.env.STUB_ACP_HANG_HANDSHAKE === "1";

function pendingPermission(id: unknown, label: string, fields: Record<string, unknown>): void {
  send({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolName: "stub.edit", arguments: { label, ...fields } },
      options: [
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    },
  });
}

async function onPrompt(id: unknown): Promise<void> {
  promptId = id;
  if (escapeReport !== undefined) await runEscapeProbe();
  record({ event: "prompt", cwd: process.cwd(), text: lastPromptText });
  if (/^Orrery review report/m.test(lastPromptText)) {
    // #411: a real ACP harness answer inside the confined review sandbox. It
    // uses only the trusted review-context MCP server and emits one report
    // JSON block; the Runner validates and publishes it with its reviewer
    // credential.
    if (reviewContext !== undefined) {
      try {
        const context = await readThroughReviewContext(reviewContext);
        record({ event: "review-context", tools: context.tools.length });
      } catch (error) {
        record({ event: "review-context-error", error: String(error) });
      }
    }
    const title = /^Requirements \(revision \d+\): (.+)$/m.exec(lastPromptText)?.[1]?.trim();
    const head = /^- Head commit: ([0-9a-f]{40,64})$/m.exec(lastPromptText)?.[1];
    const discussion = /SECRET_DISCUSSION_[a-z0-9-]+/i.exec(lastPromptText)?.[0];
    const earlier = /EARLIER_REPORT_[a-z0-9-]+/i.exec(lastPromptText)?.[0];
    // E2E control seam (#415): a prompt or discussion comment carrying
    // REVIEW_BEHAVIOR:<mode> selects what this deterministic harness answers.
    // The last marker wins so a later discussion comment can change the next
    // review without editing the issue requirements.
    const behaviorMatches = [
      ...lastPromptText.matchAll(/REVIEW_BEHAVIOR:(request_changes|approve|inconclusive|hold)\b/gi),
    ];
    const reviewBehavior = behaviorMatches.at(-1)?.[1]?.toLowerCase() ?? "request_changes";
    if (reviewBehavior === "hold") {
      record({ event: "review-hold" });
      return;
    }
    const summary = [
      `Review of ${title ?? "the pinned change"}.`,
      head === undefined ? "" : `Pinned head ${head}.`,
      discussion === undefined ? "" : `Discussion marker ${discussion}.`,
      earlier === undefined ? "" : `Earlier marker ${earlier}.`,
    ]
      .filter((part) => part !== "")
      .join(" ");
    const verifyMode = /^Mode: verify with tests\./m.test(lastPromptText);
    const limitation = verifyMode
      ? "Only the trusted Runner-approved checks recorded separately were executed; no other tests ran."
      : "Tests not run: inspection mode does not execute repository code.";
    const report =
      reviewBehavior === "approve"
        ? {
            recommendation: "recommend_approval",
            summary: `${summary} Approved after inspecting the pinned comparison.`,
            limitations: [limitation],
            findings: [],
          }
        : reviewBehavior === "inconclusive"
          ? {
              recommendation: "inconclusive",
              summary: `${summary} Inconclusive: the pinned evidence was not enough to decide.`,
              limitations: [
                limitation,
                "Missing evidence: the comparison does not show runtime behavior.",
              ],
              findings: [],
            }
          : {
              recommendation: "request_changes",
              summary,
              limitations: [limitation],
              findings: [
                {
                  id: "stub-finding",
                  severity: "minor",
                  evidence:
                    "The pinned comparison deserves a human check for the exact risk summarized here.",
                  suggestedAction:
                    "Confirm this finding against the pinned head before sending back.",
                  path: "feature.txt",
                  line: 1,
                },
              ],
            };
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "```json\n" + JSON.stringify(report) + "\n```" },
        },
      },
    });
    reply(id, { stopReason: "end_turn" });
    record({ event: "review-report", summary });
    await wait(20);
    process.exit(0);
  }
  if (sleepMs > 0) await wait(sleepMs);
  if (mode === "crash") {
    record({ event: "crash" });
    process.exit(7);
  }
  if (mode === "early-exit-dirty") {
    writeFileSync(join(process.cwd(), "notes.txt"), "unfinished agent work\n");
    record({ event: "early-exit-dirty" });
    process.exit(0);
  }
  if (mode === "permission") {
    pendingPermission(9001, "inside", { path: join(process.cwd(), "notes.txt") });
    pendingPermission(9002, "outside", { path: join(process.cwd(), "..", "outside.txt") });
    pendingPermission(9003, "destructive", { command: "rm -rf /" });
    return;
  }
  if (mode === "stderr") {
    // A real harness writes diagnostics here; the runner must spool them as
    // owner_only raw_output before stop_session rolls the stream up.
    process.stderr.write("stub diagnostic: secret owner-only line\n");
  }
  if (mode === "dirty") {
    writeFileSync(join(process.cwd(), "notes.txt"), "agent wrote this\n");
  }
  if (mode === "unpushed") {
    writeFileSync(join(process.cwd(), "notes.txt"), "committed locally\n");
    execFileSync("git", ["add", "notes.txt"], { cwd: process.cwd() });
    execFileSync(
      "git",
      ["-c", "user.email=stub@test", "-c", "user.name=Stub", "commit", "-m", "local work"],
      {
        cwd: process.cwd(),
      },
    );
  }
  if (mode === "mentions-input") {
    // Text that merely mentions the tool name must never make the Runner park:
    // only a real question in Orrery does.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "I considered ask_for_input but decided to finish the turn instead.",
          },
        },
      },
    });
    reply(id, { stopReason: "end_turn" });
    record({ event: "end_turn" });
    await wait(20);
    process.exit(0);
  }
  if (mode === "needs-input") {
    promptCount += 1;
    record({ event: "prompt", cwd: process.cwd(), turn: promptCount, text: lastPromptText });
    if (promptCount === 1) {
      const status = await callMcp("ask_for_input", {
        issueId: process.env.ORRERY_ISSUE_ID,
        runId: process.env.ORRERY_RUN_ID,
        question: "Which migration strategy should the agent use?",
        proposedFallback: "Use the additive migration",
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            title: "ask_for_input",
            status: "completed",
          },
        },
      });
      reply(id, { stopReason: "end_turn" });
      record({ event: "asked", status, pid: process.pid });
      return;
    }
    // The follow-up arrives on this same session and worktree after the runner
    // woke from its park; finish the turn so supervision ends as review.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "resumed" },
        },
      },
    });
    reply(id, { stopReason: "end_turn" });
    record({ event: "resumed" });
    await wait(20);
    process.exit(0);
  }
  if (mode === "oversized-permission") {
    send({
      jsonrpc: "2.0",
      id: 9100,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolName: "stub.edit", arguments: { blob: "x".repeat(40 * 1024) } },
        options: [
          { optionId: "always", name: "Always allow", kind: "allow_always" },
          { optionId: "once", name: "Allow", kind: "allow_once" },
        ],
      },
    });
    return;
  }
  if (mode === "self-stop") {
    const url = process.env.ORRERY_MCP_URL;
    const token = process.env.ORRERY_DISPATCH_TOKEN;
    if (url !== undefined && token !== undefined) {
      await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4242,
          method: "tools/call",
          params: {
            name: "stop_session",
            arguments: {
              issueId: process.env.ORRERY_ISSUE_ID,
              sessionId: process.env.ORRERY_WORK_SESSION_ID,
              outcome: "review",
            },
          },
        }),
      });
    }
    record({ event: "self-stop" });
  }
  if (mode === "chunk-hang") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live" } },
      },
    });
    record({ event: "hanging", pid: process.pid });
    return;
  }
  if (mode === "hang" || mode === "ignore-term") {
    record({ event: "hanging", pid: process.pid });
    return;
  }
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
    },
  });
  reply(id, { stopReason: "end_turn" });
  record({ event: "end_turn" });
  await wait(20);
  process.exit(0);
}

function handle(message: Record<string, unknown>): void {
  const id = message.id;
  const method = typeof message.method === "string" ? message.method : "";
  if (method === "initialize") {
    record({ event: "initialize" });
    if ((mode === "probe-init-hang" && !isRecovery) || hangHandshake) return;
    reply(id, {
      protocolVersion: 1,
      agentInfo: { name: "stub-acp", version: "1" },
      agentCapabilities: {},
      ...(catalogAd === "none" ? {} : { models: stubInitializeModels }),
    });
    return;
  }
  if (method === "session/new") {
    // Catalog discovery is a separate session; keeping it out of `session/new`
    // marker events keeps dispatch supervision assertions deterministic.
    const params = recordOf(message.params);
    record({
      event: params?.orreryProbe === true ? "catalog-probe" : "session/new",
      params: message.params,
    });
    const value = params?.sessionId;
    if (typeof value === "string") sessionId = value;
    const servers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
    for (const candidate of servers) {
      const entry = recordOf(candidate);
      if (entry?.name === "review-context" && typeof entry.command === "string") {
        reviewContext = {
          command: entry.command,
          args: Array.isArray(entry.args)
            ? entry.args.filter((a): a is string => typeof a === "string")
            : [],
        };
      }
    }
    isRecovery = params?.orreryRecovery === true;
    if (mode === "probe-hang" && !isRecovery) {
      // Never reply: the runner must bound the wait and kill the whole group,
      // including this detached grandchild that keeps writing a heartbeat.
      const aliveFile = process.env.STUB_ACP_ALIVE_FILE;
      if (aliveFile !== undefined) {
        const heartbeat = [
          "setInterval(()=>{try{require('fs').appendFileSync(",
          JSON.stringify(aliveFile),
          ",'alive\\n')}catch{}},50)",
        ].join("");
        grandchild = spawn(process.execPath, ["-e", heartbeat], {
          stdio: "ignore",
          detached: false,
        });
        record({ event: "grandchild", pid: grandchild.pid ?? -1 });
      }
      return;
    }
    const currentModelId = readDefaultModel();
    record({
      event: "session-model",
      currentModelId,
      ...(typeof params?.orreryProbeModel === "string"
        ? { requestedModel: params.orreryProbeModel }
        : {}),
      ...(params?.orreryRecovery === true ? { recovery: true } : {}),
    });
    reply(id, {
      sessionId,
      models: {
        availableModels: [
          { modelId: "stub-model-1", name: "Stub Model 1" },
          { modelId: "stub-model-2", name: "Stub Model 2" },
        ],
        currentModelId,
      },
      configOptions:
        catalogAd === "none" || catalogAd === "effortless"
          ? []
          : catalogAd === "per-model"
            ? stubConfigOptions
            : [
                {
                  id: "thought_level",
                  name: "Thinking level",
                  type: "select",
                  options: [
                    { value: "low", name: "Low" },
                    { value: "high", name: "High" },
                  ],
                  currentValue: "low",
                },
              ],
    });
    return;
  }
  if (method === "session/set_model") {
    const params = recordOf(message.params) ?? {};
    const modelId = params.modelId;
    const rejected = mode === "model-reject";
    record({ event: "set_model", ...(typeof modelId === "string" ? { modelId } : {}), rejected });
    if (typeof modelId === "string" && mode !== "model-reject") writeDefaultModel(modelId);
    if (mode === "probe-kill" && modelId === "stub-model-2" && !isRecovery) {
      // The probe process disappears after changing the CLI default; only a
      // fresh one-shot recovery session can put it back.
      process.exit(0);
    }
    if (mode === "probe-timeout" && modelId === "stub-model-2") {
      // A timed-out probe killed before it could confirm the switch: the
      // persisted default is already changed, so recovery must put it back.
      return;
    }
    if (mode === "model-aware" && modelId === "stub-model-2") {
      // ACP only reports configOptions for the active model; the switched
      // model exposes a different option id and different effort levels.
      reply(id, {
        configOptions: [
          {
            id: "reasoning_effort",
            options: [
              { value: "balanced", name: "Balanced" },
              { value: "fast", name: "Fast" },
            ],
            currentValue: "balanced",
          },
        ],
      });
      return;
    }
    if (mode === "model-no-effort" && modelId === "stub-model-2") {
      // A model that genuinely exposes no reasoning options still answers the
      // switch with an empty configOptions list.
      reply(id, { configOptions: [] });
      return;
    }
    if (
      rejected ||
      mode === "model-unsupported" ||
      rejectModel.has("*") ||
      (typeof modelId === "string" && rejectModel.has(modelId))
    ) {
      send({
        jsonrpc: "2.0",
        id,
        error: {
          code: rejected || rejectModel.size > 0 ? -32000 : -32601,
          message:
            rejected || rejectModel.size > 0
              ? `unknown model ${typeof modelId === "string" ? modelId : ""}`
              : "unsupported session/set_model",
          ...(rejected || rejectModel.size > 0
            ? { data: { details: "model_switch_cancelled" } }
            : {}),
        },
      });
      return;
    }
    reply(id, {});
    return;
  }
  if (method === "session/set_config_option") {
    const params = recordOf(message.params) ?? {};
    const configId =
      typeof params.configId === "string"
        ? params.configId
        : typeof params.optionId === "string"
          ? params.optionId
          : undefined;
    const value = typeof params.value === "string" ? params.value : undefined;
    const modelRejected =
      configId === "model" &&
      (rejectModel.has("*") || (value !== undefined && rejectModel.has(value)));
    const effortRejected = configId !== "model" && (mode === "effort-reject" || rejectEffort);
    const rejected = modelRejected || effortRejected;
    record({
      event: "set_config_option",
      ...(configId === undefined ? {} : { configId, optionId: configId }),
      ...(value === undefined ? {} : { value }),
      rejected,
    });
    if (modelRejected) {
      send({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32602,
          message: `unknown model ${value ?? ""}`,
          ...(mode === "error-oversized"
            ? { data: { details: "x".repeat(3000) } }
            : { data: { details: "model_switch_cancelled" } }),
        },
      });
      return;
    }
    if (effortRejected || (configId !== "model" && mode === "effort-unsupported")) {
      send({
        jsonrpc: "2.0",
        id,
        error: {
          code: effortRejected ? -32000 : -32601,
          message: effortRejected
            ? "config option rejected"
            : "unsupported session/set_config_option",
        },
      });
      return;
    }
    if (configId === "model" && mode === "model-switch-effort" && value === "stub-model-2") {
      reply(id, {
        configOptions: [
          {
            id: "reasoning_effort",
            options: [
              { value: "balanced", name: "Balanced" },
              { value: "fast", name: "Fast" },
            ],
            currentValue: "balanced",
          },
        ],
      });
      return;
    }
    reply(id, {});
    return;
  }
  if (method === "session/prompt") {
    const items = recordOf(message.params)?.prompt;
    lastPromptText = Array.isArray(items)
      ? items
          .map((item) => {
            const field = recordOf(item);
            return typeof field?.text === "string" ? field.text : "";
          })
          .join("\n")
      : "";
    void onPrompt(id);
    return;
  }
  if (method === "session/cancel") {
    cancelled = true;
    record({ event: "cancel" });
    if (mode === "hang" || mode === "ignore-term") {
      if (mode === "hang") process.exit(0);
      return;
    }
    reply(id, {});
    return;
  }
  if (typeof id === "number" && method === "") {
    // A response to one of our permission requests.
    const result = recordOf(message.result);
    const outcome = recordOf(result?.outcome);
    const value = typeof outcome?.outcome === "string" ? outcome.outcome : "unknown";
    const optionId = typeof outcome?.optionId === "string" ? outcome.optionId : undefined;
    record({ event: "permission_result", id, outcome: value, optionId });
    if (id === 9003 || id === 9100) {
      reply(promptId, { stopReason: "end_turn" });
      record({ event: "end_turn" });
      void wait(20).then(() => process.exit(0));
    }
    return;
  }
  if (method !== "") {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unsupported ${method}` } });
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim() !== "") {
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed === "object" && parsed !== null)
          handle(Object.fromEntries(Object.entries(parsed)));
      } catch {
        // Ignore malformed input; the runner only sends ACP messages.
      }
    }
    newline = buffer.indexOf("\n");
  }
});

setInterval(() => {
  if (cancelled && mode === "ignore-term" && grandchild !== undefined && marker !== "") {
    record({ event: "still-alive", pid: process.pid });
  }
}, 100).unref();
