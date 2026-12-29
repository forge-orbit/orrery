import {
  PINNED_COMMIT_SUPPORT_VERSION,
  type HarnessCatalog,
  type PinnedCommitSupport,
} from "@orrery/contract";
import { runHardenedGit } from "./review-git.ts";

const MAX_REASON_CHARS = 500;

function clampReason(message: string, fallback: string): string {
  const trimmed = message.replace(/\s+/g, " ").trim();
  return (trimmed === "" ? fallback : trimmed).slice(0, MAX_REASON_CHARS);
}

/**
 * Detect Runner-level pinned-commit capability (#438/#443).
 *
 * Independent of AI review confinement: a host without review inspection can
 * still verify local fix commits as long as Git can read the checkout.
 * Execution support stays explicitly `false` until #447 implements starting a
 * fresh implementation worktree at the confirmed commit, so no Runner falsely
 * advertises execution support.
 */
export async function detectPinnedCommitSupport(repoPath: string): Promise<PinnedCommitSupport> {
  const execution = {
    version: PINNED_COMMIT_SUPPORT_VERSION,
    supported: false,
    reason:
      "Starting an implementation worktree from a pinned commit is not supported by this Runner yet.",
  };
  try {
    const result = await runHardenedGit(repoPath, ["rev-parse", "--git-dir"]);
    if (result.code === 0) {
      return {
        version: PINNED_COMMIT_SUPPORT_VERSION,
        preflight: { version: PINNED_COMMIT_SUPPORT_VERSION, supported: true },
        execution,
      };
    }
    return {
      version: PINNED_COMMIT_SUPPORT_VERSION,
      preflight: {
        version: PINNED_COMMIT_SUPPORT_VERSION,
        supported: false,
        reason: clampReason(
          `This checkout is not a readable Git work tree: ${result.stderr.trim() || `git exited ${String(result.code)}`}.`,
          "This checkout is not a readable Git work tree.",
        ),
      },
      execution,
    };
  } catch (error) {
    return {
      version: PINNED_COMMIT_SUPPORT_VERSION,
      preflight: {
        version: PINNED_COMMIT_SUPPORT_VERSION,
        supported: false,
        reason: clampReason(
          `Git is not available to this Runner: ${error instanceof Error ? error.message : String(error)}.`,
          "Git is not available to this Runner.",
        ),
      },
      execution,
    };
  }
}

/** Attach freshly detected pinned-commit support to the published catalog. */
export function withPinnedCommitSupport(
  catalog: HarnessCatalog,
  support: PinnedCommitSupport,
): HarnessCatalog {
  return {
    ...catalog,
    pinnedCommitSupport: support,
  };
}
