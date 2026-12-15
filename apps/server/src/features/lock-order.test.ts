import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const featuresRoot = import.meta.dirname;
const migratedFeatures = ["projects", "runners", "workspaces", "work-sessions"] as const;
const rawRowLock = /\.for\(\s*["'](?:update|no key update|key share)["']/g;

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await sourceFiles(path)));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(path);
    }
  }
  return files;
}

describe("global row lock guard", () => {
  it("bans raw row-lock clauses in migrated feature sources", async () => {
    const violations: string[] = [];
    for (const feature of migratedFeatures) {
      for (const file of await sourceFiles(join(featuresRoot, feature))) {
        const source = await readFile(file, "utf8");
        for (const match of source.matchAll(rawRowLock)) {
          const line = source.slice(0, match.index).split("\n").length;
          violations.push(`${file}:${line}: ${match[0]}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
