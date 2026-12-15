import { pgTable, text, type LockConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { humans, issues, projects, storedObjects } from "../db/schema.ts";
import {
  LOCK_ORDER,
  LockOrderError,
  lockRank,
  lockRows,
  sortedLockIds,
  type LockStrength,
} from "./locks.ts";

type ForCall = { strength: LockStrength; config: LockConfig | undefined };

interface FakeQuery<T> extends Promise<T[]> {
  orderByCalls: unknown[][];
  forCalls: ForCall[];
  orderBy: (...columns: unknown[]) => FakeQuery<T>;
  for: (strength: LockStrength, config?: LockConfig) => FakeQuery<T>;
}

function fakeQuery<T>(rows: T[]): FakeQuery<T> {
  const orderByCalls: unknown[][] = [];
  const forCalls: ForCall[] = [];
  const query: FakeQuery<T> = Object.assign(Promise.resolve(rows), {
    orderByCalls,
    forCalls,
    orderBy: (...columns: unknown[]): FakeQuery<T> => {
      orderByCalls.push(columns);
      return query;
    },
    for: (strength: LockStrength, config?: LockConfig): FakeQuery<T> => {
      forCalls.push({ strength, config });
      return query;
    },
  });
  return query;
}

const fakeTx = () => ({});

describe("lockRows", () => {
  it("orders by id and locks only the target table with the requested strength", async () => {
    const tx = fakeTx();
    const query = fakeQuery([{ id: "issue-1" }]);

    const rows = await lockRows(tx, query, issues, { strength: "no key update" });

    expect(rows).toEqual([{ id: "issue-1" }]);
    expect(query.orderByCalls).toHaveLength(1);
    expect(query.orderByCalls[0]).toHaveLength(1);
    expect(query.forCalls).toEqual([{ strength: "no key update", config: { of: issues } }]);
  });

  it("supports key share, skip locked and preserving a custom order", async () => {
    const shareQuery = fakeQuery([{ id: "human-1" }]);
    await lockRows(fakeTx(), shareQuery, humans, { strength: "key share" });
    expect(shareQuery.orderByCalls).toHaveLength(1);
    expect(shareQuery.forCalls).toEqual([{ strength: "key share", config: { of: humans } }]);

    const skipQuery = fakeQuery([{ id: "object-1" }]);
    await lockRows(fakeTx(), skipQuery, storedObjects, {
      strength: "update",
      skipLocked: true,
    });
    expect(skipQuery.forCalls).toEqual([
      { strength: "update", config: { of: storedObjects, skipLocked: true } },
    ]);

    const preservedQuery = fakeQuery([{ id: "project-1" }]);
    await lockRows(fakeTx(), preservedQuery, projects, {
      strength: "key share",
      orderById: false,
    });
    expect(preservedQuery.orderByCalls).toHaveLength(0);
    expect(preservedQuery.forCalls).toEqual([{ strength: "key share", config: { of: projects } }]);
  });

  it("fails fast when a transaction acquires a lower-rank table after a higher-rank one", async () => {
    const tx = fakeTx();
    const before = fakeQuery([{ id: "issue-1" }]);
    await lockRows(tx, before, issues, { strength: "update" });

    const after = fakeQuery([{ id: "human-1" }]);
    const error = await lockRows(tx, after, humans, { strength: "key share" }).then(
      () => undefined,
      (cause: unknown) => cause,
    );

    expect(error).toBeInstanceOf(LockOrderError);
    expect(error).toMatchObject({
      table: "humans",
      rank: lockRank("humans"),
      previousTable: "issues",
      previousRank: lockRank("issues"),
    });
    expect(after.orderByCalls).toHaveLength(0);
    expect(after.forCalls).toHaveLength(0);
  });

  it("allows re-locking a table already acquired by the same transaction", async () => {
    const tx = fakeTx();
    await lockRows(tx, fakeQuery([{ id: "human-1" }]), humans, { strength: "key share" });
    await lockRows(tx, fakeQuery([{ id: "project-1" }]), projects, { strength: "update" });
    await expect(
      lockRows(tx, fakeQuery([{ id: "human-1" }]), humans, { strength: "key share" }),
    ).resolves.toEqual([{ id: "human-1" }]);
  });

  it("rejects tables outside the canonical lock order before issuing SQL", async () => {
    const unknownTable = pgTable("not_registered_in_lock_order", {
      id: text("id").primaryKey(),
    });
    const tx = fakeTx();
    const query = fakeQuery([{ id: "x" }]);

    await expect(lockRows(tx, query, unknownTable, { strength: "update" })).rejects.toThrow(
      /not registered in the global lock order/,
    );
    expect(query.orderByCalls).toHaveLength(0);
    expect(query.forCalls).toHaveLength(0);
  });

  it("exposes a monotonically ordered canonical table list", () => {
    expect(LOCK_ORDER[0]).toBe("workspace_ownership_advisory_lock");
    expect(lockRank("humans")).toBeLessThan(lockRank("workspaces")!);
    expect(lockRank("workspaces")).toBeLessThan(lockRank("workspace_memberships")!);
    expect(lockRank("workspace_memberships")).toBeLessThan(lockRank("projects")!);
    expect(lockRank("projects")).toBeLessThan(lockRank("issues")!);
    expect(lockRank("issues")).toBeLessThan(lockRank("runners")!);
    expect(lockRank("runners")).toBeLessThan(lockRank("runner_dispatches")!);
    expect(lockRank("runner_dispatches")).toBeLessThan(lockRank("work_sessions")!);
    expect(lockRank("work_sessions")).toBeLessThan(lockRank("attachments")!);
    expect(lockRank("attachments")).toBeLessThan(lockRank("stored_objects")!);
  });

  it("deduplicates and sorts lock ids ascending", () => {
    expect(sortedLockIds(["b", "a", "b", "c"])).toEqual(["a", "b", "c"]);
    expect(sortedLockIds([])).toEqual([]);
  });
});
