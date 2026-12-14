---
status: accepted
---

# Hard-delete shared workspaces immediately rather than using Trash

Issues, knowledge entries, and projects use a 30-day **Trash** and in-place tombstone scrubbing model ([ADR-0006](0006-soft-delete-and-tombstone-scrubbing.md)) because each lives inside a parent container (a project or workspace) that hosts a Trash view and preserves audit history for that container. **Shared workspaces** have no parent container where a Workspace Trash UI could live, and introducing a "trashed workspace" state would complicate every authentication, membership, ownership-recovery, and project query across the installation.

Deleting a shared workspace (`DELETE /api/workspaces/{workspaceId}`, returning `204 No Content`) is therefore an **immediate, permanent hard delete** gated in the web UI by a typed exact workspace-name confirmation dialog inside the workspace Settings tab's Danger Zone (#187). **Personal workspaces** can never be deleted; they follow the account deactivation lifecycle only and answer `404` (`workspace_not_found`) on `DELETE`, consistent with `POST /api/workspaces/{workspaceId}/leave` and workspace non-enumeration.

Deletion authority is restricted to any single active **Workspace owner** authenticated through a human browser session:

- Unauthenticated callers and **Agents** (bearer API keys or dispatch tokens) are rejected with `401` (`not_signed_in`), and no MCP tool is exposed.
- Non-owner **Members** (including delegated permission managers) are rejected with `403` (`not_workspace_owner`).
- Non-members (including **System administrators** who do not own the workspace), unknown workspace IDs, and personal workspaces receive `404` (`workspace_not_found`).
- A sole owner may delete the workspace; last-owner protections apply to leaving or removing members, not retiring the entire workspace.

Deletion is blocked with `409` (`workspace_has_active_work`) while any project in the workspace has a live active **Work session** (`status = 'active'` and `lease_expires_at > now()`) or any non-ended **Dispatch** (`state IN ('pending', 'active', 'uncertain')` and `ended_at IS NULL`). Idle **Runs** (with no active work session), expired leases, ended dispatches, and idle **Runners** do not block deletion; they are removed with the workspace while owning humans' **Agent** identities, **Runner hosts**, personal workspaces, and other shared workspace memberships remain intact.

Deletion runs in one database transaction following Orrery's global lock order (`lock_workspace_ownership_writes()` → `workspaces` / `workspace_ownership_guards` → `workspace_memberships` → `webhooks` → `projects` → `project_transfer_authorizations` → `issues` (including external issues referenced by historical sessions in this workspace) → `knowledge_entries` → `runners` → `runner_dispatches` → `work_sessions` → `attachments` → `stored_objects`) to prevent deadlocks and TOCTOU races with concurrent claims, webhook updates, dispatches, trash purges, membership changes, or project transfers. All workspace-scoped rows (including active, trashed, and purged projects, cross-workspace `project_transfer_authorizations` referencing the workspace as source or destination, pending workspace invitations, workspace-scoped API keys, webhooks, deliveries, notifications, and activity) are removed in foreign-key dependency order without sending email notifications. Any `stored_objects` rows referenced by deleted attachments or session streams are marked `status = 'deleted'` (`deleted_at = now()`) inside the same transaction so the existing object-storage sweeper reclaims the underlying blobs reliably.
