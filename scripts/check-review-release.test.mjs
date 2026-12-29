import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, it } from "node:test";
import {
  REVIEW_RELEASE_PROTOCOL_VERSION as CONTRACT_PROTOCOL,
  SEND_BACK_REDISPATCH_RELEASE_PROTOCOL_VERSION as CONTRACT_REDISPATCH_PROTOCOL,
} from "../packages/contract/src/health.ts";
import {
  checkReviewRelease,
  REVIEW_RELEASE_PROTOCOL_VERSION,
  SEND_BACK_REDISPATCH_RELEASE_PROTOCOL_VERSION,
} from "./check-review-release.mjs";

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

function preRedispatch() {
  return {
    status: "ok",
    version: "pre-442",
    reviewRelease: {
      protocolVersion: 1,
      inspectionEnabled: true,
      verificationEnabled: true,
    },
  };
}

function redispatchDisabled({ inspection = false, verification = false } = {}) {
  return {
    status: "ok",
    version: "test",
    reviewRelease: {
      protocolVersion: 1,
      inspectionEnabled: inspection,
      verificationEnabled: verification,
      sendBackRedispatch: { protocolVersion: 1, enabled: false },
    },
  };
}

function redispatchReady({ inspection = false, verification = false } = {}) {
  return {
    status: "ok",
    version: "test",
    reviewRelease: {
      protocolVersion: 1,
      inspectionEnabled: inspection,
      verificationEnabled: verification,
      sendBackRedispatch: { protocolVersion: 1, enabled: true },
    },
  };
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

  it("keeps its send-back & re-dispatch protocol version in step with the shared contract", () => {
    assert.equal(SEND_BACK_REDISPATCH_RELEASE_PROTOCOL_VERSION, CONTRACT_REDISPATCH_PROTOCOL);
  });

  it("distinguishes incompatible, disabled, ready, and unavailable instances for send-back & re-dispatch", async () => {
    const oldPreReview = await serveHealth(legacy());
    const oldPreRedispatch = await serveHealth(preRedispatch());
    const futureRedispatch = await serveHealth({
      status: "ok",
      version: "future",
      reviewRelease: {
        protocolVersion: 1,
        inspectionEnabled: false,
        verificationEnabled: false,
        sendBackRedispatch: { protocolVersion: 2, enabled: true },
      },
    });
    const malformedEnabled = await serveHealth({
      status: "ok",
      version: "malformed",
      reviewRelease: {
        protocolVersion: 1,
        inspectionEnabled: false,
        verificationEnabled: false,
        sendBackRedispatch: { protocolVersion: 1 },
      },
    });
    const disabledUrl = await serveHealth(redispatchDisabled());
    const readyUrl = await serveHealth(redispatchReady());
    const degradedUrl = await serveHealth(redispatchReady(), 503);

    const protocolCheck = await checkReviewRelease({
      instances: [
        oldPreReview,
        oldPreRedispatch,
        futureRedispatch,
        malformedEnabled,
        disabledUrl,
        readyUrl,
        degradedUrl,
      ],
      sendBackRedispatch: true,
      protocolOnly: true,
    });
    assert.equal(protocolCheck.ok, false);
    const byUrl = new Map(protocolCheck.results.map((entry) => [entry.instance, entry]));
    assert.equal(byUrl.get(oldPreReview)?.sendBackRedispatchState, "incompatible");
    assert.equal(byUrl.get(oldPreRedispatch)?.sendBackRedispatchState, "incompatible");
    assert.equal(byUrl.get(futureRedispatch)?.sendBackRedispatchState, "incompatible");
    assert.equal(byUrl.get(malformedEnabled)?.sendBackRedispatchState, "incompatible");
    assert.equal(byUrl.get(disabledUrl)?.sendBackRedispatchState, "disabled");
    assert.equal(byUrl.get(readyUrl)?.sendBackRedispatchState, "ready");
    assert.equal(byUrl.get(degradedUrl)?.sendBackRedispatchState, "unavailable");

    const problems = protocolCheck.problems.join("\n");
    assert.match(problems, /mixed-version refusal/);
    assert.match(problems, /protocol 2, expected 1/);
    assert.match(problems, /enabled flag is missing or not a boolean/);
    assert.match(problems, /readyz answered HTTP 503/);
  });

  it("fails send-back & re-dispatch when /readyz is degraded even if /healthz is ok", async () => {
    const server = createServer((request, response) => {
      if (request.url === "/healthz") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(redispatchReady({ inspection: true })));
        return;
      }
      if (request.url === "/readyz") {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            ...redispatchReady({ inspection: true }),
            status: "degraded",
          }),
        );
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const url = `http://127.0.0.1:${server.address().port}`;

    // Existing inspection check still probes /healthz.
    const inspection = await checkReviewRelease({ instances: [url] });
    assert.equal(inspection.ok, true);

    // Send-back & re-dispatch probes /readyz and fails closed on degraded storage/DB.
    const redispatch = await checkReviewRelease({ instances: [url], sendBackRedispatch: true });
    assert.equal(redispatch.ok, false);
    assert.equal(redispatch.results[0]?.sendBackRedispatchState, "unavailable");
    assert.match(redispatch.problems.join("\n"), /readyz answered HTTP 503/);

    // HTTP 200 with status:"degraded" reports unavailable without a misleading disabled-gate error.
    const degraded200 = await serveHealth({
      status: "degraded",
      version: "test",
      reviewRelease: {
        protocolVersion: 1,
        inspectionEnabled: false,
        verificationEnabled: false,
        sendBackRedispatch: { protocolVersion: 1, enabled: false },
      },
    });
    const degradedResult = await checkReviewRelease({
      instances: [degraded200],
      sendBackRedispatch: true,
    });
    assert.equal(degradedResult.ok, false);
    assert.equal(degradedResult.results[0]?.sendBackRedispatchState, "unavailable");
    assert.match(degradedResult.problems.join("\n"), /health status is "degraded"/);
    assert.doesNotMatch(degradedResult.problems.join("\n"), /all-instance gate/);
  });

  it("allows disabled and ready fleets on --protocol-only but requires ready on every instance to open", async () => {
    const disabledUrl = await serveHealth(redispatchDisabled());
    const readyUrl = await serveHealth(redispatchReady());
    const readyTwo = await serveHealth(redispatchReady());

    const protoOk = await runCli([
      "--send-back-redispatch",
      "--protocol-only",
      "--instance",
      disabledUrl,
      "--instance",
      readyUrl,
    ]);
    assert.equal(protoOk.status, 0, protoOk.stderr);
    assert.match(protoOk.stdout, /sendBackRedispatch=disabled\(1\)/);
    assert.match(protoOk.stdout, /sendBackRedispatch=ready\(1\)/);
    assert.match(protoOk.stdout, /for send-back & re-dispatch protocol/);

    const mixedGate = await runCli([
      "--send-back-redispatch",
      "--instance",
      disabledUrl,
      "--instance",
      readyUrl,
    ]);
    assert.equal(mixedGate.status, 1);
    assert.match(mixedGate.stderr, /all-instance gate: send-back & re-dispatch is disabled/);
    assert.match(mixedGate.stderr, new RegExp(disabledUrl.replaceAll(".", "\\.")));

    const gateOk = await runCli([
      "--send-back-redispatch",
      "--instance",
      readyUrl,
      "--instance",
      readyTwo,
    ]);
    assert.equal(gateOk.status, 0, gateOk.stderr);
    assert.match(gateOk.stdout, /including send-back & re-dispatch gate/);
  });

  it("preserves inspection and verification checks while keeping send-back & re-dispatch independent", async () => {
    const pre442Url = await serveHealth(preRedispatch());
    const existingInspectionOk = await checkReviewRelease({ instances: [pre442Url] });
    assert.equal(existingInspectionOk.ok, true);
    const existingVerificationOk = await checkReviewRelease({
      instances: [pre442Url],
      verification: true,
    });
    assert.equal(existingVerificationOk.ok, true);

    const redispatchOnly = await serveHealth(redispatchReady());
    const inspectionClosed = await checkReviewRelease({ instances: [redispatchOnly] });
    assert.equal(inspectionClosed.ok, false);
    assert.match(inspectionClosed.problems.join("\n"), /review inspection is disabled/);

    const bothRequested = await checkReviewRelease({
      instances: [redispatchOnly],
      verification: true,
      sendBackRedispatch: true,
    });
    assert.equal(bothRequested.ok, false);
    assert.match(bothRequested.problems.join("\n"), /review verification is disabled/);

    const allOpen = await serveHealth(redispatchReady({ inspection: true, verification: true }));
    const allOk = await runCli(["--verification", "--send-back-redispatch", "--instance", allOpen]);
    assert.equal(allOk.status, 0, allOk.stderr);
    assert.match(allOk.stdout, /verification gate and send-back & re-dispatch gate/);
  });
});
