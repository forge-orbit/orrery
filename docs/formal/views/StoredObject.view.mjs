export const title = "Stored object (blob)";

export const state = (v) => {
  if (v.objectState === "reclaimed") return "Reclaimed";
  if (v.objectState === "deleted") return "Deleted";
  if (v.objectState === "active") return "Live";
  return v.blob === "present" ? "Reserved + uploaded" : "Reserved";
};

export const step = (action) => {
  const labels = {
    Write: "the bytes reach object storage",
    Activate: "the owner row commits",
    Abandon: "the upload fails or the claim goes stale",
    DeleteActive: "the owner is replaced or the attachment is reclaimed",
    Discard: "the sweep removes the blob",
    Done: "the row is gone (final)",
  };
  return labels[action] ?? action;
};
