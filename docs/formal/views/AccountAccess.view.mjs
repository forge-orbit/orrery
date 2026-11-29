export const title = "Account and access";

export const state = (v) => ({
  Account: v.account === "active" ? "Active" : "Deactivated",
  Membership: {
    none: "No membership",
    active: "Member",
    suspended: "Suspended",
    removed: "Removed",
  }[v.membership],
  Session: v.session === "active" ? "Signed in" : "Signed out",
  "Reset token": { none: "None", pending: "Pending", used: "Used", expired: "Expired" }[v.token],
});

export const step = (action) => {
  const labels = {
    Login: "the person signs in",
    Logout: "the person signs out",
    Deactivate: "an administrator deactivates the account",
    Reactivate: "an administrator reactivates the account",
    AcceptInvite: "the person accepts an invitation",
    RemoveMember: "the person leaves or is removed",
    RequestReset: "the person requests a password reset",
    RedeemReset: "the reset link is used",
    ExpireToken: "the reset link expires",
  };
  return labels[action] ?? action;
};
