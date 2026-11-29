export const title = "Runner dispatch";

export const state = (v) => ({
  Dispatch: {
    pending: "Pending",
    active: "Running",
    uncertain: "Uncertain",
    ended: "Ended",
  }[v.dispatchState],
  Token: { none: "No token", active: "Token active", revoked: "Token revoked" }[v.token],
});

export const step = (action) => {
  const labels = {
    Accept: "the Runner accepts it",
    Disconnect: "the heartbeat misses the window",
    Reconnect: "the Runner reconnects with the live claim",
    CancelPending: "you cancel before it starts",
    CancelActive: "you stop the running work",
    ResolveUncertain: "a Human resolves the uncertain attempt",
    Done: "the attempt is closed (final)",
  };
  return labels[action] ?? action;
};
