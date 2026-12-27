import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_REVIEW_CONTEXT_FILE_BYTES, writeReviewContextServer } from "./review-context.ts";

const roots: string[] = [];

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface McpToolResult {
  text: string;
  isError: boolean;
}

/**
 * Minimal MCP stdio client for the trusted context server. It is deliberately
 * hand-rolled: the server's wire format is part of the contract a tool-only
 * harness has to implement.
 */
class ContextClient {
  private readonly child: ReturnType<typeof spawn>;
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, (value: Record<string, unknown>) => void>();

  constructor(serverPath: string, root: string) {
    this.child = spawn(process.execPath, [serverPath, root], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {},
    });
    this.child.stdout?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => this.receive(chunk));
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf("\n");
      if (line.trim() === "") continue;
      const message = recordOf(JSON.parse(line)) ?? {};
      const id = message.id;
      if (typeof id === "number") {
        this.pending.get(id)?.(message);
        this.pending.delete(id);
      }
    }
  }

  request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, resolve);
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`${method} timed out`));
      }, 5000).unref();
    });
  }

  async initialize(): Promise<void> {
    await this.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    this.child.stdin?.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
    );
  }

  async call(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    const response = await this.request("tools/call", { name, arguments: args });
    const result = recordOf(response.result) ?? {};
    const content = Array.isArray(result.content) ? result.content : [];
    const first = recordOf(content[0]);
    return {
      text: typeof first?.text === "string" ? first.text : "",
      isError: result.isError === true,
    };
  }

  close(): void {
    this.child.kill("SIGKILL");
  }
}

interface Fixture {
  root: string;
  serverPath: string;
  outside: string;
}

async function makeFixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "orrery-review-context-"));
  roots.push(root);
  mkdirSync(join(root, "base"), { recursive: true });
  mkdirSync(join(root, "head", "docs"), { recursive: true });
  mkdirSync(join(root, "meta"), { recursive: true });
  writeFileSync(join(root, "base", "readme.txt"), "base\n");
  writeFileSync(join(root, "head", "readme.txt"), "head\n");
  writeFileSync(join(root, "head", "docs", "guide.md"), "# guide\n");
  writeFileSync(join(root, "meta", "changes.diff"), "diff --git a/readme.txt b/readme.txt\n");
  writeFileSync(
    join(root, "meta", "manifest.json"),
    JSON.stringify({
      base: { ref: "a", commit: "a" },
      head: { ref: "b", commit: "b" },
      fileCount: 1,
      additions: 1,
      deletions: 1,
      files: [
        { path: "readme.txt", status: "modified", additions: 1, deletions: 1, binary: false },
      ],
      diffTruncated: false,
      deniedSymlinks: [],
      submodules: [],
      generatedAt: new Date().toISOString(),
    }),
  );
  const outside = mkdtempSync(join(tmpdir(), "orrery-review-context-outside-"));
  roots.push(outside);
  writeFileSync(join(outside, "secret.txt"), "host secret\n");
  symlinkSync(join(outside, "secret.txt"), join(root, "head", "escape-link"));
  symlinkSync("docs/guide.md", join(root, "head", "safe-link"));
  const serverPath = await writeReviewContextServer(join(root, "bin"));
  return { root, serverPath, outside };
}

describe("review-context MCP server", () => {
  it("serves the manifest, file list, diff and pinned files", async () => {
    const fixture = await makeFixture();
    const client = new ContextClient(fixture.serverPath, fixture.root);
    try {
      await client.initialize();
      const listed = await client.request("tools/list", {});
      const rawTools = recordOf(listed.result)?.tools;
      const tools = Array.isArray(rawTools)
        ? rawTools.flatMap((tool) => {
            const name = recordOf(tool)?.name;
            return typeof name === "string" ? [name] : [];
          })
        : [];
      expect(tools).toEqual([
        "review_read_manifest",
        "review_list_files",
        "review_read_diff",
        "review_read_file",
      ]);

      expect((await client.call("review_read_manifest", {})).text).toContain('"fileCount":1');
      expect((await client.call("review_list_files", {})).text).toContain("readme.txt");
      expect((await client.call("review_read_diff", {})).text).toContain("diff --git");
      expect(
        (await client.call("review_read_file", { tree: "head", path: "readme.txt" })).text,
      ).toBe("head\n");
      expect(
        (await client.call("review_read_file", { tree: "head", path: "safe-link" })).text,
      ).toBe("# guide\n");
      expect(
        (await client.call("review_read_file", { tree: "base", path: "readme.txt" })).text,
      ).toBe("base\n");
    } finally {
      client.close();
    }
  });

  it("refuses absolute paths, traversal, symlink escapes and missing files as tool errors", async () => {
    const fixture = await makeFixture();
    const client = new ContextClient(fixture.serverPath, fixture.root);
    try {
      await client.initialize();
      const attempts = [
        { tree: "head", path: "/etc/passwd" },
        { tree: "head", path: "../outside/secret.txt" },
        { tree: "head", path: "escape-link" },
        { tree: "nope", path: "readme.txt" },
        { tree: "head", path: "missing.txt" },
      ];
      const results = [];
      for (const attempt of attempts) results.push(await client.call("review_read_file", attempt));
      expect(results.map((result) => result.isError)).toEqual(attempts.map(() => true));
      expect(results.map((result) => result.text).join("\n")).not.toContain("host secret");
    } finally {
      client.close();
    }
  });

  it("bounds a large file read instead of returning it whole", async () => {
    const fixture = await makeFixture();
    writeFileSync(
      join(fixture.root, "head", "large.txt"),
      "x".repeat(MAX_REVIEW_CONTEXT_FILE_BYTES + 4096),
    );
    const client = new ContextClient(fixture.serverPath, fixture.root);
    try {
      await client.initialize();
      const result = await client.call("review_read_file", { tree: "head", path: "large.txt" });
      expect(result.isError).toBe(false);
      expect(result.text).toContain("[truncated at");
      expect(Buffer.byteLength(result.text, "utf8")).toBeLessThan(
        MAX_REVIEW_CONTEXT_FILE_BYTES + 4096,
      );
    } finally {
      client.close();
    }
  });
});
