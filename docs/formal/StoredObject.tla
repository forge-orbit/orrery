------------------------- MODULE StoredObject -------------------------
(***************************************************************************)
(* Explicit stored-object (blob) lifecycle. A row is reserved before the   *)
(* upload, activated only while still pending, and soft-deleted before the *)
(* blob is removed. The claim-first rule is the reason `Activate` is not   *)
(* enabled from `deleted`.                                                 *)
(***************************************************************************)
EXTENDS Integers

VARIABLES
  objectState, \* "pending" | "active" | "deleted" | "reclaimed"
  blob,        \* "none" | "present" | "gone"
  owner        \* "none" | "bound"

vars == <<objectState, blob, owner>>

Init ==
  /\ objectState = "pending"
  /\ blob = "none"
  /\ owner = "none"

Write ==
  /\ objectState = "pending"
  /\ blob = "none"
  /\ blob' = "present"
  /\ UNCHANGED <<objectState, owner>>

Activate ==
  /\ objectState = "pending"
  /\ blob = "present"
  /\ objectState' = "active"
  /\ owner' = "bound"
  /\ UNCHANGED blob

Abandon ==
  /\ objectState = "pending"
  /\ objectState' = "deleted"
  /\ UNCHANGED <<blob, owner>>

DeleteActive ==
  /\ objectState = "active"
  /\ owner = "bound"
  /\ objectState' = "deleted"
  /\ owner' = "none"
  /\ UNCHANGED blob

Discard ==
  /\ objectState = "deleted"
  /\ objectState' = "reclaimed"
  /\ blob' = "gone"
  /\ UNCHANGED owner

Done ==
  /\ objectState = "reclaimed"
  /\ UNCHANGED vars

Next ==
  \/ Write \/ Activate \/ Abandon \/ DeleteActive \/ Discard \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ objectState \in {"pending", "active", "deleted", "reclaimed"}
  /\ blob \in {"none", "present", "gone"}
  /\ owner \in {"none", "bound"}

ActiveHasBlob ==
  (objectState = "active") => (blob = "present" /\ owner = "bound")

BoundOwnerIsActive ==
  (owner = "bound") => (objectState = "active")

ReclaimedHasNoBlob ==
  (objectState = "reclaimed") => (blob = "gone")

=============================================================================
