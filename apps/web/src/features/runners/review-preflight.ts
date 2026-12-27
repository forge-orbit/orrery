import type {
  ReviewPreflight,
  ReviewPreflightFile,
  ReviewPreflightStateResponse,
} from "@orrery/contract";

export type ReviewPreflightTone = "green" | "orange" | "red" | "gray";

export interface ReviewPreflightSummary {
  label: string;
  tone: ReviewPreflightTone;
  title: string;
  description: string;
}

export const shortPreflightCommit = (commit: string): string => commit.slice(0, 7);

const FILE_STATUS_LABEL: Record<ReviewPreflightFile["status"], string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  copied: "C",
  type_changed: "T",
};

export function summarizeReviewPreflight(preflight: ReviewPreflight): ReviewPreflightSummary {
  if (preflight.state === "pending") {
    return {
      label: "Pending",
      tone: "orange",
      title: "Resolving the comparison",
      description: `${preflight.runnerDisplayName ?? "The Runner"} is resolving ${preflight.baseInput} and ${preflight.headInput} in its own checkout. This stays pending until the Runner reports the exact pair.`,
    };
  }
  if (preflight.state === "failed") {
    return {
      label: "Not resolved",
      tone: "red",
      title: "Comparison unavailable",
      description:
        preflight.failureMessage ??
        "The Runner could not resolve the selected revisions. Choose two explicit local branch names or full commit ids.",
    };
  }
  const confirmation = preflight.confirmation;
  return {
    label: confirmation === null ? "Resolved" : "Confirmed",
    tone: "green",
    title: confirmation === null ? "Comparison resolved" : "Comparison confirmed",
    description:
      confirmation === null
        ? `The Runner resolved ${shortPreflightCommit(preflight.baseCommit ?? "")} to ${shortPreflightCommit(preflight.headCommit ?? "")}. Confirm this exact pair to use it for a review attempt.`
        : "This exact pair, Runner, Review visit and requirements revision are confirmed for a review attempt.",
  };
}

export function reviewPreflightSummaryLine(preflight: ReviewPreflight): string {
  if (preflight.fileCount === null) return "";
  const fileWord = preflight.fileCount === 1 ? "file" : "files";
  const additions = preflight.additions ?? 0;
  const deletions = preflight.deletions ?? 0;
  return `${preflight.fileCount} changed ${fileWord} · +${additions} −${deletions}`;
}

export function reviewPreflightFileLine(file: ReviewPreflightFile): string {
  const path = file.previousPath === undefined ? file.path : `${file.previousPath} → ${file.path}`;
  const stat = file.binary ? "binary" : `+${file.additions} −${file.deletions}`;
  return `${FILE_STATUS_LABEL[file.status]} ${path} ${stat}`;
}

export function reviewPreflightVisibleFiles(
  files: readonly ReviewPreflightFile[],
  limit = 6,
): { visible: ReviewPreflightFile[]; remaining: number } {
  return {
    visible: files.slice(0, limit),
    remaining: Math.max(0, files.length - limit),
  };
}

export function reviewPreflightTruncationNote(preflight: ReviewPreflight): string | null {
  if (!preflight.filesTruncated) return null;
  const shown = preflight.files.length;
  const total = preflight.fileCount ?? shown;
  return `Showing the first ${shown} of ${total} changed files.`;
}

export function reviewPreflightPairLine(preflight: ReviewPreflight): string {
  if (preflight.baseCommit !== null && preflight.headCommit !== null) {
    return `${preflight.baseCommit}..${preflight.headCommit}`;
  }
  return `${preflight.baseInput} → ${preflight.headInput}`;
}

export function reviewPreflightSourceLabel(preflight: ReviewPreflight): string {
  return preflight.source === "handoff" ? "Captured handoff" : "Selected revisions";
}

/**
 * A preview binds its Review visit identity and its own requirements revision;
 * a later requirements edit leaves the visit open but makes this preview
 * obsolete. A fresh preview in the same visit binds the new latest revision.
 */
export function reviewPreflightIsCurrent(
  preflight: Pick<ReviewPreflight, "requirementsRevisionId" | "reviewVisitId">,
  state: Pick<ReviewPreflightStateResponse, "openVisit">,
): boolean {
  return (
    state.openVisit !== null &&
    preflight.reviewVisitId === state.openVisit.id &&
    state.openVisit.currentRequirementsRevisionId === preflight.requirementsRevisionId
  );
}
