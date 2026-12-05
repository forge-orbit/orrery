------------------------- MODULE WebhookDelivery -------------------------
(***************************************************************************)
(* Explicit webhook delivery lifecycle: pending waits for the next attempt, *)
(* delivering holds a two-minute lease, a retryable failure returns to      *)
(* pending, and an exhausted or terminal failure ends in failed. Every      *)
(* claim that posts counts as an attempt (MAX_DELIVERY_ATTEMPTS = 5 in the   *)
(* code), including reclaiming a stale delivering lease whose worker died    *)
(* before finalizing; reclaiming at the cap fails without posting.           *)
(***************************************************************************)
EXTENDS Integers

VARIABLES
  state,      \* "pending" | "delivering" | "delivered" | "failed"
  attempts,   \* 0..5 (MAX_DELIVERY_ATTEMPTS)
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
  /\ attempts < 5
  /\ state' = "pending"
  /\ UNCHANGED <<attempts, deliveredAt>>

Deliver ==
  /\ state = "delivering"
  /\ state' = "delivered"
  /\ deliveredAt' = TRUE
  /\ UNCHANGED attempts

Fail ==
  /\ state = "delivering"
  /\ attempts >= 5
  /\ state' = "failed"
  /\ UNCHANGED <<attempts, deliveredAt>>

Reclaim ==
  /\ state = "delivering"
  /\ attempts < 5
  /\ attempts' = attempts + 1
  /\ UNCHANGED <<state, deliveredAt>>

ReclaimFail ==
  /\ state = "delivering"
  /\ attempts >= 5
  /\ state' = "failed"
  /\ UNCHANGED <<attempts, deliveredAt>>

TerminalFail ==
  /\ state = "pending"
  /\ state' = "failed"
  /\ UNCHANGED <<attempts, deliveredAt>>

Done ==
  /\ state \in {"delivered", "failed"}
  /\ UNCHANGED vars

Next == Claim \/ Retry \/ Deliver \/ Fail \/ Reclaim \/ ReclaimFail \/ TerminalFail \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ state \in {"pending", "delivering", "delivered", "failed"}
  /\ attempts \in 0..5
  /\ deliveredAt \in BOOLEAN

DeliveredAtMatchesState ==
  deliveredAt <=> (state = "delivered")

RetriesBounded ==
  attempts <= 5

FailedIsNotDelivered ==
  (state = "failed") => ~deliveredAt

=============================================================================
