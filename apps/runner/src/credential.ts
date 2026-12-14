import { join } from "node:path";
import { z } from "zod";
import { readFileWithLegacyFallback, writePrivateFileAtomic } from "./fs-utils.ts";
import { canonicalizeServerUrl } from "./origin.ts";
import { dataDirectory, resolveRunnerPaths } from "./paths.ts";

const CREDENTIAL_FILENAME = "runner-credential.json";

export const StoredHostCredential = z
  .object({
    server: z.string(),
    hostId: z.string(),
    credential: z.string(),
    displayName: z.string(),
    platform: z.string(),
  })
  .meta({ id: "StoredHostCredential" });
export type StoredHostCredential = z.infer<typeof StoredHostCredential>;

export function credentialPath(dataDir?: string): string {
  return join(dataDir ?? dataDirectory(), CREDENTIAL_FILENAME);
}

/**
 * Stores the host credential atomically in the XDG data directory with
 * owner-only permissions (`0700` dir, `0600` file). When migrating from the
 * legacy `~/.config/orrery/` location (`ORRERY_RUNNER_DATA_DIR` unset), any
 * superseded legacy copy is removed best-effort after the atomic rename.
 */
export async function saveCredential(value: StoredHostCredential): Promise<string> {
  const paths = resolveRunnerPaths();
  const canonical = { ...value, server: canonicalizeServerUrl(value.server) };
  return await writePrivateFileAtomic(
    paths.dataDir,
    CREDENTIAL_FILENAME,
    `${JSON.stringify(canonical, null, 2)}\n`,
    paths.legacyDataDir,
  );
}

/**
 * Reads the enrolled host credential from the XDG data directory. Only on
 * `ENOENT` and only when `ORRERY_RUNNER_DATA_DIR` is unset does it fall back
 * to the legacy config directory (ADR-0014).
 */
export async function readCredential(): Promise<StoredHostCredential> {
  const paths = resolveRunnerPaths();
  const loaded = await readFileWithLegacyFallback(
    paths.dataDir,
    CREDENTIAL_FILENAME,
    paths.legacyDataDir,
  );
  if (loaded === null) {
    throw new Error("No Runner host credential is stored here. Run 'orrery-runner login' first.");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(loaded.text) as unknown;
  } catch (error) {
    throw new Error("The stored host credential is malformed. Run 'orrery-runner login' again.", {
      cause: error,
    });
  }
  const parsed = StoredHostCredential.safeParse(raw);
  if (!parsed.success) {
    throw new Error("The stored host credential is malformed. Run 'orrery-runner login' again.");
  }
  // Normalize legacy stored origins on read without silent rewrites: the file
  // keeps its bytes, but every caller sees the canonical origin.
  try {
    return { ...parsed.data, server: canonicalizeServerUrl(parsed.data.server) };
  } catch (error) {
    throw new Error("The stored host credential is malformed. Run 'orrery-runner login' again.", {
      cause: error,
    });
  }
}
