------------------------- MODULE IssueLifecycle -------------------------
(***************************************************************************)
(* Explicit issue lifecycle: the six workflow states, derived needs_input, *)
(* work-session claim/release/expiry/pause/completion, and the soft-delete *)
(* Trash lifecycle. Manual status edits are modelled as the meaningful     *)
(* moves (refine, send back, accept, cancel, reopen), not as every         *)
(* pair the editor happens to accept.                                      *)
(***************************************************************************)
EXTENDS Integers, FiniteSets

Terminal == {"done", "cancelled"}

VARIABLES
  issueStatus,   \* "backlog" | "todo" | "in_progress" | "review" | "done" | "cancelled"
  needsInput,    \* BOOLEAN: an open or paused question exists
  session,       \* "none" | "live"
  trashed,       \* BOOLEAN
  purged,        \* BOOLEAN
  closedAt       \* BOOLEAN: closed_at is non-null

vars == <<issueStatus, needsInput, session, trashed, purged, closedAt>>

Init ==
  /\ issueStatus \in {"todo", "backlog"}
  /\ needsInput = FALSE
  /\ session = "none"
  /\ trashed = FALSE
  /\ purged = FALSE
  /\ closedAt = FALSE

Refine ==
  /\ issueStatus = "backlog"
  /\ ~trashed /\ ~purged
  /\ issueStatus' = "todo"
  /\ UNCHANGED <<needsInput, session, trashed, purged, closedAt>>

Claim ==
  /\ ~trashed /\ ~purged
  /\ issueStatus = "todo"
  /\ ~needsInput
  /\ session = "none"
  /\ issueStatus' = "in_progress"
  /\ session' = "live"
  /\ UNCHANGED <<needsInput, trashed, purged, closedAt>>

Release ==
  /\ issueStatus = "in_progress"
  /\ session = "live"
  /\ issueStatus' = "todo"
  /\ session' = "none"
  /\ UNCHANGED <<needsInput, trashed, purged, closedAt>>

Expire ==
  /\ issueStatus = "in_progress"
  /\ session = "live"
  /\ issueStatus' = "todo"
  /\ session' = "none"
  /\ UNCHANGED <<needsInput, trashed, purged, closedAt>>

Ask ==
  /\ issueStatus = "in_progress"
  /\ session = "live"
  /\ ~needsInput
  /\ needsInput' = TRUE
  /\ UNCHANGED <<issueStatus, session, trashed, purged, closedAt>>

Pause ==
  /\ issueStatus = "in_progress"
  /\ session = "live"
  /\ needsInput
  /\ issueStatus' = "todo"
  /\ session' = "none"
  /\ UNCHANGED <<needsInput, trashed, purged, closedAt>>

Answer ==
  /\ needsInput
  /\ ~trashed /\ ~purged
  /\ needsInput' = FALSE
  /\ UNCHANGED <<issueStatus, session, trashed, purged, closedAt>>

CompleteReview ==
  /\ issueStatus = "in_progress"
  /\ session = "live"
  /\ ~needsInput
  /\ issueStatus' = "review"
  /\ session' = "none"
  /\ UNCHANGED <<needsInput, trashed, purged, closedAt>>

CompleteDone ==
  /\ issueStatus = "in_progress"
  /\ session = "live"
  /\ ~needsInput
  /\ issueStatus' = "done"
  /\ session' = "none"
  /\ closedAt' = TRUE
  /\ UNCHANGED <<needsInput, trashed, purged>>

SendBack ==
  /\ issueStatus = "review"
  /\ ~trashed /\ ~purged
  /\ issueStatus' = "todo"
  /\ UNCHANGED <<needsInput, session, trashed, purged, closedAt>>

AcceptReview ==
  /\ issueStatus = "review"
  /\ ~trashed /\ ~purged
  /\ issueStatus' = "done"
  /\ closedAt' = TRUE
  /\ UNCHANGED <<needsInput, session, trashed, purged>>

Cancel ==
  /\ issueStatus \in {"backlog", "todo", "review"}
  /\ ~needsInput
  /\ ~trashed /\ ~purged
  /\ issueStatus' = "cancelled"
  /\ closedAt' = TRUE
  /\ UNCHANGED <<needsInput, session, trashed, purged>>

CancelActive ==
  /\ issueStatus = "in_progress"
  /\ session = "live"
  /\ ~needsInput
  /\ issueStatus' = "cancelled"
  /\ session' = "none"
  /\ closedAt' = TRUE
  /\ UNCHANGED <<needsInput, trashed, purged>>

Reopen ==
  /\ issueStatus \in Terminal
  /\ ~trashed /\ ~purged
  /\ issueStatus' = "todo"
  /\ closedAt' = FALSE
  /\ UNCHANGED <<needsInput, session, trashed, purged>>

Trash ==
  /\ ~trashed /\ ~purged
  /\ session = "none"
  /\ trashed' = TRUE
  /\ UNCHANGED <<issueStatus, needsInput, session, purged, closedAt>>

Restore ==
  /\ trashed /\ ~purged
  /\ trashed' = FALSE
  /\ UNCHANGED <<issueStatus, needsInput, session, purged, closedAt>>

Purge ==
  /\ trashed /\ ~purged
  /\ purged' = TRUE
  /\ needsInput' = FALSE
  /\ UNCHANGED <<issueStatus, session, trashed, closedAt>>

Done ==
  /\ purged
  /\ UNCHANGED vars

Next ==
  \/ Refine \/ Claim \/ Release \/ Expire \/ Ask \/ Pause \/ Answer
  \/ CompleteReview \/ CompleteDone \/ SendBack \/ AcceptReview
  \/ Cancel \/ CancelActive \/ Reopen
  \/ Trash \/ Restore \/ Purge \/ Done

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
TypeOK ==
  /\ issueStatus \in {"backlog", "todo", "in_progress", "review", "done", "cancelled"}
  /\ needsInput \in BOOLEAN
  /\ session \in {"none", "live"}
  /\ trashed \in BOOLEAN
  /\ purged \in BOOLEAN
  /\ closedAt \in BOOLEAN

ClosedAtMatchesStatus ==
  closedAt <=> (issueStatus \in Terminal)

NeedsInputOnlyTodoOrInProgress ==
  needsInput => (issueStatus \in {"todo", "in_progress"})

NeedsInputInProgressRequiresLiveSession ==
  (needsInput /\ issueStatus = "in_progress") => (session = "live")

LiveSessionOnlyInProgress ==
  (session = "live") => (issueStatus = "in_progress")

TrashedHasNoLiveSession ==
  trashed => (session = "none")

PurgedOnlyAfterTrash ==
  purged => trashed

PurgedHasNoNeedsInput ==
  purged => ~needsInput

=============================================================================
