------------------------- MODULE AccountAccess -------------------------
(***************************************************************************)
(* Explicit account, shared-workspace membership, browser-session and      *)
(* password-reset-token lifecycles. Deactivation signs the person out and  *)
(* suspends shared access; reactivation restores sign-in but not shared    *)
(* access, which needs a fresh invitation.                                 *)
(***************************************************************************)
EXTENDS Integers

VARIABLES
  account,     \* "active" | "deactivated"
  membership,  \* "none" | "active" | "suspended" | "removed"
  session,     \* "none" | "active"
  token        \* "none" | "pending" | "used" | "expired"

vars == <<account, membership, session, token>>

Init ==
  /\ account = "active"
  /\ membership = "active"
  /\ session = "none"
  /\ token = "none"

Login ==
  /\ account = "active"
  /\ session = "none"
  /\ session' = "active"
  /\ UNCHANGED <<account, membership, token>>

Logout ==
  /\ session = "active"
  /\ session' = "none"
  /\ UNCHANGED <<account, membership, token>>

Deactivate ==
  /\ account = "active"
  /\ account' = "deactivated"
  /\ session' = "none"
  /\ membership' = IF membership = "active" THEN "suspended" ELSE membership
  /\ token' = IF token = "pending" THEN "used" ELSE token

Reactivate ==
  /\ account = "deactivated"
  /\ account' = "active"
  /\ UNCHANGED <<membership, session, token>>

AcceptInvite ==
  /\ account = "active"
  /\ membership \in {"none", "suspended"}
  /\ membership' = "active"
  /\ UNCHANGED <<account, session, token>>

RemoveMember ==
  /\ membership = "active"
  /\ membership' = "removed"
  /\ UNCHANGED <<account, session, token>>

RequestReset ==
  /\ account = "active"
  /\ token \in {"none", "used", "expired"}
  /\ token' = "pending"
  /\ UNCHANGED <<account, membership, session>>

RedeemReset ==
  /\ account = "active"
  /\ token = "pending"
  /\ token' = "used"
  /\ session' = "none"
  /\ UNCHANGED <<account, membership>>

ExpireToken ==
  /\ token = "pending"
  /\ token' = "expired"
  /\ UNCHANGED <<account, membership, session>>

Next ==
  \/ Login \/ Logout \/ Deactivate \/ Reactivate
  \/ AcceptInvite \/ RemoveMember
  \/ RequestReset \/ RedeemReset \/ ExpireToken

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ account \in {"active", "deactivated"}
  /\ membership \in {"none", "active", "suspended", "removed"}
  /\ session \in {"none", "active"}
  /\ token \in {"none", "pending", "used", "expired"}

DeactivatedHasNoSession ==
  (account = "deactivated") => (session = "none")

DeactivatedHasNoActiveMembership ==
  (account = "deactivated") => (membership /= "active")

ActiveMembershipRequiresActiveAccount ==
  (membership = "active") => (account = "active")

SessionRequiresActiveAccount ==
  (session = "active") => (account = "active")

DeactivatedHasNoPendingResetToken ==
  (account = "deactivated") => (token /= "pending")

\* Removed is terminal in this model: no action leads out of it (the code
\* deletes the membership row, so rejoining is a fresh row, not this slot).

=============================================================================
