----------------------------- MODULE RunLifecycle -----------------------------
(***************************************************************************)
(* Formal TLA+ specification of Orrery's Run and RunChild state machines   *)
(* (#34): active <-> ended transitions guarded by endedReason (a heartbeat *)
(* revives only a stale-expired run, never a reported end; a fresh          *)
(* run_started revives either), endedAt/endedReason consistency, model     *)
(* change history monotonicity, and child linkage without self-loops.      *)
(* An explicit run end and stale expiry both settle active children, and   *)
(* an ended parent never holds an active child.                            *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANTS Models

VARIABLES
  runStatus,      \* "none" | "active" | "ended"
  runEndedAt,     \* BOOLEAN (TRUE iff endedAt is non-null)
  runEndedReason, \* "none" | "reported" | "stale"
  runModel,       \* "none" \cup Models
  modelChanges,   \* 0..3
  childStatus,    \* "none" | "active" | "ended"
  childEndedAt    \* BOOLEAN

vars == <<runStatus, runEndedAt, runEndedReason, runModel, modelChanges, childStatus, childEndedAt>>

NextRunStatus(cur, ev, reason) ==
  IF ev = "run_ended" THEN "ended"
  ELSE IF ev = "run_started" /\ cur = "ended" THEN "active"
  ELSE IF ev = "run_heartbeat" /\ cur = "ended" /\ reason = "stale" THEN "active"
  ELSE IF cur = "none" THEN "active"
  ELSE cur

Init ==
  /\ runStatus = "none"
  /\ runEndedAt = FALSE
  /\ runEndedReason = "none"
  /\ runModel = "none"
  /\ modelChanges = 0
  /\ childStatus = "none"
  /\ childEndedAt = FALSE

ReportRun(ev, m) ==
  /\ ev \in {"run_started", "run_heartbeat", "run_ended"}
  /\ m \in ({"none"} \cup Models)
  /\ LET inserted == (runStatus = "none")
         baseStatus == IF inserted THEN "active" ELSE runStatus
         baseReason == IF inserted THEN "none" ELSE runEndedReason
         nextS == NextRunStatus(baseStatus, ev, baseReason)
         nextReason == IF nextS = "ended"
                         THEN (IF ev = "run_ended" THEN "reported" ELSE baseReason)
                         ELSE "none"
         changed == (~inserted /\ m /= "none" /\ m /= runModel)
         nextChild == IF ev = "run_ended" /\ childStatus = "active"
                        THEN "ended"
                        ELSE childStatus
     IN
       /\ (~changed \/ modelChanges < 3)
       /\ runStatus' = nextS
       /\ runEndedAt' = (nextS = "ended")
       /\ runEndedReason' = nextReason
       /\ runModel' = IF inserted THEN m ELSE IF changed THEN m ELSE runModel
       /\ modelChanges' = IF changed THEN modelChanges + 1 ELSE modelChanges
       /\ childStatus' = nextChild
       /\ childEndedAt' = (nextChild = "ended")

ExpireStale ==
  /\ runStatus = "active"
  /\ runStatus' = "ended"
  /\ runEndedAt' = TRUE
  /\ runEndedReason' = "stale"
  /\ childStatus' = IF childStatus = "active" THEN "ended" ELSE childStatus
  /\ childEndedAt' = (IF childStatus = "active" THEN TRUE ELSE childEndedAt)
  /\ UNCHANGED <<runModel, modelChanges>>

ReportChild(ev) ==
  /\ runStatus /= "none"
  /\ ev \in {"child_started", "child_ended"}
  /\ LET nextC == IF runStatus = "ended" THEN "ended"
                  ELSE IF ev = "child_ended" THEN "ended"
                  ELSE "active"
     IN
       /\ childStatus' = nextC
       /\ childEndedAt' = (nextC = "ended")
  /\ UNCHANGED <<runStatus, runEndedAt, runEndedReason, runModel, modelChanges>>

Next ==
  \/ \E ev \in {"run_started", "run_heartbeat", "run_ended"}, m \in ({"none"} \cup Models):
       ReportRun(ev, m)
  \/ ExpireStale
  \/ \E ev \in {"child_started", "child_ended"}:
       ReportChild(ev)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ runStatus \in {"none", "active", "ended"}
  /\ runEndedAt \in BOOLEAN
  /\ runEndedReason \in {"none", "reported", "stale"}
  /\ runModel \in ({"none"} \cup Models)
  /\ modelChanges \in 0..3
  /\ childStatus \in {"none", "active", "ended"}
  /\ childEndedAt \in BOOLEAN

RunEndedAtMatchesStatus ==
  runEndedAt <=> (runStatus = "ended")

EndedReasonMatchesStatus ==
  (runEndedReason /= "none") <=> (runStatus = "ended")

ChildEndedAtMatchesStatus ==
  childEndedAt <=> (childStatus = "ended")

KnownModelNeverErased ==
  (modelChanges > 0) => (runModel /= "none")

EndedParentHasNoActiveChild ==
  (runStatus = "ended") => (childStatus /= "active")

=============================================================================
