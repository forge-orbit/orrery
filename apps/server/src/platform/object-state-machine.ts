import type { StoredObjectStatus } from "@orrery/contract";
import { defineStateMachine } from "./state-machine.ts";

/**
 * A blob is reserved as `pending` before the upload, becomes `active` only when
 * its owner row commits, and is soft-deleted when it is replaced, reclaimed, or
 * abandoned. `deleted` is terminal: callers must claim the row before touching
 * the blob so a racing upload can never resurrect it.
 */
export const storedObjectMachine = defineStateMachine<StoredObjectStatus>(
  "StoredObject",
  {
    pending: ["active", "deleted"],
    active: ["deleted"],
    deleted: [],
  },
  {
    initial: ["pending"],
    labels: { pending: "Reserved", active: "Live", deleted: "Deleted" },
    title: "Stored object",
  },
);
