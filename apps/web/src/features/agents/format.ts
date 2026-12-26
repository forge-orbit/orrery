import type { AgentKey } from "@orrery/contract";

const shortDateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

export function relativeTime(iso: string, now = Date.now()): string {
  const ms = now - new Date(iso).getTime();
  if (Number.isNaN(ms)) return iso;
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function formatExpiry(key: AgentKey): string {
  if (key.validity === "never" || key.expiresAt === null) return "Never";
  const date = new Date(key.expiresAt);
  if (Number.isNaN(date.getTime())) return `${key.validity}d`;
  return `${key.validity}d · ${shortDateFormatter.format(date)}`;
}

export function keyStatus(key: AgentKey): {
  label: string;
  color: "green" | "red" | "yellow" | "gray";
} {
  if (key.revokedAt !== null) return { label: "Revoked", color: "red" };
  if (key.expiresAt !== null) {
    const msLeft = new Date(key.expiresAt).getTime() - Date.now();
    if (msLeft <= 0) return { label: "Expired", color: "gray" };
    if (msLeft <= 7 * 24 * 60 * 60 * 1000) return { label: "Expiring soon", color: "yellow" };
  }
  return { label: "Active", color: "green" };
}
