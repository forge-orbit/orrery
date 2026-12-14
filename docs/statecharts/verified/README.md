# Verified statecharts

Each chart below was checked by TLC from the TLA+ spec beside it in [docs/formal](../../formal) and its projection view in [docs/formal/views](../../formal/views). Run TLC against any `<Name>.tla` / `<Name>.cfg` pair to verify its invariants.

## Issue lifecycle

```mermaid
---
title: "Issue lifecycle"
---
stateDiagram-v2
  direction LR
  state "At the same time" as all {
    state "Workflow" as r0 {
      s0: Backlog
      s1: Ready
      s2: In progress
      s3: Cancelled
      s4: In review
      s5: Done
      s6: Waiting for a Human
      [*] --> s0
      [*] --> s1
      s0 --> s1: you refine it into Ready [when Live]
      s0 --> s3: you cancel it [when Live]
      s1 --> s2: an agent claims it [while Ready]
      s1 --> s3: you cancel it [when Live]
      s2 --> s1: the five-minute lease expires or the agent releases the claim
      s2 --> s3: you cancel it during work
      s2 --> s4: the agent completes it for review
      s2 --> s5: the agent completes it as done
      s3 --> s1: you reopen it [when Live]
      s2 --> s6: the five-minute lease expires or the question reaches the one-hour deadline or the agent releases the claim
      s4 --> s1: you send it back for rework [when Live]
      s4 --> s3: you cancel it [when Live]
      s4 --> s5: you accept the review [when Live]
      s5 --> s1: you reopen it [when Live]
      s6 --> s1: a Human answers the question [when Live]
      s6 --> s1: the 30-day Trash window ends [when In Trash]
    }
    --
    state "Trash" as r1 {
      s7: Live
      s8: In Trash
      s9: Purged
      [*] --> s7
      s7 --> s8: you move it to Trash [with no live claim]
      s8 --> s7: you restore it from Trash
      s8 --> s9: the 30-day Trash window ends
    }
  }
```

[TLA+ spec](../formal/IssueLifecycle.tla) · [view](../formal/views/IssueLifecycle.view.mjs)

## Runner dispatch

```mermaid
---
title: "Runner dispatch"
---
stateDiagram-v2
  direction LR
  state "At the same time" as all {
    state "Dispatch" as r0 {
      s0: Pending
      s1: Ended
      s2: Running
      s3: Uncertain
      [*] --> s0
      s0 --> s1: you cancel before it starts
      s0 --> s2: the Runner accepts it
      s2 --> s3: the heartbeat misses the window
      s2 --> s1: you stop the running work
      s3 --> s2: the Runner reconnects with the live claim
      s3 --> s1: a Human resolves the uncertain attempt
    }
    --
    state "Token" as r1 {
      s4: No token
      s5: Token active
      s6: Token revoked
      [*] --> s4
      s4 --> s5: the Runner accepts it [when Pending]
      s5 --> s6: you stop the running work [when Running]
      s5 --> s6: a Human resolves the uncertain attempt [when Uncertain]
    }
  }
```

[TLA+ spec](../formal/RunnerDispatch.tla) · [view](../formal/views/RunnerDispatch.view.mjs)

## Stored object (blob)

```mermaid
---
title: "Stored object (blob)"
---
stateDiagram-v2
  s0: Reserved
  s1: Deleted
  s2: Reserved + uploaded
  s3: Live
  s4: Reclaimed
  [*] --> s0
  s0 --> s1: the upload fails or the claim goes stale
  s0 --> s2: the bytes reach object storage
  s1 --> s4: the sweep removes the blob
  s2 --> s3: the owner row commits
  s2 --> s1: the upload fails or the claim goes stale
  s3 --> s1: the owner is replaced or the attachment is reclaimed
```

[TLA+ spec](../formal/StoredObject.tla) · [view](../formal/views/StoredObject.view.mjs)

## Webhook delivery

```mermaid
---
title: "Webhook delivery"
---
stateDiagram-v2
  s0: Pending
  s1: Delivering
  s2: Failed
  s3: Delivered
  [*] --> s0
  s0 --> s1: the drain claims the delivery
  s0 --> s2: the event is out of scope or disabled
  s1 --> s3: the endpoint answers 2xx
  s1 --> s0: the attempt fails and is retried
  s1 --> s2: the last attempt fails or the stale delivery is already exhausted
```

[TLA+ spec](../formal/WebhookDelivery.tla) · [view](../formal/views/WebhookDelivery.view.mjs)

## Account and access

```mermaid
---
title: "Account and access"
---
stateDiagram-v2
  direction LR
  state "At the same time" as all {
    state "Account" as r0 {
      s0: Active
      s1: Deactivated
      [*] --> s0
      s0 --> s1: an administrator deactivates the account
      s1 --> s0: an administrator reactivates the account
    }
    --
    state "Membership" as r1 {
      s2: Member
      s3: Removed
      s4: Suspended
      [*] --> s2
      s2 --> s3: the person leaves or is removed
      s2 --> s4: an administrator deactivates the account
      s4 --> s2: the person accepts an invitation [when Account is Active]
    }
    --
    state "Session" as r2 {
      s5: Signed out
      s6: Signed in
      [*] --> s5
      s5 --> s6: the person signs in [when Account is Active]
      s6 --> s5: the person signs out or an administrator deactivates the account
      s6 --> s5: the reset link is used [when Reset token is Pending]
    }
    --
    state "Reset token" as r3 {
      s7: None
      s8: Pending
      s9: Expired
      s10: Used
      [*] --> s7
      s7 --> s8: the person requests a password reset [when Account is Active]
      s8 --> s9: the reset link expires
      s8 --> s10: the reset link is used or an administrator deactivates the account
      s9 --> s8: the person requests a password reset [when Account is Active]
      s10 --> s8: the person requests a password reset [when Account is Active]
    }
  }
```

[TLA+ spec](../formal/AccountAccess.tla) · [view](../formal/views/AccountAccess.view.mjs)
