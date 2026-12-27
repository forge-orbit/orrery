// Fails when db/migrations/ disagrees with drizzle-kit's journal: a .sql file the journal doesn't
// list, a journaled .sql file that is missing, duplicate or non-sequential idx values, duplicate
// tags, or a tag whose four-digit prefix doesn't match its idx. Regenerate a colliding unpublished
// migration with `pnpm db:generate` (or `pnpm db:generate --custom --name <what>` for SQL Drizzle
// can't express) instead of editing an applied migration or writing SQL by hand.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

async function readJournalEntries(dir) {
  let entries = [];
  try {
    entries = JSON.parse(await readFile(join(dir, "meta", "_journal.json"), "utf8")).entries ?? [];
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return entries;
}

function tagPrefix(idx) {
  return `${String(idx).padStart(4, "0")}_`;
}

export async function journalProblems(dir) {
  const entries = await readJournalEntries(dir);
  const files = new Set(await readdir(dir));
  const problems = [];
  const seenIdx = new Map();
  const seenTags = new Map();

  for (const [position, entry] of entries.entries()) {
    const tag = entry?.tag;
    const idx = entry?.idx;
    const label = typeof tag === "string" && tag.length > 0 ? tag : `entry ${position}`;

    if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0) {
      problems.push(`Journal ${label} has invalid idx ${JSON.stringify(idx)}.`);
    } else if (seenIdx.has(idx)) {
      problems.push(`Journal idx ${idx} is duplicated by ${seenIdx.get(idx)} and ${label}.`);
    } else {
      seenIdx.set(idx, label);
      if (idx !== position) {
        problems.push(
          `Journal idx ${idx} is out of order at position ${position}; expected ${position}.`,
        );
      }
    }

    if (typeof tag !== "string" || tag.length === 0) {
      problems.push(`Journal entry ${position} has no tag.`);
      continue;
    }
    if (seenTags.has(tag)) {
      problems.push(
        `Journal tag ${tag} is duplicated at positions ${seenTags.get(tag)} and ${position}.`,
      );
    } else {
      seenTags.set(tag, position);
    }
    if (typeof idx === "number" && Number.isInteger(idx) && idx >= 0) {
      const prefix = tagPrefix(idx);
      if (!tag.startsWith(prefix)) {
        problems.push(
          `Journal tag ${tag} does not start with idx prefix ${prefix} for idx ${idx}.`,
        );
      }
    }
    if (!files.has(`${tag}.sql`)) {
      problems.push(`Journaled migration ${tag}.sql is missing from ${dir}.`);
    }
  }

  return problems;
}

export async function unjournaledMigrations(dir) {
  const entries = await readJournalEntries(dir);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql"));
  const journaled = new Set(entries.map((e) => `${e.tag}.sql`));
  return files.filter((f) => !journaled.has(f)).toSorted();
}

if (import.meta.main) {
  const dir = process.argv[2] ?? "db/migrations";
  const problems = await journalProblems(dir);
  const stray = await unjournaledMigrations(dir);
  if (problems.length > 0 || stray.length > 0) {
    if (problems.length > 0) {
      console.error(`Migration journal problems (${dir}/meta/_journal.json):`);
      for (const problem of problems) console.error(`  ${problem}`);
      console.error(
        "Regenerate colliding unpublished migrations with 'pnpm db:generate' or 'pnpm db:generate --custom --name <what>'.",
      );
    }
    if (stray.length > 0) {
      console.error(`Not created by drizzle-kit (missing from ${dir}/meta/_journal.json):`);
      for (const f of stray) console.error(`  ${f}`);
      console.error(
        "Change apps/server/src/db/schema.ts and run 'pnpm db:generate' instead of writing SQL by hand.",
      );
    }
    process.exit(1);
  }
}
