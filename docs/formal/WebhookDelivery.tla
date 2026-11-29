------------------------- MODULE WebhookDelivery -------------------------
(***************************************************************************)
(* Explicit webhook delivery lifecycle: pending waits for the next attempt, *)
(* delivering holds a two-minute lease, a retryable failure returns to      *)
(* pending, and an exhausted or terminal failure ends in failed.           *)
(***************************************************************************)
EXTENDS Integers

VARIABLES
  state,      \* "pending" | "delivering" | "delivered" | "failed"
  attempts,   \* 0..3
  deliveredAt \* BOOLEAN

vars == <<state, attempts, deliveredAt>>

Init ==
  /\ state = "pending"
  /\ attempts = 0
  /\ deliveredAt = FALSE

Claim ==
  /\ state = "pending"
  /\ state' = "delivering"
  /\ attempts' = attempts + 1
  /\ UNCHANGED deliveredAt

Retry ==
  /\ state = "delivering"
  /\ attempts < 3
  /\ state' = "pending"
  /\ UNCHANGED <<attempts, deliveredAt>>

Deliver ==
  /\ state = "delivering"
  /\ state' = "delivered"
  /\ deliveredAt' = TRUE
  /\ UNCHANGED attempts

Fail ==
  /\ state = "delivering"
  /\ attempts >= 3
  /\ state' = "failed"
  /\ UNCHANGED <<attempts, deliveredAt>>

TerminalFail ==
  /\ state = "pending"
  /\ state' = "failed"
  /\ UNCHANGED <<attempts, deliveredAt>>

Done ==
  /\ state \in {"delivered", "failed"}
  /\ UNCHANGED vars

Next == Claim \/ Retry \/ Deliver \/ Fail \/ TerminalFail \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ state \in {"pending", "delivering", "delivered", "failed"}
  /\ attempts \in 0..3
  /\ deliveredAt \in BOOLEAN

DeliveredAtMatchesState ==
  deliveredAt <=> (state = "delivered")

RetriesBounded ==
  attempts <= 3

FailedIsNotDelivered ==
  (state = "failed") => ~deliveredAt

=============================================================================
