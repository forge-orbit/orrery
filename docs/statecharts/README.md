# Orrery state machines

Generated from the explicit state-machine definitions in the server by
`pnpm statecharts`. Do not edit by hand.

The [verified charts](./verified/README.md) are checked by TLC from the TLA+
specs in [docs/formal](../formal) and show the core lifecycles in more detail.

## AgentKey

```mermaid
stateDiagram-v2
  title AgentKey
  [*] --> active
  active --> expired
  active --> revoked
  expired --> revoked
  revoked --> [*]
```

## Question

```mermaid
stateDiagram-v2
  title Question
  [*] --> open
  open --> answered
  open --> paused
  open --> fallback_used
  paused --> answered
  answered --> [*]
  fallback_used --> [*]
```

## Invitation

```mermaid
stateDiagram-v2
  title Invitation
  [*] --> pending
  pending --> accepted
  pending --> declined
  pending --> expired
  pending --> revoked
  accepted --> [*]
  declined --> [*]
  expired --> [*]
  revoked --> [*]
```

## InvitationDelivery

```mermaid
stateDiagram-v2
  title InvitationDelivery
  [*] --> unknown
  unknown --> sent
  unknown --> failed
  sent --> [*]
  failed --> [*]
```

## IssueWork

```mermaid
stateDiagram-v2
  title IssueWork
  [*] --> todo
  todo --> in_progress
  in_progress --> todo
  in_progress --> review
  in_progress --> done
  review --> [*]
  done --> [*]
```

## Trash

```mermaid
stateDiagram-v2
  title Trash lifecycle
  [*] --> live
  live --> trashed
  trashed --> live
  trashed --> purged
  purged --> [*]
  live: Live
  trashed: In Trash
  purged: Purged
```

## RunnerDispatch

```mermaid
stateDiagram-v2
  title Runner dispatch
  [*] --> pending
  pending --> active
  pending --> ended
  active --> uncertain
  active --> ended
  uncertain --> active
  uncertain --> ended
  ended --> [*]
  pending: Pending
  active: Running
  uncertain: Uncertain (needs a Human)
  ended: Ended
```

## RunnerDeviceCode

```mermaid
stateDiagram-v2
  title Runner device code
  [*] --> pending
  pending --> approved
  pending --> expired
  approved --> used
  approved --> expired
  used --> [*]
  expired --> [*]
  pending: Pending
  approved: Approved
  used: Used
  expired: Expired
```

## Run

```mermaid
stateDiagram-v2
  title Run
  [*] --> active
  active --> active
  active --> ended
  ended --> active
  ended --> ended
```

## TransferAuthorization

```mermaid
stateDiagram-v2
  title TransferAuthorization
  [*] --> pending
  pending --> accepted
  pending --> revoked
  pending --> expired
  accepted --> [*]
  revoked --> [*]
  expired --> [*]
```

## WebhookDelivery

```mermaid
stateDiagram-v2
  title Webhook delivery
  [*] --> pending
  pending --> delivering
  pending --> failed
  delivering --> pending
  delivering --> delivered
  delivering --> failed
  delivered --> [*]
  failed --> [*]
  pending: Pending
  delivering: Delivering
  delivered: Delivered
  failed: Failed
```

## WorkSession

```mermaid
stateDiagram-v2
  title WorkSession
  [*] --> active
  active --> active
  active --> completed
  active --> released
  active --> expired
  completed --> [*]
  released --> [*]
  expired --> [*]
```

## StoredObject

```mermaid
stateDiagram-v2
  title Stored object
  [*] --> pending
  pending --> active
  pending --> deleted
  active --> deleted
  deleted --> [*]
  pending: Reserved
  active: Live
  deleted: Deleted
```
