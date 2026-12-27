import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { HistoryEvent } from "@orrery/contract";
import { HumanAvatar } from "../../lib/avatar.tsx";
import { formatFullDateTime, relativeTime } from "../../lib/time.ts";

const labels: Record<string, string> = {
  workspace_created: "created the workspace",
  workspace_renamed: "renamed the workspace",
  member_joined: "joined the workspace",
  owner_appointed: "appointed an owner",
  member_removed: "removed a member",
  owner_removed: "removed an owner",
  member_left: "left the workspace",
  owner_left: "left the workspace as an owner",
  create_projects_granted: "granted Create projects",
  create_projects_revoked: "revoked Create projects",
  invite_members_granted: "granted Invite members",
  invite_members_revoked: "revoked Invite members",
  remove_members_granted: "granted Remove members",
  remove_members_revoked: "revoked Remove members",
  manage_member_permissions_granted: "granted Manage member permissions",
  manage_member_permissions_revoked: "revoked Manage member permissions",
  project_transfer_authorized: "authorized a project transfer out",
  project_transfer_received: "received a transferred project",
  project_transferred_out: "transferred a project out",
  project_access_granted: "granted project access",
  project_access_level_changed: "changed project access",
  project_access_revoked: "revoked project access",
  agent_key_created: "created a credential for",
  agent_key_revoked: "revoked a credential for",
  agent_key_rotated: "rotated a credential for",
  project_created: "created the project",
  project_renamed: "renamed the project",
  project_fallback_policy_changed: "changed the project fallback policy",
  project_deleted: "moved the project to Trash",
  project_restored: "restored the project from Trash",
  project_label_created: "created a project label",
  project_label_edited: "edited a project label",
  project_label_deleted: "deleted a project label",
  issue_created: "opened issue",
  issue_edited: "edited issue",
  issue_commented: "commented on issue",
  issue_review_handoff: "handed issue off for review",
  issue_review_report: "published a review report on issue",
  issue_review_failed: "had a failed review attempt on issue",
  issue_review_cancelled: "cancelled a review attempt on issue",
  issue_review_expired: "had an expired review attempt on issue",
  issue_closed: "closed issue",
  issue_reopened: "reopened issue",
  issue_stop_requested: "asked the agent to stop on issue",
  issue_session_expired: "lost its claim lease on issue",
  issue_dependency_added: "added a blocker to issue",
  issue_dependency_removed: "removed a blocker from issue",
  issue_link_added: "linked on issue",
  issue_link_removed: "unlinked from issue",
  issue_label_added: "labelled issue",
  issue_label_removed: "unlabelled issue",
  issue_parent_changed: "changed the parent of issue",
  issue_question_asked: "asked for input on issue",
  issue_question_answered: "answered a question on issue",
  issue_question_paused: "paused a question on issue",
  issue_question_fallback_used: "used an authorized fallback on issue",
  issue_question_follow_up: "added a follow-up to an authorized fallback on issue",
  issue_fallback_policy_override_changed: "changed the fallback policy override on issue",
  issue_deleted: "moved issue to trash",
  issue_restored: "restored issue from trash",
  knowledge_created: "created knowledge",
  knowledge_edited: "edited knowledge",
  knowledge_deleted: "moved knowledge to trash",
  knowledge_restored: "restored knowledge from trash",
  installation_bootstrap: "bootstrapped the installation",
  installation_invitation_created: "invited",
  installation_invitation_accepted: "accepted an invitation from",
  installation_invitation_declined: "declined an invitation from",
  installation_invitation_expired: "let an invitation expire for",
  installation_invitation_revoked: "revoked an invitation for",
  account_deactivated: "deactivated",
  account_reactivated: "reactivated",
  workspace_ownership_recovered: "recovered workspace ownership for",
};

const kindTokens: Record<
  string,
  { label: string; color: "blue" | "orange" | "green" | "purple" | "gray" }
> = {
  project_activity: { label: "Activity", color: "blue" },
  project_access: { label: "Project access", color: "purple" },
  workspace_access: { label: "Workspace", color: "blue" },
  agent_key: { label: "Agent key", color: "green" },
  installation_access: { label: "Installation", color: "gray" },
  account_status: { label: "Account status", color: "gray" },
};

function kindMeta(kind: string) {
  return kindTokens[kind] ?? { label: kind.replaceAll("_", " "), color: "gray" as const };
}

function describe(event: HistoryEvent): string {
  const label = labels[event.type] ?? event.type.replaceAll("_", " ");
  const level =
    event.level !== null
      ? event.previousLevel === null || event.previousLevel === event.level
        ? ` (${event.level})`
        : ` (${event.previousLevel} to ${event.level})`
      : event.previousLevel !== null
        ? ` (was ${event.previousLevel})`
        : "";
  const target =
    event.subject === null || event.subject.displayName === event.actor.displayName
      ? ""
      : ` ${event.subject.displayName}`;
  return `${event.actor.displayName} ${label}${target}${level}`;
}

export function HistoryList({
  events,
  emptyMessage = "No events recorded yet.",
}: {
  events: HistoryEvent[];
  emptyMessage?: string;
}) {
  if (events.length === 0) {
    return (
      <Stack padding={4} data-direction-panel="">
        <EmptyState title={emptyMessage} headingLevel={2} isCompact />
      </Stack>
    );
  }

  return (
    <Stack data-direction-panel="">
      <Stack paddingInline={4} paddingBlock={3}>
        <Text type="label" color="primary">
          Events · {events.length} total
        </Text>
      </Stack>
      <Divider />
      <Stack role="list" aria-label="History events" data-row-list="">
        {events.map((event) => {
          const description = describe(event);
          const showSummary =
            event.summary !== null &&
            event.type !== "installation_bootstrap" &&
            !description.includes(event.summary);
          const meta = kindMeta(event.kind);

          return (
            <Stack
              key={event.id}
              role="listitem"
              direction="horizontal"
              align="start"
              justify="between"
              gap={3}
              paddingInline={4}
              paddingBlock={3}
              data-row-item=""
              data-wrap-mobile="true"
              data-event-kind={event.kind}
              data-event-type={event.type}
              data-event-id={event.id}
            >
              <Stack direction="horizontal" gap={2} align="start" data-row-body="">
                <HumanAvatar
                  name={event.actor.displayName}
                  avatarUrl={event.actor.avatarUrl}
                  size="sm"
                />
                <Stack gap={0.5} data-row-body="">
                  <Text type="body" size="sm" color="primary" data-event-description={description}>
                    {description}
                  </Text>
                  {showSummary && (
                    <Text type="supporting" size="xsm" color="secondary">
                      “{event.summary}”
                    </Text>
                  )}
                </Stack>
              </Stack>
              <Stack direction="horizontal" gap={2} align="center" wrap="wrap" data-row-actions="">
                <Text type="supporting" size="xsm" color="secondary">
                  {event.scope.name !== null ? `${meta.label} · ${event.scope.name}` : meta.label}
                </Text>
                <Text type="supporting" size="xsm" color="secondary">
                  <time dateTime={event.createdAt} title={formatFullDateTime(event.createdAt)}>
                    {relativeTime(event.createdAt)}
                  </time>
                </Text>
              </Stack>
            </Stack>
          );
        })}
      </Stack>
    </Stack>
  );
}
