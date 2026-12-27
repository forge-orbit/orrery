import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, it } from "node:test";
import { REVIEW_RELEASE_PROTOCOL_VERSION as CONTRACT_PROTOCOL } from "../packages/contract/src/health.ts";
import { checkReviewRelease, REVIEW_RELEASE_PROTOCOL_VERSION } from "./check-review-release.mjs";

const execFileAsync = promisify(execFile);
const script = fileURLToPath(new URL("./check-review-release.mjs", import.meta.url));
const servers = [];

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [script, ...args], {
      encoding: "utf8",
    });
    return { status: 0, stdout, stderr };
  } catch (error) {
    return {
      status: typeof error.code === "number" ? error.code : 1,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
    };
  }
}

async function serveHealth(health, status = 200) {
  const server = createServer((request, response) => {
    if (request.url !== "/healthz" && request.url !== "/readyz") {
      response.writeHead(404).end();
      return;
    }
    const body = typeof health === "function" ? health() : health;
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function enabled() {
  return {
    status: "ok",
    version: "test",
    reviewRelease: { protocolVersion: 1, inspectionEnabled: true },
  };
}

function disabled() {
  return {
    status: "ok",
    version: "test",
    reviewRelease: { protocolVersion: 1, inspectionEnabled: false },
  };
}

function verificationEnabled() {
  return {
    status: "ok",
    version: "test",
    reviewRelease: {
      protocolVersion: 1,
      inspectionEnabled: true,
      verificationEnabled: true,
    },
  };
}

function legacy() {
  return { status: "ok", version: "old" };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        }),
    ),
  );
});

describe("check-review-release", () => {
  it("keeps its protocol version in step with the shared contract", () => {
    assert.equal(REVIEW_RELEASE_PROTOCOL_VERSION, CONTRACT_PROTOCOL);
  });

  it("passes only when every serving instance reports protocol 1 with the gate enabled", async () => {
    const first = await serveHealth(enabled());
    const second = await serveHealth(enabled());
    const result = await checkReviewRelease({ instances: [first, second] });
    assert.equal(result.ok, true);
    assert.deepEqual(result.problems, []);
    assert.equal(result.results.length, 2);
    assert.equal(result.results[0].protocolVersion, 1);
    assert.equal(result.results[0].inspectionEnabled, true);
  });

  it("refuses a mixed-version fleet even when the newer instance is enabled", async () => {
    const current = await serveHealth(enabled());
    const old = await serveHealth(legacy());
    const result = await checkReviewRelease({ instances: [current, old] });
    assert.equal(result.ok, false);
    assert.match(result.problems.join("\n"), /mixed-version refusal/);
    assert.match(result.problems.join("\n"), new RegExp(old.replaceAll(".", "\\.")));
  });

  it("refuses a future or unknown protocol version", async () => {
    const url = await serveHealth({
      status: "ok",
      version: "future",
      reviewRelease: { protocolVersion: 2, inspectionEnabled: true },
    });
    const result = await checkReviewRelease({ instances: [url] });
    assert.equal(result.ok, false);
    assert.match(result.problems.join("\n"), /review release protocol 2, expected 1/);
  });

  it("refuses any instance whose inspection gate is still off", async () => {
    const open = await serveHealth(enabled());
    const closed = await serveHealth(disabled());
    const result = await checkReviewRelease({ instances: [open, closed] });
    assert.equal(result.ok, false);
    assert.match(result.problems.join("\n"), /all-instance gate/);
    assert.match(result.problems.join("\n"), new RegExp(closed.replaceAll(".", "\\.")));
  });

  it("requires the separate verification gate only when asked for it", async () => {
    const open = await serveHealth(enabled());
    const verification = await checkReviewRelease({ instances: [open], verification: true });
    assert.equal(verification.ok, false);
    assert.match(verification.problems.join("\n"), /review verification is disabled/);

    const enabledVerification = await serveHealth(verificationEnabled());
    const passed = await runCli(["--verification", "--instance", enabledVerification]);
    assert.equal(passed.status, 0, passed.stderr);
    assert.match(passed.stdout, /verificationEnabled=true/);
    assert.match(passed.stdout, /including verification gate/);
  });

  it("checks protocol version across the fleet without requiring the gate yet", async () => {
    const first = await serveHealth(disabled());
    const second = await serveHealth(disabled());
    const allowed = await checkReviewRelease({
      instances: [first, second],
      protocolOnly: true,
    });
    assert.equal(allowed.ok, true);

    const legacyUrl = await serveHealth(legacy());
    const refused = await checkReviewRelease({
      instances: [first, legacyUrl],
      protocolOnly: true,
    });
    assert.equal(refused.ok, false);
    assert.match(refused.problems.join("\n"), /mixed-version refusal/);
  });

  it("refuses an unreachable or non-200 instance and requires at least one instance", async () => {
    const unreachable = await checkReviewRelease({
      instances: ["http://127.0.0.1:1"],
      timeoutMs: 500,
    });
    assert.equal(unreachable.ok, false);
    assert.match(unreachable.problems.join("\n"), /unreachable/);

    const empty = await checkReviewRelease({ instances: [] });
    assert.equal(empty.ok, false);
    assert.match(empty.problems.join("\n"), /at least one --instance/);

    const unavailable = await serveHealth({ status: "ok" }, 503);
    const nonOk = await checkReviewRelease({ instances: [unavailable] });
    assert.equal(nonOk.ok, false);
    assert.match(nonOk.problems.join("\n"), /healthz answered HTTP 503/);

    const degraded = await serveHealth({ status: "degraded" });
    const unhealthy = await checkReviewRelease({ instances: [degraded] });
    assert.equal(unhealthy.ok, false);
    assert.match(unhealthy.problems.join("\n"), /health status is "degraded"/);
  });

  it("exits zero from the CLI for an enabled fleet and non-zero for a disabled one", async () => {
    const open = await serveHealth(enabled());
    const passed = await runCli(["--instance", open]);
    assert.equal(passed.status, 0, passed.stderr);
    assert.match(passed.stdout, /passed for 1 serving instance/);

    const closed = await serveHealth(disabled());
    const failed = await runCli(["--instance", closed]);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /all-instance gate/);
  });

  it("rejects malformed CLI usage", async () => {
    const missing = await runCli([]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /--instance/);
    const unknown = await runCli(["--nope"]);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown argument/);
  });
});
