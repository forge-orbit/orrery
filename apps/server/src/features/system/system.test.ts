import { describe, expect, it } from "vitest";
import { createApp } from "../../platform/http.ts";
import { createLogger } from "../../platform/log.ts";
import { createSystemFeature } from "./index.ts";

function appWith(
  db: "up" | "down",
  storage: "up" | "down" = "up",
  reviewInspectionEnabled = false,
  reviewVerificationEnabled = false,
  sendBackRedispatchEnabled = false,
) {
  const ping = db === "up" ? async () => {} : async () => Promise.reject(new Error("db down"));
  const checkStorage =
    storage === "up"
      ? async () => ({ ok: true as const })
      : async () => ({ ok: false as const, reason: "object storage is not writable" });
  const log = createLogger("error");
  return createApp({
    features: [
      createSystemFeature({
        ping,
        checkStorage,
        reviewInspectionEnabled,
        reviewVerificationEnabled,
        sendBackRedispatchEnabled,
      }),
    ],
    publicUrl: "http://orrery.test",
    log,
  });
}

describe("health", () => {
  it("reports liveness", async () => {
    const res = await appWith("up").request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok" });
  });

  it("returns 503 when the database is unreachable", async () => {
    const res = await appWith("down").request("/readyz");
    expect(res.status).toBe(503);
  });

  it("returns 503 when object storage is unhealthy", async () => {
    const res = await appWith("up", "down").request("/readyz");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "degraded" });
  });

  it("reports ready only when Postgres and storage are both healthy", async () => {
    const res = await appWith("up", "up").request("/readyz");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok" });
  });

  it("advertises the review release protocol and the default-off inspection gate", async () => {
    for (const path of ["/healthz", "/readyz"]) {
      const res = await appWith("up").request(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        reviewRelease: {
          protocolVersion: 1,
          inspectionEnabled: false,
          verificationEnabled: false,
        },
      });
    }
  });

  it("advertises the inspection gate when the operator opts in", async () => {
    const res = await appWith("up", "up", true).request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      reviewRelease: {
        protocolVersion: 1,
        inspectionEnabled: true,
        verificationEnabled: false,
      },
    });
  });

  it("advertises the separate verification gate only when enabled", async () => {
    const res = await appWith("up", "up", true, true).request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      reviewRelease: {
        protocolVersion: 1,
        inspectionEnabled: true,
        verificationEnabled: true,
      },
    });
  });

  it("does not advertise verification when the inspection gate is closed", async () => {
    const res = await appWith("up", "up", false, true).request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      reviewRelease: {
        protocolVersion: 1,
        inspectionEnabled: false,
        verificationEnabled: false,
        sendBackRedispatch: { protocolVersion: 1, enabled: false },
      },
    });
  });

  it("advertises send-back & re-dispatch independently of inspection and verification", async () => {
    for (const path of ["/healthz", "/readyz"]) {
      const res = await appWith("up", "up", false, false, true).request(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        reviewRelease: {
          protocolVersion: 1,
          inspectionEnabled: false,
          verificationEnabled: false,
          sendBackRedispatch: { protocolVersion: 1, enabled: true },
        },
      });
    }
  });
});
