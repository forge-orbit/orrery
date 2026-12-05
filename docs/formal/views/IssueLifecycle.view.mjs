export const title = "Issue lifecycle";

export const state = (v) => {
  const workflow = (() => {
    if (v.issueStatus === "in_progress") return "In progress";
    if (v.needsInput) return "Waiting for a Human";
    return {
      backlog: "Backlog",
      todo: "Ready",
      review: "In review",
      done: "Done",
      cancelled: "Cancelled",
    }[v.issueStatus];
  })();
  const trash = v.purged ? "Purged" : v.trashed ? "In Trash" : "Live";
  return { Workflow: workflow, Trash: trash };
};

export const step = (action) => {
  const labels = {
    Refine: "you refine it into Ready",
    Claim: "an agent claims it [while Ready]",
    Release: "the agent releases the claim",
    Expire: "the five-minute lease expires",
    Ask: "an agent asks a Human a question",
    Pause: "the question reaches the one-hour deadline",
    Answer: "a Human answers the question",
    CompleteReview: "the agent completes it for review",
    CompleteDone: "the agent completes it as done",
    SendBack: "you send it back for rework",
    AcceptReview: "you accept the review",
    Cancel: "you cancel it",
    CancelActive: "you cancel it during work",
    Reopen: "you reopen it",
    Trash: "you move it to Trash [with no live claim]",
    Restore: "you restore it from Trash",
    Purge: "the 30-day Trash window ends",
    Done: "the Trash window ends (final)",
  };
  return labels[action] ?? action;
};
