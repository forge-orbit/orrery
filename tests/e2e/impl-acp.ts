/**
 * Deterministic ACP stdio implementation harness for live browser e2e tests (#439).
 *
 * Speaks newline-delimited JSON-RPC 2.0 over stdio, records the exact start
 * commit, branch, cwd, dispatch metadata, and prompt/feedback text received on
 * each non-probe prompt, supports file- or directive-driven execution holds,
 * and produces a real follow-up Git commit in its isolated worktree.
 *
 * Configured solely through CLI args in `harnesses.json` so it stays isolated
 * per runner and survives restarts without ambient environment variables.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const argv = process.argv.slice(2);
const argValue = (flag: string): string | undefined => {
  const index = argv.indexOf(flag);
  return index < 0 ? undefined : argv[index + 1];
};

const recordFile = argValue("--record-file");
const gateFile = argValue("--gate-file");

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : undefined;

const send = (message: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const reply = (id: unknown, result: unknown): void => {
  send({ jsonrpc: "2.0", id, result });
};

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function record(event: Record<string, unknown>): void {
  if (recordFile === undefined || recordFile === "") return;
  mkdirSync(dirname(recordFile), { recursive: true });
  appendFileSync(recordFile, `${JSON.stringify({ at: Date.now(), ...event })}\n`, "utf8");
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function extractFeedback(promptText: string): string | null {
  const marker = "Additional instructions from the requester:\n";
  const index = promptText.indexOf(marker);
  return index < 0 ? null : promptText.slice(index + marker.length);
}

const MODELS = [
  { modelId: "impl-fast", name: "Impl Fast" },
  { modelId: "impl-deep", name: "Impl Deep" },
];

const EFFORT_OPTIONS = [
  {
    id: "thought_level",
    name: "Thinking level",
    type: "select",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
    currentValue: "medium",
  },
];

let sessionId = "impl-session-1";
let cancelled = false;
let promptActive = false;
const isCancelled = (): boolean => cancelled;

process.on("SIGTERM", () => {
  cancelled = true;
  if (!promptActive) process.exit(0);
});
process.on("SIGINT", () => {
  cancelled = true;
  if (!promptActive) process.exit(0);
});

async function onPrompt(id: unknown, promptText: string): Promise<void> {
  promptActive = true;
  const cwd = process.cwd();
  const startCommit = git(cwd, ["rev-parse", "HEAD"]);
  const startBranch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const issueId = process.env.ORRERY_ISSUE_ID ?? null;
  const runId = process.env.ORRERY_RUN_ID ?? null;
  const workSessionId = process.env.ORRERY_WORK_SESSION_ID ?? null;
  const dispatchAttemptId = process.env.ORRERY_DISPATCH_ATTEMPT_ID ?? null;
  const feedback = extractFeedback(promptText);

  record({
    event: "prompt",
    issueId,
    runId,
    workSessionId,
    dispatchAttemptId,
    cwd,
    startBranch,
    startCommit,
    text: promptText,
    feedback,
  });

  const activeGateFile = gateFile !== undefined && gateFile !== "" ? gateFile : undefined;
  if (activeGateFile !== undefined && existsSync(activeGateFile)) {
    record({
      event: "held",
      issueId,
      dispatchAttemptId,
      startBranch,
      startCommit,
      reason: "gate_file",
    });
    while (!isCancelled() && existsSync(activeGateFile)) {
      await wait(50);
    }
    if (isCancelled()) {
      record({ event: "cancelled", issueId, dispatchAttemptId, startCommit });
      reply(id, { stopReason: "cancelled" });
      await wait(20);
      process.exit(0);
    }
  }

  const slugSource = dispatchAttemptId ?? issueId ?? "run";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 24) || "run";
  const commitFile = `impl-follow-up-${slug}.txt`;
  const body = [
    `issueId: ${issueId ?? ""}`,
    `runId: ${runId ?? ""}`,
    `workSessionId: ${workSessionId ?? ""}`,
    `dispatchAttemptId: ${dispatchAttemptId ?? ""}`,
    `startCommit: ${startCommit}`,
    `startBranch: ${startBranch}`,
    feedback === null ? "feedback: (none)" : `feedback:\n${feedback}`,
  ].join("\n");
  writeFileSync(join(cwd, commitFile), `${body}\n`, "utf8");
  git(cwd, ["add", commitFile]);
  git(cwd, [
    "-c",
    "user.email=impl-e2e@example.com",
    "-c",
    "user.name=Impl E2E",
    "commit",
    "-qm",
    `Follow-up commit for ${issueId ?? "issue"}`,
  ]);
  const commitSha = git(cwd, ["rev-parse", "HEAD"]);
  record({
    event: "committed",
    issueId,
    runId,
    workSessionId,
    dispatchAttemptId,
    cwd,
    startBranch,
    startCommit,
    commitSha,
    file: commitFile,
  });

  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `Committed ${commitSha} (${commitFile}) from ${startCommit}.`,
        },
      },
    },
  });
  reply(id, { stopReason: "end_turn" });
  record({
    event: "end_turn",
    issueId,
    runId,
    workSessionId,
    dispatchAttemptId,
    startCommit,
    commitSha,
    file: commitFile,
  });
  await wait(20);
  process.exit(0);
}

function handle(message: Record<string, unknown>): void {
  const id = message.id;
  const method = typeof message.method === "string" ? message.method : "";
  if (method === "initialize") {
    reply(id, {
      protocolVersion: 1,
      agentInfo: { name: "impl-e2e", version: "1" },
      agentCapabilities: {},
      models: {
        availableModels: MODELS,
        currentModel: "impl-fast",
      },
    });
    return;
  }
  if (method === "session/new") {
    const params = recordOf(message.params);
    if (typeof params?.sessionId === "string") sessionId = params.sessionId;
    reply(id, {
      sessionId,
      models: {
        availableModels: MODELS.map((model) => ({ modelId: model.modelId, name: model.name })),
        currentModelId: "impl-fast",
      },
      configOptions: EFFORT_OPTIONS,
    });
    return;
  }
  if (method === "session/set_model" || method === "session/set_config_option") {
    reply(id, {});
    return;
  }
  if (method === "session/prompt") {
    const items = recordOf(message.params)?.prompt;
    const promptText = Array.isArray(items)
      ? items
          .map((item) => {
            const entry = recordOf(item);
            return typeof entry?.text === "string" ? entry.text : "";
          })
          .join("\n")
      : "";
    void onPrompt(id, promptText).catch((error: unknown) => {
      const errorMessage = error instanceof Error ? error.message : String(error);
      record({
        event: "error",
        issueId: process.env.ORRERY_ISSUE_ID ?? null,
        message: errorMessage,
      });
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: errorMessage } });
      process.exit(1);
    });
    return;
  }
  if (method === "session/cancel") {
    cancelled = true;
    record({ event: "cancel", issueId: process.env.ORRERY_ISSUE_ID ?? null });
    reply(id, {});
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
        if (typeof parsed === "object" && parsed !== null) {
          handle(Object.fromEntries(Object.entries(parsed)));
        }
      } catch {
        // Ignore malformed input; the runner only sends JSON-RPC messages.
      }
    }
    newline = buffer.indexOf("\n");
  }
});
