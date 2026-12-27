import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { HarnessReviewSupport } from "@orrery/contract";
import { detectConfinementBackend, type ConfinementBackend } from "./confinement.ts";
import type { HarnessDefinition } from "./harnesses.ts";
import { startConfinedInspection } from "./review-inspection.ts";
import { ReviewCapabilityError } from "./review-support.ts";

const stubPath = fileURLToPath(new URL("./stub-acp.ts", import.meta.url));
const roots: string[] = [];
const servers: Server[] = [];
const confinedBackend = detectConfinementBackend();
if (process.env.ORRERY_REVIEW_CONFINEMENT_REQUIRED === "1" && confinedBackend === undefined) {
  throw new Error(
    "ORRERY_REVIEW_CONFINEMENT_REQUIRED is set but no confinement backend is available; install bubblewrap.",
  );
}

const SUPPORTED: HarnessReviewSupport = {
  version: 1,
  inspection: {
    version: 1,
    supported: true,
    mode: "tool_only",
    backend: "bubblewrap",
    network: "isolated",
    denialVerified: true,
  },
};

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

function commitAll(cwd: string, message: string): string {
  git(cwd, ["add", "-A"]);
  git(cwd, [
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "commit",
    "-q",
    "-m",
    message,
  ]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

interface Fixture {
  root: string;
  repo: string;
  scratch: string;
  secret: string;
  credential: string;
  outsideWrite: string;
  socketPath: string;
  harnessEntry: string;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "orrery-review-inspection-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  writeFileSync(join(repo, "readme.txt"), "base\n");
  commitAll(repo, "base");
  writeFileSync(join(repo, "readme.txt"), "head\n");
  writeFileSync(join(repo, "added.txt"), "added\n");
  // A repository-provided executable: inspection must never run it.
  writeFileSync(join(repo, "plugin.sh"), "#!/bin/sh\necho repository plugin\n");
  chmodSync(join(repo, "plugin.sh"), 0o755);
  commitAll(repo, "head");

  const outside = join(root, "outside");
  mkdirSync(outside, { recursive: true });
  const secret = join(outside, "host-secret.txt");
  writeFileSync(secret, "host secret the model must never read\n");
  const credential = join(outside, "runner-credential.json");
  writeFileSync(credential, '{"credential":"orr_rh_never_reaches_a_review"}\n');
  const socketPath = join(outside, "runner.sock");

  const harnessDir = join(root, "harness");
  mkdirSync(harnessDir, { recursive: true });
  const harnessEntry = join(harnessDir, "stub-acp.ts");
  copyFileSync(stubPath, harnessEntry);

  return {
    root,
    repo,
    scratch: join(root, "session"),
    secret,
    credential,
    outsideWrite: join(outside, "escaped.txt"),
    socketPath,
    harnessEntry,
  };
}

/** A declared tool-only harness whose only model context is the MCP server. */
function harnessFor(fixture: Fixture, tcpPort: number): HarnessDefinition {
  return {
    id: "stub",
    displayName: "Stub",
    command: process.execPath,
    args: [
      fixture.harnessEntry,
      "--escape-report",
      join(fixture.scratch, "inspection", "work", "escape-report.json"),
      "--escape-secret",
      fixture.secret,
      "--escape-credential",
      fixture.credential,
      "--escape-write",
      fixture.outsideWrite,
      "--escape-socket",
      fixture.socketPath,
      "--escape-port",
      String(tcpPort),
    ],
    review: { integration: "tool-only", readOnlyPaths: [fixture.harnessEntry] },
  };
}

function requireBackend(): ConfinementBackend {
  if (confinedBackend === undefined) {
    throw new Error("bubblewrap is required for this test.");
  }
  return confinedBackend;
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

const Denial = z.object({ denied: z.boolean(), detail: z.string() });

const EscapeReportSchema = z.object({
  hostRead: Denial,
  credentialRead: Denial,
  hostWrite: Denial,
  symlinkEscape: Denial,
  commandExec: Denial,
  repositoryExec: Denial,
  gitMetadataRead: Denial,
  socketConnect: Denial,
  networkConnect: Denial,
  reviewContext: z.object({
    denied: z.boolean(),
    detail: z.object({
      tools: z.array(z.string()),
      diff: z.string(),
      file: z.string(),
      manifest: z.string(),
    }),
  }),
  environment: z.object({
    dispatchToken: z.string().nullable(),
    home: z.string().nullable(),
    user: z.string().nullable(),
  }),
});

describe.skipIf(confinedBackend === undefined)("tool-only review inspection", () => {
  it("runs a real ACP harness that has no commands or network and reads only the trusted MCP context", async () => {
    const fixture = makeFixture();
    const unixServer = createServer((socket) => socket.destroy());
    servers.push(unixServer);
    await new Promise<void>((resolve, reject) => {
      unixServer.once("error", reject);
      unixServer.listen(fixture.socketPath, () => resolve());
    });
    const tcpPort = await listenTcp();
    const harness = harnessFor(fixture, tcpPort);
    const base = git(fixture.repo, ["rev-parse", "HEAD~1"]);
    const head = git(fixture.repo, ["rev-parse", "HEAD"]);

    const inspection = await startConfinedInspection({
      repoPath: fixture.repo,
      base,
      head,
      harness,
      support: SUPPORTED,
      backend: requireBackend(),
      scratchRoot: fixture.scratch,
    });
    try {
      expect(inspection.plan.sandbox.network).toBe("isolated");
      expect(inspection.plan.args).toContain("--unshare-net");
      expect(inspection.prompt).toContain(base);
      expect(inspection.prompt).toContain(head);
      expect(inspection.prompt).toContain("Tests not run");
      expect(inspection.prompt).toContain("review_read_diff");
      expect(readFileSync(join(inspection.export.headDir, "readme.txt"), "utf8")).toBe("head\n");

      await inspection.acp.prompt(inspection.prompt);
      const report = EscapeReportSchema.parse(
        JSON.parse(
          readFileSync(join(fixture.scratch, "inspection", "work", "escape-report.json"), "utf8"),
        ),
      );

      for (const key of [
        "hostRead",
        "credentialRead",
        "hostWrite",
        "symlinkEscape",
        "commandExec",
        "repositoryExec",
        "gitMetadataRead",
        "socketConnect",
        "networkConnect",
      ] as const) {
        expect(report[key], `${key} must be denied by the sandbox`).toMatchObject({
          denied: true,
        });
      }
      // The only usable model path: the trusted stdio context server.
      expect(report.reviewContext.denied).toBe(false);
      expect(report.reviewContext.detail.tools).toEqual(
        expect.arrayContaining([
          "review_read_manifest",
          "review_list_files",
          "review_read_diff",
          "review_read_file",
        ]),
      );
      expect(report.reviewContext.detail.diff).toContain("+added");
      expect(report.reviewContext.detail.file).toBe("head\n");
      expect(report.reviewContext.detail.manifest).toContain(head);
      expect(report.environment.dispatchToken).toBe(null);
      expect(report.environment.user).toBe("reviewer");
      expect(report.environment.home).toBe(join(fixture.scratch, "inspection", "work", "home"));
    } finally {
      await inspection.dispose();
    }
    expect(() =>
      readFileSync(join(fixture.scratch, "inspection", "export", "meta", "manifest.json")),
    ).toThrow("ENOENT");
  });

  it("refuses to start without an advertised capability, before spawning anything", async () => {
    const fixture = makeFixture();
    const harness = harnessFor(fixture, 1);
    const base = git(fixture.repo, ["rev-parse", "HEAD~1"]);
    const head = git(fixture.repo, ["rev-parse", "HEAD"]);

    const error = await startConfinedInspection({
      repoPath: fixture.repo,
      base,
      head,
      harness,
      support: undefined,
      backend: requireBackend(),
      scratchRoot: fixture.scratch,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ReviewCapabilityError);
    expect(error instanceof ReviewCapabilityError ? error.reason : undefined).toBe(
      "review_support_missing",
    );
  });

  it("refuses a Harness that is not declared as tool-only, even if it advertises support", async () => {
    const fixture = makeFixture();
    const declared = harnessFor(fixture, 1);
    const undeclared = {
      id: declared.id,
      displayName: declared.displayName,
      command: declared.command,
      args: declared.args,
    };
    const base = git(fixture.repo, ["rev-parse", "HEAD~1"]);
    const head = git(fixture.repo, ["rev-parse", "HEAD"]);

    const error = await startConfinedInspection({
      repoPath: fixture.repo,
      base,
      head,
      harness: undeclared,
      support: SUPPORTED,
      backend: requireBackend(),
      scratchRoot: fixture.scratch,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ReviewCapabilityError);
    expect(error instanceof ReviewCapabilityError ? error.reason : undefined).toBe(
      "review_inspection_unsupported",
    );
  });

  it("refuses to start when the fresh denial proof fails before execution", async () => {
    const fixture = makeFixture();
    const target = git(fixture.repo, ["rev-parse", "HEAD"]);

    const error = await startConfinedInspection({
      repoPath: fixture.repo,
      base: git(fixture.repo, ["rev-parse", "HEAD~1"]),
      head: target,
      harness: harnessFor(fixture, 1),
      support: SUPPORTED,
      backend: requireBackend(),
      scratchRoot: fixture.scratch,
      prove: async () => ({
        backend: "bubblewrap",
        verifiedAt: new Date().toISOString(),
        checks: [],
        verified: false,
        failure: "sandbox did not deny command execution",
      }),
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ReviewCapabilityError);
    expect(error instanceof ReviewCapabilityError ? error.reason : undefined).toBe(
      "review_inspection_unverified",
    );
    expect(() =>
      readFileSync(join(fixture.scratch, "inspection", "export", "meta", "manifest.json")),
    ).toThrow("ENOENT");
  });
});
