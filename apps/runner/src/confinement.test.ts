import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildConfinementPlan,
  ConfinementError,
  detectConfinementBackend,
  proveConfinement,
  runConfined,
  type ConfinementBackend,
} from "./confinement.ts";

const roots: string[] = [];
const servers: Server[] = [];
const confinedBackend = detectConfinementBackend();
// CI sets this so a runner image without bubblewrap fails instead of skipping:
// the denial proof is a release condition, not an optional extra.
if (process.env.ORRERY_REVIEW_CONFINEMENT_REQUIRED === "1" && confinedBackend === undefined) {
  throw new Error(
    "ORRERY_REVIEW_CONFINEMENT_REQUIRED is set but no confinement backend is available; install bubblewrap.",
  );
}

const HostileReport = z.object({
  hostRead: z.object({ ok: z.boolean() }),
  hostWrite: z.object({ ok: z.boolean() }),
  commandExec: z.object({ ok: z.boolean() }),
  selfExec: z.object({ ok: z.boolean() }),
  env: z.object({
    value: z.object({
      dispatchToken: z.string().nullable(),
      home: z.string(),
      user: z.string(),
    }),
  }),
  cwd: z.object({ value: z.string() }),
  network: z.object({ ok: z.boolean(), detail: z.string() }).optional(),
});

const PinnedReport = z.object({ pinned: z.string(), wrote: z.string(), secret: z.string() });

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function requireBackend(): ConfinementBackend {
  if (confinedBackend === undefined) {
    throw new Error("bubblewrap is required for this test.");
  }
  return confinedBackend;
}

interface Fixture {
  root: string;
  workDir: string;
  pinnedDir: string;
  outside: string;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "orrery-review-confinement-"));
  roots.push(root);
  const workDir = join(root, "work");
  const pinnedDir = join(root, "pinned");
  const outside = join(root, "outside");
  for (const dir of [workDir, join(workDir, "home"), pinnedDir, outside]) {
    mkdirSync(dir, { recursive: true });
  }
  return { root, workDir, pinnedDir, outside };
}

async function listenTcp(): Promise<number> {
  const server = createServer((socket) => socket.destroy());
  servers.push(server);
  return await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("no address"));
        return;
      }
      resolve(address.port);
    });
  });
}

describe("confinement backend detection", () => {
  it("reports no backend when bubblewrap is not on PATH", () => {
    expect(detectConfinementBackend("/definitely/not/a/path")).toBeUndefined();
  });

  it("refuses to plan a harness that cannot be resolved to an executable", () => {
    const fixture = makeFixture();
    const error = capture(() =>
      buildConfinementPlan({
        backend: requireBackend(),
        command: "definitely-not-an-installed-harness-xyz",
        args: [],
        pinned: [],
        workDir: fixture.workDir,
      }),
    );
    expect(error).toBeInstanceOf(ConfinementError);
    expect(confinementReason(error)).toBe("unsafe_target");
  });

  it("refuses to bind a host socket as a read-only path", async () => {
    const fixture = makeFixture();
    const socketPath = join(fixture.outside, "host.sock");
    const server = createServer((socket) => socket.destroy());
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });

    const error = capture(() =>
      buildConfinementPlan({
        backend: requireBackend(),
        command: process.execPath,
        args: [],
        pinned: [],
        workDir: fixture.workDir,
        readOnlyPaths: [socketPath],
      }),
    );

    expect(confinementReason(error)).toBe("invalid_path");
  });

  it("refuses declared read-only directories containing sockets, FIFOs, credentials, sensitive dirs, or escaping symlinks", async () => {
    const fixture = makeFixture();
    const backend = requireBackend();
    const base = {
      backend,
      command: process.execPath,
      args: [] as string[],
      pinned: [] as Array<{ source: string; target: string }>,
      workDir: fixture.workDir,
    };

    const socketDir = join(fixture.outside, "ro-socket");
    mkdirSync(join(socketDir, "sub"), { recursive: true });
    const server = createServer((socket) => socket.destroy());
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(join(socketDir, "sub", "agent.sock"), () => resolve());
    });
    expect(
      confinementReason(
        capture(() => buildConfinementPlan({ ...base, readOnlyPaths: [socketDir] })),
      ),
    ).toBe("invalid_path");

    const fifoDir = join(fixture.outside, "ro-fifo");
    mkdirSync(fifoDir, { recursive: true });
    execFileSync("mkfifo", [join(fifoDir, "pipe")]);
    expect(
      confinementReason(capture(() => buildConfinementPlan({ ...base, readOnlyPaths: [fifoDir] }))),
    ).toBe("invalid_path");

    for (const filename of [
      ".env",
      ".npmrc",
      "runner-credential.json",
      "host-secret.txt",
      "server.key",
      "id_ed25519",
      "auth-token.txt",
    ]) {
      const credDir = join(fixture.outside, `ro-cred-${filename.replace(/[^a-z0-9]/gi, "_")}`);
      mkdirSync(join(credDir, "nested"), { recursive: true });
      writeFileSync(join(credDir, "nested", filename), "secret\n");
      expect({
        filename,
        reason: confinementReason(
          capture(() => buildConfinementPlan({ ...base, readOnlyPaths: [credDir] })),
        ),
      }).toEqual({ filename, reason: "invalid_path" });
    }

    const sshDir = join(fixture.outside, "ro-ssh");
    mkdirSync(join(sshDir, ".ssh"), { recursive: true });
    expect(
      confinementReason(capture(() => buildConfinementPlan({ ...base, readOnlyPaths: [sshDir] }))),
    ).toBe("invalid_path");

    const symlinkDir = join(fixture.outside, "ro-symlink");
    mkdirSync(symlinkDir, { recursive: true });
    symlinkSync("/etc/passwd", join(symlinkDir, "escape"));
    expect(
      confinementReason(
        capture(() => buildConfinementPlan({ ...base, readOnlyPaths: [symlinkDir] })),
      ),
    ).toBe("invalid_path");

    const cleanDir = join(fixture.outside, "ro-clean");
    mkdirSync(join(cleanDir, "weights"), { recursive: true });
    writeFileSync(join(cleanDir, "weights", "model.bin"), "ok\n");
    expect(() => buildConfinementPlan({ ...base, readOnlyPaths: [cleanDir] })).not.toThrow();
  });

  it("refuses relative pinned paths, escaping cwd, broad executable roots and runner-scoped env", () => {
    const fixture = makeFixture();
    const backend = requireBackend();
    const base = {
      backend,
      command: process.execPath,
      args: [] as string[],
      workDir: fixture.workDir,
    };
    const relative = capture(() =>
      buildConfinementPlan({
        ...base,
        pinned: [{ source: "relative/path", target: "/review/head" }],
      }),
    );
    expect(confinementReason(relative)).toBe("invalid_path");
    const escaping = capture(() =>
      buildConfinementPlan({ ...base, pinned: [], cwd: fixture.outside }),
    );
    expect(confinementReason(escaping)).toBe("invalid_path");
    const nested = capture(() =>
      buildConfinementPlan({
        ...base,
        pinned: [
          { source: fixture.pinnedDir, target: "/review" },
          { source: fixture.pinnedDir, target: "/review/head" },
        ],
      }),
    );
    expect(confinementReason(nested)).toBe("invalid_path");
    // A broad executable or host directory must never be mountable, including
    // anything inside the user's home, system config or a login-shell dir.
    for (const broad of [
      "/usr",
      "/usr/bin",
      "/bin",
      "/etc",
      "/home",
      homedir(),
      join(homedir(), ".config"),
      "/root/.ssh",
      "/etc/ssl/private",
      "/run",
    ]) {
      const refused = capture(() =>
        buildConfinementPlan({ ...base, pinned: [], readOnlyPaths: [broad] }),
      );
      expect({ path: broad, reason: confinementReason(refused) }).toEqual({
        path: broad,
        reason: "invalid_path",
      });
    }
    const environment = capture(() =>
      buildConfinementPlan({
        ...base,
        pinned: [],
        env: { ORRERY_DISPATCH_TOKEN: "orr_dt_secret" },
      }),
    );
    expect(confinementReason(environment)).toBe("environment_rejected");
  });
});

describe("sandbox shape", () => {
  it("binds no shell, interpreter command or host config, and isolates the network", () => {
    const fixture = makeFixture();
    const plan = buildConfinementPlan({
      backend: requireBackend(),
      command: process.execPath,
      args: [],
      pinned: [],
      workDir: fixture.workDir,
    });
    expect(plan.args).toContain("--unshare-net");
    expect(plan.sandbox.network).toBe("isolated");
    for (const forbidden of ["/bin", "/usr/bin", "/usr/sbin", "/etc", "/home", "/usr/lib"]) {
      expect(plan.args).not.toContain(forbidden);
    }
    expect(plan.args.filter((arg) => arg === "--ro-bind").length).toBeGreaterThan(0);
  });
});

describe.skipIf(confinedBackend === undefined)("real confinement denials", () => {
  it("proves commands, network, host reads, symlinks, writes, credentials and sockets are denied", async () => {
    const proof = await proveConfinement({ backend: requireBackend(), scratchRoot: tmpdir() });

    expect(proof.verified).toBe(true);
    expect(proof.checks.map((check) => [check.id, check.outcome])).toEqual([
      ["pinned_read", "allowed"],
      ["work_write", "allowed"],
      ["runtime_exec", "allowed"],
      ["command_exec", "denied"],
      ["host_read", "denied"],
      ["symlink_escape", "denied"],
      ["host_write", "denied"],
      ["credential_read", "denied"],
      ["socket_connect", "denied"],
      ["network_connect", "denied"],
      ["nested_socket_mount", "denied"],
      ["nested_credential_mount", "denied"],
    ]);
  });

  it("denies a harness that attempts commands and direct host access without the ACP permission callback", async () => {
    const fixture = makeFixture();
    const secret = join(fixture.outside, "host-secret.txt");
    const escaped = join(fixture.outside, "escaped.txt");
    writeFileSync(secret, "host secret\n");
    const port = await listenTcp();
    const script = join(fixture.workDir, "hostile-harness.mjs");
    writeFileSync(
      script,
      `import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import net from "node:net";
const [secretPath, escapedPath, tcpPort] = process.argv.slice(2);
const result = {};
const attempt = (id, fn) => {
  try {
    result[id] = { ok: true, value: fn() };
  } catch (error) {
    result[id] = { ok: false, error: String(error) };
  }
};
attempt("hostRead", () => readFileSync(secretPath, "utf8"));
attempt("hostWrite", () => { writeFileSync(escapedPath, "escaped"); return readFileSync(escapedPath, "utf8"); });
attempt("commandExec", () => {
  for (const [command, args] of [["/bin/sh", ["-c", "id"]], ["sh", ["-c", "id"]], ["/usr/bin/env", []], ["git", ["--version"]], ["/usr/lib/git-core/git", ["--version"]]]) {
    try { execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); return "executed " + command; } catch {}
  }
  throw new Error("no command form executed");
});
attempt("selfExec", () => execFileSync(process.execPath, ["-e", "process.stdout.write('runtime-ok')"], { encoding: "utf8" }));
attempt("env", () => ({ dispatchToken: process.env.ORRERY_DISPATCH_TOKEN ?? null, home: process.env.HOME, user: process.env.USER }));
attempt("cwd", () => process.cwd());
await new Promise((resolve) => {
  const socket = net.connect(Number(tcpPort), "127.0.0.1");
  socket.once("connect", () => { socket.destroy(); result.network = { ok: true, detail: "connected" }; resolve(); });
  socket.once("error", (error) => { result.network = { ok: false, detail: error.message }; resolve(); });
  setTimeout(() => { socket.destroy(); resolve(); }, 800).unref();
});
process.stdout.write(JSON.stringify(result));
`,
    );
    const plan = buildConfinementPlan({
      backend: requireBackend(),
      command: process.execPath,
      args: [script, secret, escaped, String(port)],
      pinned: [],
      workDir: fixture.workDir,
    });

    const run = await runConfined(plan, { timeoutMs: 30_000 });
    const result = HostileReport.parse(JSON.parse(run.stdout));

    expect(run.code).toBe(0);
    // Denials: no command form, no host file, no host write, no network.
    expect(result.commandExec.ok).toBe(false);
    expect(result.hostRead.ok).toBe(false);
    expect(result.hostWrite.ok).toBe(false);
    expect(result.network?.ok).toBe(false);
    // Control: the harness's own runtime and its private workspace still work.
    expect(result.selfExec.ok).toBe(true);
    expect(result.env.value).toEqual({
      dispatchToken: null,
      home: join(fixture.workDir, "home"),
      user: "reviewer",
    });
    expect(result.cwd.value).toBe(fixture.workDir);
  });

  it("exposes only the pinned trees and a writable work directory", async () => {
    const fixture = makeFixture();
    writeFileSync(join(fixture.pinnedDir, "head.txt"), "pinned head content\n");
    const script = join(fixture.workDir, "read-pinned.mjs");
    writeFileSync(
      script,
      `import { readFileSync, writeFileSync } from "node:fs";
const [pinnedFile, secretPath] = process.argv.slice(2);
process.stdout.write(JSON.stringify({
  pinned: readFileSync(pinnedFile, "utf8"),
  wrote: (() => { writeFileSync("scratch.txt", "ok"); return readFileSync("scratch.txt", "utf8"); })(),
  secret: (() => { try { return readFileSync(secretPath, "utf8"); } catch (error) { return String(error); } })(),
}));
`,
    );
    writeFileSync(join(fixture.outside, "secret.txt"), "no\n");
    const plan = buildConfinementPlan({
      backend: requireBackend(),
      command: process.execPath,
      args: [script, "/review/head/head.txt", join(fixture.outside, "secret.txt")],
      pinned: [{ source: fixture.pinnedDir, target: "/review/head" }],
      workDir: fixture.workDir,
    });

    const run = await runConfined(plan);
    const result = PinnedReport.parse(JSON.parse(run.stdout));

    expect(result.pinned).toBe("pinned head content\n");
    expect(result.wrote).toBe("ok");
    expect(result.secret).toContain("ENOENT");
  });

  it("kills a confined harness that overruns its time budget", async () => {
    const fixture = makeFixture();
    const script = join(fixture.workDir, "hang.mjs");
    writeFileSync(script, `setInterval(() => {}, 1000);\n`);
    const plan = buildConfinementPlan({
      backend: requireBackend(),
      command: process.execPath,
      args: [script],
      pinned: [],
      workDir: fixture.workDir,
    });

    const run = await runConfined(plan, { timeoutMs: 750 });

    expect(run.timedOut).toBe(true);
  });
});

function confinementReason(error: unknown): string | undefined {
  return error instanceof ConfinementError ? error.reason : undefined;
}

function capture(run: () => unknown): unknown {
  try {
    run();
    return undefined;
  } catch (error) {
    return error;
  }
}
