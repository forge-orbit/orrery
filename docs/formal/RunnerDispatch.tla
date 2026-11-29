------------------------- MODULE RunnerDispatch -------------------------
(***************************************************************************)
(* Explicit Runner Dispatch lifecycle, with its single-use dispatch token. *)
(* pending -> active -> uncertain -> active is the reconnect path; any open *)
(* attempt may end, and `ended` is absorbing. The token exists only while   *)
(* the attempt is accepted.                                                *)
(***************************************************************************)
EXTENDS Integers

Open == {"pending", "active", "uncertain"}

VARIABLES
  dispatchState, \* "pending" | "active" | "uncertain" | "ended"
  acceptedAt,    \* BOOLEAN
  endedAt,       \* BOOLEAN
  token          \* "none" | "active" | "revoked"

vars == <<dispatchState, acceptedAt, endedAt, token>>

Init ==
  /\ dispatchState = "pending"
  /\ acceptedAt = FALSE
  /\ endedAt = FALSE
  /\ token = "none"

Accept ==
  /\ dispatchState = "pending"
  /\ dispatchState' = "active"
  /\ acceptedAt' = TRUE
  /\ token' = "active"
  /\ UNCHANGED endedAt

Disconnect ==
  /\ dispatchState = "active"
  /\ dispatchState' = "uncertain"
  /\ UNCHANGED <<acceptedAt, endedAt, token>>

Reconnect ==
  /\ dispatchState = "uncertain"
  /\ dispatchState' = "active"
  /\ UNCHANGED <<acceptedAt, endedAt, token>>

CancelPending ==
  /\ dispatchState = "pending"
  /\ dispatchState' = "ended"
  /\ endedAt' = TRUE
  /\ UNCHANGED <<acceptedAt, token>>

CancelActive ==
  /\ dispatchState = "active"
  /\ dispatchState' = "ended"
  /\ endedAt' = TRUE
  /\ token' = "revoked"
  /\ UNCHANGED acceptedAt

ResolveUncertain ==
  /\ dispatchState = "uncertain"
  /\ dispatchState' = "ended"
  /\ endedAt' = TRUE
  /\ token' = "revoked"
  /\ UNCHANGED acceptedAt

Done ==
  /\ dispatchState = "ended"
  /\ UNCHANGED vars

Next ==
  \/ Accept \/ Disconnect \/ Reconnect
  \/ CancelPending \/ CancelActive \/ ResolveUncertain
  \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ dispatchState \in Open \cup {"ended"}
  /\ acceptedAt \in BOOLEAN
  /\ endedAt \in BOOLEAN
  /\ token \in {"none", "active", "revoked"}

EndedAtMatchesState ==
  endedAt <=> (dispatchState = "ended")

AcceptedFieldsMatchState ==
  /\ (dispatchState = "pending") => ~acceptedAt
  /\ (dispatchState \in {"active", "uncertain"}) => acceptedAt

TokenActiveOnlyWhileOpen ==
  (token = "active") => (dispatchState \in {"active", "uncertain"})

OpenHasToken ==
  (dispatchState \in {"active", "uncertain"}) => (token = "active")

PendingHasNoToken ==
  (dispatchState = "pending") => (token = "none")

=============================================================================
