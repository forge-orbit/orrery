#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { machines } from "./state-machines.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outFile = path.join(root, "docs/statecharts/README.md");
const check = process.argv.includes("--check");

const sections = machines.map((machine) => {
  const diagram = machine.toMermaid();
  return `## ${machine.name}\n\n\`\`\`mermaid\n${diagram}\`\`\`\n`;
});

const content = [
  "# Orrery state machines",
  "",
  "Generated from the explicit state-machine definitions in the server by",
  "`pnpm statecharts`. Do not edit by hand.",
  "",
  "The [verified charts](./verified/README.md) are checked by TLC from the TLA+",
  "specs in [docs/formal](../formal) and show the core lifecycles in more detail.",
  "",
  ...sections,
].join("\n");

if (check) {
  if (!fs.existsSync(outFile) || fs.readFileSync(outFile, "utf8") !== content) {
    console.error("Statecharts are stale: docs/statecharts/README.md. Run `pnpm statecharts`.");
    process.exit(1);
  }
  console.log(`Statecharts are current (${machines.length} diagrams).`);
} else {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, content);
  console.log(`Wrote ${machines.length} state diagrams to ${path.relative(root, outFile)}`);
}
