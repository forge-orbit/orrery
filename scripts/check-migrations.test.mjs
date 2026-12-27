import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { journalProblems, unjournaledMigrations } from "./check-migrations.mjs";

async function migrationsDir(entries, files) {
  const dir = await mkdtemp(join(tmpdir(), "orrery-migrations-"));
  await mkdir(join(dir, "meta"));
  await writeFile(join(dir, "meta", "_journal.json"), JSON.stringify({ entries }));
  for (const file of files) await writeFile(join(dir, file), "select 1;");
  return dir;
}

test("lists .sql files missing from the drizzle-kit journal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orrery-migrations-"));
  try {
    await mkdir(join(dir, "meta"));
    await writeFile(
      join(dir, "meta", "_journal.json"),
      JSON.stringify({ entries: [{ idx: 0, tag: "0000_accounts" }] }),
    );
    await writeFile(join(dir, "0000_accounts.sql"), "select 1;");
    await writeFile(join(dir, "0001_by_hand.sql"), "select 1;");
    assert.deepEqual(await unjournaledMigrations(dir), ["0001_by_hand.sql"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("treats every .sql file as unjournaled when there is no journal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orrery-migrations-"));
  try {
    await writeFile(join(dir, "0000_by_hand.sql"), "select 1;");
    assert.deepEqual(await unjournaledMigrations(dir), ["0000_by_hand.sql"]);
    await rm(join(dir, "0000_by_hand.sql"));
    assert.deepEqual(await unjournaledMigrations(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("accepts a sequential journal with matching files and tag prefixes", async () => {
  const dir = await migrationsDir(
    [
      { idx: 0, tag: "0000_accounts" },
      { idx: 1, tag: "0001_invitations" },
    ],
    ["0000_accounts.sql", "0001_invitations.sql"],
  );
  try {
    assert.deepEqual(await journalProblems(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("lists duplicate and out-of-order journal idx deterministically", async () => {
  const duplicate = await migrationsDir(
    [
      { idx: 0, tag: "0000_accounts" },
      { idx: 0, tag: "0000_invitations" },
    ],
    ["0000_accounts.sql", "0000_invitations.sql"],
  );
  const outOfOrder = await migrationsDir(
    [
      { idx: 0, tag: "0000_accounts" },
      { idx: 2, tag: "0002_projects" },
    ],
    ["0000_accounts.sql", "0002_projects.sql"],
  );
  try {
    assert.deepEqual(await journalProblems(duplicate), [
      "Journal idx 0 is duplicated by 0000_accounts and 0000_invitations.",
    ]);
    assert.deepEqual(await journalProblems(outOfOrder), [
      "Journal idx 2 is out of order at position 1; expected 1.",
    ]);
  } finally {
    await rm(duplicate, { recursive: true, force: true });
    await rm(outOfOrder, { recursive: true, force: true });
  }
});

test("flags a tag whose prefix does not match its idx", async () => {
  const dir = await migrationsDir([{ idx: 0, tag: "0001_invitations" }], ["0001_invitations.sql"]);
  try {
    assert.deepEqual(await journalProblems(dir), [
      "Journal tag 0001_invitations does not start with idx prefix 0000_ for idx 0.",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("flags a missing journaled SQL file", async () => {
  const dir = await migrationsDir([{ idx: 0, tag: "0000_accounts" }], []);
  try {
    assert.deepEqual(await journalProblems(dir), [
      `Journaled migration 0000_accounts.sql is missing from ${dir}.`,
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("flags duplicate journal tags", async () => {
  const dir = await migrationsDir(
    [
      { idx: 0, tag: "0000_accounts" },
      { idx: 1, tag: "0000_accounts" },
    ],
    ["0000_accounts.sql"],
  );
  try {
    assert.deepEqual(await journalProblems(dir), [
      "Journal tag 0000_accounts is duplicated at positions 0 and 1.",
      "Journal tag 0000_accounts does not start with idx prefix 0001_ for idx 1.",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
