export const title = "Webhook delivery";

export const state = (v) =>
  ({ pending: "Pending", delivering: "Delivering", delivered: "Delivered", failed: "Failed" })[
    v.state
  ];

export const step = (action) => {
  const labels = {
    Claim: "the drain claims the delivery",
    Retry: "the attempt fails and is retried",
    Deliver: "the endpoint answers 2xx",
    Fail: "the last attempt fails",
    Reclaim: "the drain reclaims the stale delivery",
    ReclaimFail: "the stale delivery is already exhausted",
    TerminalFail: "the event is out of scope or disabled",
    Done: "the delivery is settled (final)",
  };
  return labels[action] ?? action;
};
