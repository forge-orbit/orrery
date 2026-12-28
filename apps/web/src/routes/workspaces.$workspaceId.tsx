import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Divider } from "@astryxdesign/core/Divider";
import { Drawer, DrawerHeader } from "@astryxdesign/core/Drawer";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Layout, LayoutContent } from "@astryxdesign/core/Layout";
import { List, ListItem } from "@astryxdesign/core/List";
import { MoreMenu } from "@astryxdesign/core/MoreMenu";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { Selector } from "@astryxdesign/core/Selector";
import { Stack } from "@astryxdesign/core/Stack";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import {
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import {
  ProjectAccessLevel,
  UpdateWorkspaceRequest,
  workspaceCapabilities,
  type InvitationSummary,
  type UpdateWorkspaceMemberRequest,
  type Workspace,
  type WorkspaceCapability,
  type WorkspaceMember,
} from "@orrery/contract";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Crown, Plus, Trash2, UserPlus } from "lucide-react";
import type { FormEvent } from "react";
import { useRef, useState } from "react";
import { sessionQuery } from "../features/accounts/index.ts";
import { AgentsSection, agentKeysQuery, agentsQuery } from "../features/agents/index.ts";
import { InvitationList } from "../features/invitations/index.ts";
import {
  createProject,
  emptyWorkspaceProjectTrash,
  issuesQuery,
  knowledgeEntriesQuery,
  projectActivityQuery,
  projectLabelsQuery,
  projectQuery,
  projectsQuery,
  purgeProject,
  ResourceLoadError,
  restoreProject,
  workspaceTrashProjectsQuery,
} from "../features/projects/index.ts";
import { workspaceHistoryQuery } from "../features/history/index.ts";
import { inboxQueryKey } from "../features/inbox/index.ts";
import { myWorkQuery } from "../features/my-work/index.ts";
import { notificationsQueryKey } from "../features/notifications/index.ts";
import { RunnersSection } from "../features/runners/index.ts";
import { RunsSection, workspaceRunsQuery } from "../features/runs/index.ts";
import { WebhooksSection, workspaceWebhooksQuery } from "../features/webhooks/index.ts";
import { activeSessionsQuery as workspaceActiveSessionsQuery } from "../features/work-sessions/index.ts";
import {
  appointWorkspaceOwner,
  deleteWorkspace,
  humanSuggestionsQuery,
  inviteWorkspaceMember,
  removeWorkspaceMember,
  resendWorkspaceInvitation,
  revokeWorkspaceInvitation,
  updateWorkspace,
  updateWorkspaceMember,
  workspaceInvitationsQuery,
  workspaceMembersQuery,
  workspaceQuery,
  workspacesQuery,
} from "../features/workspaces/index.ts";
import { ApiProblemError } from "../lib/api.ts";
import { HumanAvatar } from "../lib/avatar.tsx";
import { FeedbackBanner } from "../lib/FeedbackBanner.tsx";
import { TextAreaField, TextField } from "../lib/fields.tsx";
import { OverlayDialog, OverlayDialogActions, PageFrame } from "../lib/index.ts";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";
import { StatusPill } from "../lib/StatusPill.tsx";
import { formatFullDateTime } from "../lib/time.ts";

function formatDeadlineMinutes(minutes: number): string {
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return `${days} ${days === 1 ? "day" : "days"}`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} minutes`;
}

const DEFAULT_HARNESS_OPTIONS = [
  { value: "", label: "No default harness" },
  { value: "claude-code", label: "Claude Code" },
  { value: "codex", label: "Codex" },
  { value: "gemini", label: "Gemini CLI" },
  { value: "opencode", label: "OpenCode" },
  { value: "custom", label: "Custom" },
] as const;

const DEFAULT_EFFORT_OPTIONS = [
  { value: "", label: "No default effort" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
] as const;

const capabilityLabels: Record<WorkspaceCapability, string> = {
  canCreateProjects: "Create projects",
  canInviteMembers: "Invite members",
  canRemoveMembers: "Remove members",
  canManageMemberPermissions: "Manage member permissions",
};

const capabilityDescriptions: Record<WorkspaceCapability, string> = {
  canCreateProjects: "Create new projects inside this workspace.",
  canInviteMembers: "Send and manage invitations to join this workspace.",
  canRemoveMembers: "Remove non-manager members from this workspace.",
  canManageMemberPermissions: "Delegate workspace permissions to other members.",
};

function mayManageMembers(workspace: Workspace): boolean {
  return (
    workspace.kind === "shared" &&
    (workspace.isOwner || workspace.canManageMemberPermissions || workspace.canRemoveMembers)
  );
}

function mayInvite(workspace: Workspace): boolean {
  return workspace.kind === "shared" && (workspace.isOwner || workspace.canInviteMembers);
}

function changeableCapabilities(
  workspace: Workspace,
  member: WorkspaceMember,
  ownEmail: string | undefined,
): readonly WorkspaceCapability[] {
  if (member.isOwner || member.email === ownEmail) return [];
  if (workspace.isOwner) return workspaceCapabilities;
  if (!workspace.canManageMemberPermissions) return [];
  return workspaceCapabilities.filter(
    (capability) => capability !== "canManageMemberPermissions" && workspace[capability],
  );
}

function mayRemove(
  workspace: Workspace,
  member: WorkspaceMember,
  ownEmail: string | undefined,
): boolean {
  if (member.email === ownEmail) return false;
  if (!workspace.isOwner && !workspace.canRemoveMembers) return false;
  return workspace.isOwner || (!member.isOwner && !member.canManageMemberPermissions);
}

type PermissionDraft = {
  humanId: string;
  // Only locally changed capabilities; an absent key means "use the saved value".
  capabilities: Partial<Record<WorkspaceCapability, boolean>>;
};

const workspaceTabs = [
  "projects",
  "trash",
  "agents",
  "runs",
  "runners",
  "members",
  "webhooks",
  "settings",
] as const;

type WorkspaceTab = (typeof workspaceTabs)[number];

function isWorkspaceTab(value: string): value is WorkspaceTab {
  return workspaceTabs.some((tab) => tab === value);
}

export const Route = createFileRoute("/workspaces/$workspaceId")({
  validateSearch: (search: Record<string, unknown>): { tab?: WorkspaceTab } => {
    const tab = search.tab;
    return typeof tab === "string" && isWorkspaceTab(tab) ? { tab } : {};
  },
  loader: async ({ context, params }) => {
    const workspace = await context.queryClient.ensureQueryData(workspaceQuery(params.workspaceId));
    const loads = [
      context.queryClient.ensureQueryData(projectsQuery(params.workspaceId)),
      context.queryClient.ensureQueryData(sessionQuery),
      context.queryClient.ensureQueryData(agentsQuery),
      context.queryClient.ensureQueryData(agentKeysQuery(params.workspaceId)),
      context.queryClient.ensureQueryData(workspaceRunsQuery(params.workspaceId)),
      context.queryClient.ensureQueryData(workspaceActiveSessionsQuery(params.workspaceId)),
      ...(mayManageMembers(workspace)
        ? [context.queryClient.ensureQueryData(workspaceMembersQuery(params.workspaceId))]
        : []),
      ...(mayInvite(workspace)
        ? [context.queryClient.ensureQueryData(workspaceInvitationsQuery(params.workspaceId))]
        : []),
      ...(workspace.isOwner
        ? [context.queryClient.ensureQueryData(workspaceWebhooksQuery(params.workspaceId))]
        : []),
      ...(workspace.isOwner
        ? [context.queryClient.ensureQueryData(workspaceTrashProjectsQuery(params.workspaceId))]
        : []),
    ];
    await Promise.all(loads);
  },
  component: WorkspacePage,
  errorComponent: ({ error }) => <ResourceLoadError resource="workspace" error={error} />,
});

function WorkspacePage() {
  const { workspaceId } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const { data: workspace } = useSuspenseQuery(workspaceQuery(workspaceId));
  const { data: projects } = useSuspenseQuery(projectsQuery(workspaceId));
  const { data: agents } = useSuspenseQuery(agentsQuery);
  const { data: runs } = useSuspenseQuery(workspaceRunsQuery(workspaceId));
  const membersQuery = useQuery({
    ...workspaceMembersQuery(workspaceId),
    enabled: mayManageMembers(workspace),
  });
  const webhooksQuery = useQuery({
    ...workspaceWebhooksQuery(workspaceId),
    enabled: workspace.isOwner,
  });
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);

  const canCreate = workspace.isOwner || workspace.canCreateProjects;
  const showMembersTab = mayManageMembers(workspace) || mayInvite(workspace);
  const showWebhooksTab = workspace.isOwner;
  const showSettingsTab = workspace.kind === "shared" && workspace.isOwner;
  const requestedTab = search.tab ?? "projects";
  const activeTab: WorkspaceTab =
    (requestedTab === "trash" && !workspace.isOwner) ||
    (requestedTab === "members" && !showMembersTab) ||
    (requestedTab === "webhooks" && !showWebhooksTab) ||
    (requestedTab === "settings" && !showSettingsTab)
      ? "projects"
      : requestedTab;

  const countSummary = `${workspace.projectCount} ${workspace.projectCount === 1 ? "project" : "projects"} · ${workspace.memberCount} ${workspace.memberCount === 1 ? "member" : "members"} · ${workspace.activeAgentCount} active ${workspace.activeAgentCount === 1 ? "agent" : "agents"}`;
  const isCompact = useMediaQuery("(max-width: 62rem)");
  const canSeeAccessHistory = workspace.isOwner || workspace.canManageMemberPermissions;
  const canShowInvite = mayInvite(workspace);
  const canShowNewProject = canCreate && !(activeTab === "projects" && projects.length === 0);
  const compactWorkspaceOverflow =
    isCompact && canSeeAccessHistory && canShowInvite
      ? [
          {
            id: "invite",
            label: "Invite member",
            icon: UserPlus,
            onClick: () => setInviteOpen(true),
          },
          {
            id: "access-history",
            label: "Access history",
            icon: "clock" as const,
            onClick: () =>
              void navigate({
                to: "/history/workspace/$workspaceId",
                params: { workspaceId: workspace.id },
              }),
          },
        ]
      : [];

  return (
    <PageFrame width="detail">
      <PageHeader
        breadcrumbs={[
          <Link key="workspaces" to="/" color="secondary" weight="medium">
            Workspaces
          </Link>,
        ]}
        title={workspace.name}
        subtitle={`${workspace.kind === "personal" ? "Personal" : workspace.isOwner ? "Shared · Owner" : "Shared"} · ${countSummary}`}
        hasDivider={false}
        hasCompactActions={
          compactWorkspaceOverflow.length > 0 ||
          (isCompact && canShowNewProject && !canSeeAccessHistory && !canShowInvite)
        }
        actions={
          compactWorkspaceOverflow.length > 0 ? (
            <>
              {canShowNewProject && (
                <IconButton
                  label="New project"
                  tooltip="New project"
                  icon={<Icon icon={Plus} />}
                  variant="primary"
                  size="sm"
                  data-compact-trigger=""
                  onClick={() => setCreateProjectOpen(true)}
                />
              )}
              <MoreMenu
                label="More workspace actions"
                size="sm"
                variant="ghost"
                alignment="end"
                presentation="adaptive"
                data-workspace-actions-menu=""
                data-compact-trigger=""
                items={compactWorkspaceOverflow}
              />
            </>
          ) : isCompact && canShowNewProject ? (
            <Stack direction="horizontal" gap={2} align="center" wrap="nowrap">
              {canSeeAccessHistory && (
                <Link
                  to="/history/workspace/$workspaceId"
                  params={{ workspaceId: workspace.id }}
                  color="secondary"
                  weight="medium"
                  isStandalone
                >
                  <Stack as="span" direction="horizontal" gap={1} vAlign="center">
                    <Icon icon="clock" size="xsm" aria-hidden="true" />
                    Access history
                  </Stack>
                </Link>
              )}
              {canShowInvite && (
                <Button
                  type="button"
                  label="Invite member"
                  icon={<Icon icon={UserPlus} />}
                  variant="secondary"
                  size="sm"
                  onClick={() => setInviteOpen(true)}
                />
              )}
              <IconButton
                label="New project"
                tooltip="New project"
                icon={<Icon icon={Plus} />}
                variant="primary"
                size="sm"
                data-compact-trigger=""
                onClick={() => setCreateProjectOpen(true)}
              />
            </Stack>
          ) : (
            <>
              {canSeeAccessHistory && (
                <Link
                  to="/history/workspace/$workspaceId"
                  params={{ workspaceId: workspace.id }}
                  color="secondary"
                  weight="medium"
                  isStandalone
                >
                  <Stack as="span" direction="horizontal" gap={1} vAlign="center">
                    <Icon icon="clock" size="xsm" aria-hidden="true" />
                    Access history
                  </Stack>
                </Link>
              )}
              {canShowInvite && (
                <Button
                  type="button"
                  label="Invite member"
                  icon={<Icon icon={UserPlus} />}
                  variant="secondary"
                  size="sm"
                  onClick={() => setInviteOpen(true)}
                />
              )}
              {canShowNewProject && (
                <Button
                  type="button"
                  label="New project"
                  icon={<Icon icon={Plus} />}
                  variant="primary"
                  size="sm"
                  onClick={() => setCreateProjectOpen(true)}
                />
              )}
            </>
          )
        }
      />

      <Stack data-tab-bar-scroll="">
        <TabList
          value={activeTab}
          onChange={(value) => {
            if (isWorkspaceTab(value)) {
              void navigate({
                search: value === "projects" ? {} : { tab: value },
                replace: true,
              });
            }
          }}
          role="tablist"
          aria-label="Workspace sections"
          size="sm"
          hasDivider
        >
          <Tab
            value="projects"
            label="Projects"
            panelId="panel-projects"
            {...(projects.length > 0 ? { endContent: <Badge label={projects.length} /> } : {})}
          />
          {workspace.isOwner && <Tab value="trash" label="Trash" panelId="panel-trash" />}
          <Tab
            value="agents"
            label="Agents"
            panelId="panel-agents"
            {...(agents.length > 0 ? { endContent: <Badge label={agents.length} /> } : {})}
          />
          <Tab
            value="runs"
            label="Runs"
            panelId="panel-runs"
            {...(runs.length > 0 ? { endContent: <Badge label={runs.length} /> } : {})}
          />
          <Tab value="runners" label="Runners" panelId="panel-runners" />
          {showMembersTab && (
            <Tab
              value="members"
              label="Members"
              panelId="panel-members"
              {...(membersQuery.data !== undefined && membersQuery.data.length > 0
                ? { endContent: <Badge label={membersQuery.data.length} /> }
                : {})}
            />
          )}
          {showWebhooksTab && (
            <Tab
              value="webhooks"
              label="Webhooks"
              panelId="panel-webhooks"
              {...(webhooksQuery.data !== undefined && webhooksQuery.data.items.length > 0
                ? { endContent: <Badge label={webhooksQuery.data.items.length} /> }
                : {})}
            />
          )}
          {showSettingsTab && <Tab value="settings" label="Settings" panelId="panel-settings" />}
        </TabList>
      </Stack>

      {activeTab === "projects" && (
        <Stack as="section" id="panel-projects" role="tabpanel" gap={4}>
          <Projects
            workspaceId={workspace.id}
            canCreate={canCreate}
            onCreateClick={() => setCreateProjectOpen(true)}
          />
        </Stack>
      )}

      {activeTab === "trash" && workspace.isOwner && (
        <Stack as="section" id="panel-trash" role="tabpanel" gap={4}>
          <WorkspaceTrash workspaceId={workspace.id} />
        </Stack>
      )}

      {activeTab === "agents" && (
        <Stack as="section" id="panel-agents" role="tabpanel" gap={4}>
          <AgentsSection workspaceId={workspace.id} isOwner={workspace.isOwner} />
        </Stack>
      )}

      {activeTab === "runs" && (
        <Stack as="section" id="panel-runs" role="tabpanel" gap={4}>
          <RunsSection workspaceId={workspace.id} />
        </Stack>
      )}

      {activeTab === "runners" && (
        <Stack as="section" id="panel-runners" role="tabpanel" gap={4}>
          <RunnersSection workspaceId={workspace.id} />
        </Stack>
      )}

      {activeTab === "members" && showMembersTab && (
        <Stack as="section" id="panel-members" role="tabpanel" gap={4}>
          <Stack gap={3}>
            {mayManageMembers(workspace) && (
              <WorkspaceMembers workspaceId={workspace.id} workspace={workspace} />
            )}
            {mayInvite(workspace) && <WorkspaceInvitations workspaceId={workspace.id} />}
          </Stack>
        </Stack>
      )}

      {activeTab === "webhooks" && showWebhooksTab && (
        <Stack as="section" id="panel-webhooks" role="tabpanel" gap={4}>
          <WebhooksSection workspaceId={workspace.id} projects={projects} />
        </Stack>
      )}

      {activeTab === "settings" && showSettingsTab && (
        <Stack as="section" id="panel-settings" role="tabpanel" gap={4}>
          <WorkspaceSettings key={workspace.id} workspace={workspace} />
        </Stack>
      )}

      <CreateProjectDialog
        key={`project-${workspace.id}`}
        workspace={workspace}
        isOpen={createProjectOpen}
        onOpenChange={setCreateProjectOpen}
      />
      {mayInvite(workspace) && (
        <InviteMemberDialog
          key={`invite-${workspace.id}`}
          workspace={workspace}
          isOpen={inviteOpen}
          onOpenChange={setInviteOpen}
        />
      )}
    </PageFrame>
  );
}

function WorkspaceTrash({ workspaceId }: { workspaceId: string }) {
  const { data: trash } = useSuspenseQuery(workspaceTrashProjectsQuery(workspaceId));
  const { projects } = trash;
  const queryClient = useQueryClient();
  const toast = useToast();
  const [error, setError] = useState<string>();
  const [busyProjectId, setBusyProjectId] = useState<string>();
  const [confirmPurgeProject, setConfirmPurgeProject] = useState<{
    id: string;
    name: string;
  }>();
  const [confirmEmptyOpen, setConfirmEmptyOpen] = useState(false);
  const [emptying, setEmptying] = useState(false);

  async function refreshTrash() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: projectsQuery(workspaceId).queryKey }),
      queryClient.invalidateQueries({
        queryKey: workspaceTrashProjectsQuery(workspaceId).queryKey,
      }),
      queryClient.invalidateQueries({ queryKey: workspaceQuery(workspaceId).queryKey }),
      queryClient.invalidateQueries({ queryKey: workspacesQuery.queryKey }),
      queryClient.invalidateQueries({
        queryKey: workspaceHistoryQuery(workspaceId).queryKey,
      }),
    ]);
  }

  async function onRestore(projectId: string, projectName: string) {
    if (busyProjectId !== undefined || emptying) return;
    setBusyProjectId(projectId);
    setError(undefined);
    try {
      const restored = await restoreProject(projectId);
      queryClient.setQueryData(projectQuery(restored.id).queryKey, restored);
      await Promise.all([
        refreshTrash(),
        queryClient.invalidateQueries({
          queryKey: projectActivityQuery(restored.id).queryKey,
        }),
        queryClient.invalidateQueries({ queryKey: issuesQuery(restored.id).queryKey }),
        queryClient.invalidateQueries({
          queryKey: knowledgeEntriesQuery(restored.id).queryKey,
        }),
        queryClient.invalidateQueries({ queryKey: projectLabelsQuery(restored.id).queryKey }),
      ]);
      toast({ body: `Restored "${projectName}" from Workspace Trash.` });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not restore the project.");
    } finally {
      setBusyProjectId(undefined);
    }
  }

  async function onPurgeProject(projectId: string, projectName: string) {
    if (busyProjectId !== undefined || emptying) return;
    setBusyProjectId(projectId);
    setError(undefined);
    try {
      await purgeProject(projectId);
      setConfirmPurgeProject(undefined);
      await refreshTrash();
      toast({ body: `Permanently purged "${projectName}".` });
    } catch (cause) {
      setConfirmPurgeProject(undefined);
      setError(cause instanceof Error ? cause.message : "Could not purge the project.");
    } finally {
      setBusyProjectId(undefined);
    }
  }

  async function onEmptyTrash() {
    if (emptying || busyProjectId !== undefined) return;
    setEmptying(true);
    setError(undefined);
    try {
      const result = await emptyWorkspaceProjectTrash(workspaceId);
      setConfirmEmptyOpen(false);
      await refreshTrash();
      toast({
        body: `Emptied workspace trash (${result.purgedProjects} ${result.purgedProjects === 1 ? "project" : "projects"} purged).`,
      });
    } catch (cause) {
      setConfirmEmptyOpen(false);
      setError(cause instanceof Error ? cause.message : "Could not empty workspace trash.");
    } finally {
      setEmptying(false);
    }
  }

  return (
    <Stack gap={3}>
      <Stack direction="horizontal" justify="between" align="center" gap={2} wrap="wrap">
        <Stack gap={0.5}>
          <Heading level={2} color="inherit">
            Workspace Trash
          </Heading>
          <Text as="p" type="supporting" color="secondary">
            Recover soft-deleted projects before their 30-day retention window expires.
          </Text>
        </Stack>
        {projects.length > 0 && (
          <Button
            type="button"
            label="Empty trash"
            icon={<Icon icon={Trash2} />}
            variant="destructive"
            size="sm"
            isDisabled={busyProjectId !== undefined || emptying}
            data-empty-workspace-trash=""
            onClick={() => setConfirmEmptyOpen(true)}
          />
        )}
      </Stack>

      <FeedbackBanner
        status="warning"
        title="30-day retention policy"
        description="Soft-deleted projects keep all issues, knowledge docs, and attachments until purged."
      />

      {error !== undefined && (
        <FeedbackBanner status="error" title="Trash action failed" description={error} />
      )}

      {projects.length === 0 ? (
        <Stack paddingInline={4} paddingBlock={6}>
          <EmptyState
            title="Trash is empty"
            description="Projects moved to Trash will appear here for 30 days."
            headingLevel={2}
          />
        </Stack>
      ) : (
        <Stack data-direction-panel="">
          <Stack paddingInline={4} paddingBlock={3}>
            <Text type="label" color="primary">
              Deleted projects · {projects.length}
            </Text>
          </Stack>
          <Divider />
          <Stack role="list" aria-label="Trashed projects" data-row-list="">
            {projects.map((project) => {
              const daysRemaining = Math.max(
                1,
                Math.ceil(
                  (Date.parse(project.deletedAt) + 30 * 24 * 60 * 60 * 1000 - trash.fetchedAt) /
                    (24 * 60 * 60 * 1000),
                ),
              );
              return (
                <Stack
                  key={project.id}
                  role="listitem"
                  direction="horizontal"
                  justify="between"
                  align="center"
                  gap={3}
                  padding={4}
                  data-row-item=""
                  data-wrap-mobile="true"
                  data-trashed-project-id={project.id}
                >
                  <Stack gap={0.5} data-row-body="">
                    <Text type="label" color="primary">
                      {project.name} ({project.key})
                    </Text>
                    <Text as="p" type="supporting" size="xsm" color="secondary">
                      Moved to Trash{" "}
                      <time
                        dateTime={project.deletedAt}
                        title={formatFullDateTime(project.deletedAt)}
                      >
                        {formatFullDateTime(project.deletedAt)}
                      </time>{" "}
                      · {daysRemaining} {daysRemaining === 1 ? "day" : "days"} remaining
                    </Text>
                  </Stack>
                  <Stack
                    direction="horizontal"
                    gap={2}
                    align="center"
                    wrap="wrap"
                    data-row-actions=""
                  >
                    <Button
                      type="button"
                      label="Restore"
                      variant="secondary"
                      size="sm"
                      isLoading={busyProjectId === project.id && confirmPurgeProject === undefined}
                      isDisabled={busyProjectId !== undefined || emptying}
                      onClick={() => void onRestore(project.id, project.name)}
                    />
                    <Button
                      type="button"
                      label="Purge permanently"
                      variant="destructive"
                      size="sm"
                      isDisabled={busyProjectId !== undefined || emptying}
                      data-purge-project-button={project.id}
                      onClick={() => setConfirmPurgeProject({ id: project.id, name: project.name })}
                    />
                  </Stack>
                </Stack>
              );
            })}
          </Stack>
        </Stack>
      )}

      <OverlayDialog
        isOpen={confirmPurgeProject !== undefined}
        onOpenChange={(open) => {
          if (!open && busyProjectId === undefined) setConfirmPurgeProject(undefined);
        }}
        title={
          confirmPurgeProject === undefined
            ? "Purge project?"
            : `Purge "${confirmPurgeProject.name}" permanently?`
        }
        subtitle="This action cannot be undone."
        purpose={busyProjectId !== undefined ? "required" : "form"}
        footer={
          <Stack direction="horizontal" justify="end" gap={2} wrap="wrap">
            <Button
              type="button"
              variant="secondary"
              label="Cancel"
              isDisabled={busyProjectId !== undefined}
              onClick={() => setConfirmPurgeProject(undefined)}
            />
            <Button
              type="button"
              variant="destructive"
              label="Purge permanently"
              isLoading={
                confirmPurgeProject !== undefined && busyProjectId === confirmPurgeProject.id
              }
              isDisabled={busyProjectId !== undefined}
              onClick={() => {
                if (confirmPurgeProject !== undefined) {
                  void onPurgeProject(confirmPurgeProject.id, confirmPurgeProject.name);
                }
              }}
            />
          </Stack>
        }
      >
        <Text as="p" color="secondary">
          All issues, knowledge entries, comments, and attachments belonging to{" "}
          {confirmPurgeProject?.name ?? "this project"} will be permanently erased without waiting
          for the 30-day retention window.
        </Text>
      </OverlayDialog>

      <OverlayDialog
        isOpen={confirmEmptyOpen}
        onOpenChange={(open) => {
          if (!open && !emptying) setConfirmEmptyOpen(false);
        }}
        title="Empty workspace project trash?"
        subtitle={`Permanently deletes ${projects.length} trashed ${projects.length === 1 ? "project" : "projects"}.`}
        purpose={emptying ? "required" : "form"}
        footer={
          <Stack direction="horizontal" justify="end" gap={2} wrap="wrap">
            <Button
              type="button"
              variant="secondary"
              label="Cancel"
              isDisabled={emptying}
              onClick={() => setConfirmEmptyOpen(false)}
            />
            <Button
              type="button"
              variant="destructive"
              label="Empty trash"
              isLoading={emptying}
              isDisabled={emptying}
              onClick={() => void onEmptyTrash()}
            />
          </Stack>
        }
      >
        <Text as="p" color="secondary">
          Every trashed project in this workspace (and all of their issues, knowledge docs, and
          attachments) will be permanently deleted. This cannot be undone.
        </Text>
      </OverlayDialog>
    </Stack>
  );
}

function Projects({
  workspaceId,
  canCreate,
  onCreateClick,
}: {
  workspaceId: string;
  canCreate: boolean;
  onCreateClick: () => void;
}) {
  const { data: projects } = useSuspenseQuery(projectsQuery(workspaceId));

  if (projects.length === 0) {
    return (
      <Stack paddingInline={4} paddingBlock={6}>
        <EmptyState
          title="No projects yet"
          description={
            canCreate
              ? "Create a project to organize issues, board columns, and agent work sessions."
              : "No projects have been shared with you yet."
          }
          icon={<Icon icon="viewColumns" size="lg" />}
          headingLevel={2}
          actions={
            canCreate ? (
              <Button
                label="Create project"
                icon={<Icon icon={Plus} />}
                variant="primary"
                onClick={onCreateClick}
              />
            ) : undefined
          }
        />
      </Stack>
    );
  }

  return (
    <Stack data-workspace-projects-grid="">
      {projects.map((project) => (
        <Stack
          key={project.id}
          data-project-id={project.id}
          data-direction-panel=""
          padding={4}
          gap={3}
          justify="between"
        >
          <Stack gap={2}>
            <Stack direction="horizontal" gap={2} justify="between" align="center">
              <Stack direction="horizontal" gap={2} align="center" data-row-body="">
                <Stack as="span" data-project-key-chip="">
                  <Text as="span" size="2xs" weight="semibold" color="inherit">
                    {project.key.slice(0, 2)}
                  </Text>
                </Stack>
                <Heading level={3} color="inherit" maxLines={1}>
                  <Link
                    to="/projects/$projectId"
                    params={{ projectId: project.id }}
                    weight="semibold"
                    color="primary"
                  >
                    {project.name}
                  </Link>
                </Heading>
              </Stack>
              {project.activeAgentCount > 0 && (
                <StatusPill
                  status="active_agent"
                  label={`${project.activeAgentCount} ${project.activeAgentCount === 1 ? "agent" : "agents"} working`}
                />
              )}
            </Stack>
            {project.description !== "" && (
              <Text
                as="p"
                type="supporting"
                color="secondary"
                maxLines={2}
                data-project-description=""
              >
                {project.description}
              </Text>
            )}
          </Stack>

          <Stack direction="horizontal" gap={2} wrap="wrap" justify="between" align="center">
            <Text
              type="supporting"
              size="xsm"
              color="secondary"
              data-project-access-level={project.accessLevel}
            >
              {project.openCount} open · {project.inReviewCount} in review
            </Text>
            <Stack direction="horizontal" gap={2} align="center">
              <Button variant="secondary" size="sm" label="Board" href={`/board/${project.id}`} />
              <Button
                variant="secondary"
                size="sm"
                label="Issues"
                href={`/projects/${project.id}`}
              />
            </Stack>
          </Stack>
        </Stack>
      ))}
    </Stack>
  );
}

interface WorkspaceDialogProps {
  workspace: Workspace;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}

function CreateProjectDialog({ workspace, isOpen, onOpenChange }: WorkspaceDialogProps) {
  const workspaceId = workspace.id;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(undefined);
    try {
      const project = await createProject(workspaceId, { name, description });
      queryClient.setQueryData(projectQuery(project.id).queryKey, project);
      await queryClient.invalidateQueries({ queryKey: projectsQuery(workspaceId).queryKey });
      setName("");
      setDescription("");
      onOpenChange(false);
      toast({ body: `Created project "${project.name}".` });
      await navigate({ to: "/projects/$projectId", params: { projectId: project.id } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create the project.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <OverlayDialog
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) {
          setName("");
          setDescription("");
          setError(undefined);
        }
        onOpenChange(open);
      }}
      purpose="form"
      title="New project"
      subtitle={workspace.name}
      isDirty={name.trim() !== "" || description.trim() !== ""}
      footer={
        <OverlayDialogActions
          confirmLabel="Create project"
          confirmType="submit"
          confirmForm="create-project-form"
          isConfirmLoading={submitting}
          isConfirmDisabled={submitting}
        />
      }
    >
      <form id="create-project-form" onSubmit={(event) => void onSubmit(event)}>
        <FormLayout>
          <TextField
            label="Project name"
            id="project-name"
            htmlName="name"
            value={name}
            onChange={setName}
            required
            maxLength={120}
            placeholder="e.g. Web Platform"
            width="100%"
          />
          <TextAreaField
            label="Project description"
            id="project-description"
            htmlName="description"
            value={description}
            onChange={setDescription}
            isOptional
            rows={3}
            maxLength={350}
            htmlMaxLength={350}
            placeholder="What is this project about?"
            width="100%"
          />
          {error !== undefined && <Banner status="error" role="alert" title={error} />}
        </FormLayout>
      </form>
    </OverlayDialog>
  );
}

function WorkspaceMembers({
  workspaceId,
  workspace,
}: {
  workspaceId: string;
  workspace: Workspace;
}) {
  const { data: members } = useSuspenseQuery(workspaceMembersQuery(workspaceId));
  const { data: session } = useSuspenseQuery(sessionQuery);
  const ownEmail = session.signedIn ? session.email : undefined;
  const queryClient = useQueryClient();
  const [error, setError] = useState<string>();
  const [updating, setUpdating] = useState<string>();
  const [editingMemberId, setEditingMemberId] = useState<string>();
  const [permissionDraft, setPermissionDraft] = useState<PermissionDraft>();
  const [confirmAppoint, setConfirmAppoint] = useState<WorkspaceMember>();
  const [confirmRemove, setConfirmRemove] = useState<WorkspaceMember>();

  const toast = useToast();
  const editingMember =
    editingMemberId === undefined
      ? undefined
      : members.find((candidate) => candidate.humanId === editingMemberId);
  // Ignore a draft left over from another member; the drawer is re-seeded on open.
  const draftCapabilities =
    editingMember === undefined || permissionDraft?.humanId !== editingMember.humanId
      ? undefined
      : permissionDraft.capabilities;
  const editableCapabilities =
    editingMember === undefined ? [] : changeableCapabilities(workspace, editingMember, ownEmail);
  const pendingChanges: UpdateWorkspaceMemberRequest = {};
  for (const capability of editableCapabilities) {
    const value = draftCapabilities?.[capability];
    if (value !== undefined && value !== editingMember?.[capability]) {
      pendingChanges[capability] = value;
    }
  }
  const hasPermissionChanges = Object.keys(pendingChanges).length > 0;
  const savingPermissions = editingMember !== undefined && updating === editingMember.humanId;

  function openPermissions(member: WorkspaceMember) {
    setPermissionDraft({ humanId: member.humanId, capabilities: {} });
    setEditingMemberId(member.humanId);
    setError(undefined);
  }

  function closePermissions() {
    setEditingMemberId(undefined);
    setPermissionDraft(undefined);
  }

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: workspaceMembersQuery(workspaceId).queryKey }),
      queryClient.invalidateQueries({ queryKey: workspaceQuery(workspaceId).queryKey }),
      queryClient.invalidateQueries({ queryKey: workspacesQuery.queryKey }),
    ]);
  }

  async function onAppoint(member: WorkspaceMember) {
    setUpdating(member.humanId);
    setError(undefined);
    try {
      await appointWorkspaceOwner(workspaceId, member.humanId);
      setConfirmAppoint(undefined);
      if (editingMemberId === member.humanId) closePermissions();
      await refresh();
      toast({ body: `${member.email} is now a workspace owner.` });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not appoint the owner.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setUpdating(undefined);
    }
  }

  async function onSavePermissions() {
    if (editingMember === undefined || !hasPermissionChanges) return;

    setUpdating(editingMember.humanId);
    setError(undefined);
    try {
      await updateWorkspaceMember(workspaceId, editingMember.humanId, pendingChanges);
      closePermissions();
      await refresh();
      toast({ body: "Member permissions updated." });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not update the member.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setUpdating(undefined);
    }
  }

  async function onRemove(member: WorkspaceMember) {
    setUpdating(member.humanId);
    setError(undefined);
    try {
      await removeWorkspaceMember(workspaceId, member.humanId);
      setConfirmRemove(undefined);
      if (editingMemberId === member.humanId) closePermissions();
      await refresh();
      toast({ body: `Removed ${member.email} from the workspace.` });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not remove the member.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setUpdating(undefined);
    }
  }

  return (
    <Stack padding={4} gap={3} data-direction-panel="">
      <Stack gap={3}>
        <Stack gap={0.5}>
          <Heading level={2} color="inherit">
            Active members · {members.length}
          </Heading>
          <Text as="p" type="supporting" color="secondary">
            Owners can change anything; members get the permissions shown below.
          </Text>
        </Stack>
        {error !== undefined && (
          <FeedbackBanner status="error" title="Could not update member" description={error} />
        )}
        <Table aria-label="Workspace members">
          <TableHeader>
            <TableRow>
              <TableHeaderCell>Member</TableHeaderCell>
              <TableHeaderCell>Role</TableHeaderCell>
              <TableHeaderCell>Permissions</TableHeaderCell>
              <TableHeaderCell>Actions</TableHeaderCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            {members.map((member) => {
              const isSelf = member.email === ownEmail;
              const editableCaps = changeableCapabilities(workspace, member, ownEmail);
              const grantedCaps = workspaceCapabilities.filter((capability) => member[capability]);
              const canAppoint = !member.isOwner && workspace.isOwner;
              const canRemove = mayRemove(workspace, member, ownEmail);
              const hasActions = editableCaps.length > 0 || canAppoint || canRemove;

              return (
                <TableRow key={member.humanId} data-member-id={member.humanId}>
                  <TableCell data-nowrap="">
                    <Stack direction="horizontal" gap={2} vAlign="center" wrap="nowrap">
                      <HumanAvatar name={member.email} avatarUrl={member.avatarUrl} size="sm" />
                      <Text type="body" weight="semibold" color="primary" data-nowrap="">
                        {member.email}
                      </Text>
                      {isSelf && <Token label="You" color="gray" size="sm" />}
                    </Stack>
                  </TableCell>
                  <TableCell>
                    {member.isOwner ? (
                      <Token label="Owner" color="orange" size="sm" />
                    ) : (
                      <Text type="supporting" color="secondary">
                        Member
                      </Text>
                    )}
                  </TableCell>
                  <TableCell>
                    {member.isOwner ? (
                      <Text type="supporting" color="secondary">
                        All workspace permissions
                      </Text>
                    ) : grantedCaps.length === 0 ? (
                      <Text type="supporting" color="secondary">
                        Standard member
                      </Text>
                    ) : (
                      <Stack direction="horizontal" gap={1} wrap="wrap">
                        {grantedCaps.map((capability) => (
                          <Token
                            key={capability}
                            label={capabilityLabels[capability]}
                            color="gray"
                            size="sm"
                            data-capability={capability}
                            data-enabled="true"
                          />
                        ))}
                      </Stack>
                    )}
                  </TableCell>
                  <TableCell data-nowrap="">
                    {hasActions ? (
                      <Stack direction="horizontal" gap={1} vAlign="center" wrap="nowrap">
                        {editableCaps.length > 0 ? (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              label="Permissions"
                              isDisabled={updating !== undefined}
                              onClick={() => openPermissions(member)}
                            />
                            {(canAppoint || canRemove) && (
                              <MoreMenu
                                label={`Actions for ${member.email}`}
                                size="sm"
                                variant="ghost"
                                alignment="end"
                                presentation="adaptive"
                                isDisabled={updating !== undefined}
                                data-member-actions-menu={member.humanId}
                                items={[
                                  ...(canAppoint
                                    ? [
                                        {
                                          id: "make-owner",
                                          label: "Make owner",
                                          icon: Crown,
                                          isDisabled: updating !== undefined,
                                          onClick: () => setConfirmAppoint(member),
                                        },
                                      ]
                                    : []),
                                  ...(canAppoint && canRemove
                                    ? [{ type: "divider" as const }]
                                    : []),
                                  ...(canRemove
                                    ? [
                                        {
                                          id: "remove",
                                          label: "Remove",
                                          icon: Trash2,
                                          variant: "destructive" as const,
                                          isDisabled: updating !== undefined,
                                          onClick: () => setConfirmRemove(member),
                                        },
                                      ]
                                    : []),
                                ]}
                              />
                            )}
                          </>
                        ) : canAppoint && canRemove ? (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              label="Make owner"
                              isDisabled={updating !== undefined}
                              onClick={() => setConfirmAppoint(member)}
                            />
                            <MoreMenu
                              label={`Actions for ${member.email}`}
                              size="sm"
                              variant="ghost"
                              alignment="end"
                              presentation="adaptive"
                              isDisabled={updating !== undefined}
                              data-member-actions-menu={member.humanId}
                              items={[
                                {
                                  id: "remove",
                                  label: "Remove",
                                  icon: Trash2,
                                  variant: "destructive",
                                  isDisabled: updating !== undefined,
                                  onClick: () => setConfirmRemove(member),
                                },
                              ]}
                            />
                          </>
                        ) : canAppoint ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            label="Make owner"
                            isDisabled={updating !== undefined}
                            onClick={() => setConfirmAppoint(member)}
                          />
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="destructive"
                            data-action="remove-member"
                            label="Remove"
                            isDisabled={updating !== undefined}
                            onClick={() => setConfirmRemove(member)}
                          />
                        )}
                      </Stack>
                    ) : (
                      <Text type="supporting" color="secondary">
                        —
                      </Text>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Stack>

      <Drawer
        isOpen={editingMember !== undefined}
        onOpenChange={(open) => {
          if (!open) closePermissions();
        }}
        purpose="form"
        label={
          editingMember === undefined
            ? "Member permissions"
            : `Permissions for ${editingMember.email}`
        }
        width="26rem"
      >
        {editingMember !== undefined && (
          <Layout
            height="auto"
            header={
              <DrawerHeader
                title="Member permissions"
                subtitle={editingMember.email}
                onOpenChange={(open) => {
                  if (!open) closePermissions();
                }}
                hasDivider
              />
            }
          >
            <LayoutContent>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (savingPermissions) return;
                  void onSavePermissions();
                }}
              >
                <Stack gap={3}>
                  <Text as="p" display="block" type="supporting">
                    Changes are saved when you select Save permissions. You can only delegate
                    permissions you hold yourself.
                  </Text>
                  <Stack gap={2}>
                    {editableCapabilities.map((capability) => (
                      <Stack key={capability} gap={0.5} data-capability-control={capability}>
                        <CheckboxInput
                          label={capabilityLabels[capability]}
                          value={draftCapabilities?.[capability] ?? editingMember[capability]}
                          isDisabled={savingPermissions}
                          onChange={(checked) =>
                            setPermissionDraft((current) => ({
                              humanId: editingMember.humanId,
                              capabilities: {
                                ...(current?.humanId === editingMember.humanId
                                  ? current.capabilities
                                  : {}),
                                [capability]: checked,
                              },
                            }))
                          }
                        />
                        <Text type="supporting" color="secondary">
                          {capabilityDescriptions[capability]}
                        </Text>
                      </Stack>
                    ))}
                  </Stack>
                  <Stack direction="horizontal" hAlign="start" gap={2}>
                    <Button
                      type="submit"
                      label="Save permissions"
                      variant="primary"
                      isDisabled={!hasPermissionChanges || savingPermissions}
                      isLoading={savingPermissions}
                    />
                    <Button
                      type="button"
                      label="Cancel"
                      variant="secondary"
                      isDisabled={savingPermissions}
                      onClick={closePermissions}
                    />
                  </Stack>
                </Stack>
              </form>
            </LayoutContent>
          </Layout>
        )}
      </Drawer>

      <AlertDialog
        isOpen={confirmAppoint !== undefined}
        onOpenChange={(open) => {
          if (!open) setConfirmAppoint(undefined);
        }}
        title="Appoint workspace owner?"
        description={
          confirmAppoint === undefined
            ? "Appoint this member as workspace owner?"
            : `${confirmAppoint.email} will gain full owner permissions, including managing all members, webhooks, and projects in ${workspace.name}.`
        }
        actionLabel="Appoint owner"
        actionVariant="primary"
        isActionLoading={confirmAppoint !== undefined && updating === confirmAppoint.humanId}
        onAction={() => {
          if (confirmAppoint !== undefined) void onAppoint(confirmAppoint);
        }}
      />

      <AlertDialog
        isOpen={confirmRemove !== undefined}
        onOpenChange={(open) => {
          if (!open) setConfirmRemove(undefined);
        }}
        title="Remove member from workspace?"
        description={
          confirmRemove === undefined
            ? "Remove this member?"
            : `${confirmRemove.email} will lose access to ${workspace.name} and its projects.`
        }
        actionLabel="Remove member"
        actionVariant="destructive"
        isActionLoading={confirmRemove !== undefined && updating === confirmRemove.humanId}
        onAction={() => {
          if (confirmRemove !== undefined) void onRemove(confirmRemove);
        }}
      />
    </Stack>
  );
}

function WorkspaceInvitations({ workspaceId }: { workspaceId: string }) {
  const { data: invitations } = useSuspenseQuery(workspaceInvitationsQuery(workspaceId));
  const queryClient = useQueryClient();
  const toast = useToast();
  const [busyId, setBusyId] = useState<string>();
  const [error, setError] = useState<string>();

  async function run(
    invitation: InvitationSummary,
    action: () => Promise<unknown>,
    successMessage: string,
  ) {
    setBusyId(invitation.id);
    setError(undefined);
    try {
      await action();
      toast({ body: successMessage });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not change the invitation.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setBusyId(undefined);
      await queryClient.invalidateQueries({
        queryKey: workspaceInvitationsQuery(workspaceId).queryKey,
      });
    }
  }

  return (
    <InvitationList
      invitations={invitations}
      emptyMessage="No invitations yet."
      {...(busyId === undefined ? {} : { busyId })}
      {...(error === undefined ? {} : { error })}
      onResend={(invitation) =>
        run(
          invitation,
          () => resendWorkspaceInvitation(workspaceId, invitation.id),
          `Invitation resent to ${invitation.email}.`,
        )
      }
      onRevoke={(invitation) =>
        run(
          invitation,
          () => revokeWorkspaceInvitation(workspaceId, invitation.id),
          `Invitation to ${invitation.email} revoked.`,
        )
      }
    />
  );
}

function InviteMemberDialog({ workspace, isOpen, onOpenChange }: WorkspaceDialogProps) {
  const workspaceId = workspace.id;
  const queryClient = useQueryClient();
  const toast = useToast();
  const { data: projects } = useSuspenseQuery(projectsQuery(workspaceId));
  const selectable = workspace.isOwner
    ? projects
    : projects.filter((project) => project.accessLevel === "manage");
  const [email, setEmail] = useState("");
  const [suggestionSearch, setSuggestionSearch] = useState("");
  const searchingKnownHumans = suggestionSearch.trim().length >= 2;
  const { data: suggestions = [] } = useQuery({
    ...humanSuggestionsQuery(workspaceId, suggestionSearch),
    enabled: searchingKnownHumans,
  });
  const [offered, setOffered] = useState<Record<string, ProjectAccessLevel>>({});
  const [error, setError] = useState<string>();
  const [invited, setInvited] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  function toggleProject(projectId: string, checked: boolean) {
    setOffered((current) => {
      const next = { ...current };
      if (checked) next[projectId] = next[projectId] ?? "read";
      else delete next[projectId];
      return next;
    });
  }

  function setLevel(projectId: string, level: ProjectAccessLevel) {
    setOffered((current) => ({ ...current, [projectId]: level }));
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(undefined);
    setInvited(undefined);
    try {
      const invitation = await inviteWorkspaceMember(workspaceId, {
        email,
        projectGrants: Object.entries(offered).map(([projectId, level]) => ({
          projectId,
          level,
        })),
      });
      setInvited(invitation.email);
      setEmail("");
      setSuggestionSearch("");
      setOffered({});
      toast({ body: `Invitation sent to ${invitation.email}.` });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send the invitation.");
    } finally {
      setSubmitting(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: workspacesQuery.queryKey }),
        queryClient.invalidateQueries({
          queryKey: workspaceInvitationsQuery(workspaceId).queryKey,
        }),
      ]);
    }
  }

  return (
    <OverlayDialog
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) {
          setEmail("");
          setSuggestionSearch("");
          setOffered({});
          setInvited(undefined);
          setError(undefined);
        }
        onOpenChange(open);
      }}
      purpose="form"
      title={`Invite to ${workspace.name}`}
      isDirty={email.trim() !== "" || Object.keys(offered).length > 0}
      footer={
        <OverlayDialogActions
          confirmLabel="Send invitation"
          confirmType="submit"
          confirmForm="invite-member-form"
          isConfirmLoading={submitting}
          isConfirmDisabled={submitting}
        />
      }
    >
      <form id="invite-member-form" onSubmit={(event) => void onSubmit(event)}>
        <Stack gap={3} hAlign="start">
          <TextField
            label="Email"
            id="invite-email"
            htmlName="email"
            type="email"
            value={email}
            onChange={(next) => {
              setEmail(next);
              setSuggestionSearch(next.trim());
            }}
            required
            autoComplete="off"
            placeholder="teammate@example.com"
            width="100%"
          />
          {searchingKnownHumans && suggestions.length > 0 && (
            <List header="Known people" density="compact" aria-label="Known people suggestions">
              {suggestions.map((suggestion) => (
                <ListItem
                  key={suggestion.humanId}
                  itemKey={suggestion.humanId}
                  label={suggestion.displayName ?? suggestion.email}
                  description={suggestion.email}
                  startContent={
                    <HumanAvatar
                      name={suggestion.displayName ?? suggestion.email}
                      avatarUrl={suggestion.avatarUrl}
                      size="xsm"
                    />
                  }
                  onClick={() => {
                    setEmail(suggestion.email);
                    setSuggestionSearch("");
                  }}
                  data-human-suggestion={suggestion.email}
                />
              ))}
            </List>
          )}
          {selectable.length > 0 && (
            <fieldset>
              <legend>Project access (optional)</legend>
              <Stack gap={2}>
                {selectable.map((project) => (
                  <Stack key={project.id} gap={1}>
                    <CheckboxInput
                      label={project.name}
                      value={project.id in offered}
                      onChange={(checked) => toggleProject(project.id, checked)}
                    />
                    <Selector
                      label="Level"
                      id={`invite-level-${project.id}`}
                      value={offered[project.id] ?? "read"}
                      onChange={(value) => setLevel(project.id, ProjectAccessLevel.parse(value))}
                      isDisabled={!(project.id in offered)}
                      options={[
                        { value: "read", label: "Read" },
                        { value: "contribute", label: "Contribute" },
                        { value: "manage", label: "Manage" },
                      ]}
                    />
                  </Stack>
                ))}
              </Stack>
            </fieldset>
          )}
          {error !== undefined && <Banner status="error" role="alert" title={error} />}
          {invited !== undefined && (
            <Banner status="success" role="status" title={`Invitation sent to ${invited}.`} />
          )}
        </Stack>
      </form>
    </OverlayDialog>
  );
}

function WorkspaceSettings({ workspace }: { workspace: Workspace }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const [savedSnapshot, setSavedSnapshot] = useState({
    name: workspace.name,
    defaultHarness: workspace.defaultHarness,
    defaultEffort: workspace.defaultEffort,
    questionDeadlineMinutes: workspace.questionDeadlineMinutes,
  });
  const [name, setName] = useState(workspace.name);
  const [defaultHarness, setDefaultHarness] = useState(workspace.defaultHarness ?? "");
  const [defaultEffort, setDefaultEffort] = useState(workspace.defaultEffort ?? "");
  const [questionDeadlineMinutes, setQuestionDeadlineMinutes] = useState<number | null>(
    workspace.questionDeadlineMinutes,
  );
  const [invalidDeadline, setInvalidDeadline] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [statusMessage, setStatusMessage] = useState<string>();

  // Sync draft when the workspace updates externally, without useEffect.
  if (
    workspace.name !== savedSnapshot.name ||
    workspace.defaultHarness !== savedSnapshot.defaultHarness ||
    workspace.defaultEffort !== savedSnapshot.defaultEffort ||
    workspace.questionDeadlineMinutes !== savedSnapshot.questionDeadlineMinutes
  ) {
    setSavedSnapshot({
      name: workspace.name,
      defaultHarness: workspace.defaultHarness,
      defaultEffort: workspace.defaultEffort,
      questionDeadlineMinutes: workspace.questionDeadlineMinutes,
    });
    if (!dirty) {
      setName(workspace.name);
      setDefaultHarness(workspace.defaultHarness ?? "");
      setDefaultEffort(workspace.defaultEffort ?? "");
      setQuestionDeadlineMinutes(workspace.questionDeadlineMinutes);
    }
  }

  const normalizedHarness = defaultHarness.trim() === "" ? null : defaultHarness.trim();
  const normalizedEffort = defaultEffort.trim() === "" ? null : defaultEffort.trim();
  const parsed = UpdateWorkspaceRequest.safeParse({
    name,
    defaultHarness: normalizedHarness,
    defaultEffort: normalizedEffort,
    questionDeadlineMinutes: questionDeadlineMinutes ?? undefined,
  });
  const inlineError = dirty && !parsed.success ? parsed.error.issues[0]?.message : undefined;
  const deadlineError =
    invalidDeadline ||
    questionDeadlineMinutes === null ||
    questionDeadlineMinutes < 5 ||
    questionDeadlineMinutes > 10080
      ? "Enter a deadline between 5 and 10,080 minutes (7 days)."
      : undefined;
  const isUnchanged =
    name.trim() === workspace.name &&
    normalizedHarness === workspace.defaultHarness &&
    normalizedEffort === workspace.defaultEffort &&
    questionDeadlineMinutes === workspace.questionDeadlineMinutes;
  const canSave = !saving && !isUnchanged && parsed.success && deadlineError === undefined;

  const harnessOptions =
    defaultHarness !== "" &&
    !DEFAULT_HARNESS_OPTIONS.some((option) => option.value === defaultHarness)
      ? [...DEFAULT_HARNESS_OPTIONS, { value: defaultHarness, label: defaultHarness }]
      : DEFAULT_HARNESS_OPTIONS;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setDirty(true);
    if (!parsed.success || isUnchanged || saving || deadlineError !== undefined) return;
    setSaving(true);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const updated = await updateWorkspace(workspace.id, parsed.data);
      setSavedSnapshot({
        name: updated.name,
        defaultHarness: updated.defaultHarness,
        defaultEffort: updated.defaultEffort,
        questionDeadlineMinutes: updated.questionDeadlineMinutes,
      });
      setName(updated.name);
      setDefaultHarness(updated.defaultHarness ?? "");
      setDefaultEffort(updated.defaultEffort ?? "");
      setQuestionDeadlineMinutes(updated.questionDeadlineMinutes);
      setDirty(false);
      queryClient.setQueryData(workspaceQuery(workspace.id).queryKey, updated);
      queryClient.setQueryData<Workspace[]>(workspacesQuery.queryKey, (current) =>
        current?.map((entry) => (entry.id === updated.id ? updated : entry)),
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: workspacesQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: workspaceQuery(workspace.id).queryKey }),
        queryClient.invalidateQueries({ queryKey: workspaceHistoryQuery(workspace.id).queryKey }),
      ]);
      const renamed = updated.name !== workspace.name;
      const message = renamed
        ? `Workspace renamed to "${updated.name}".`
        : "Workspace settings saved.";
      setStatusMessage(message);
      toast({ body: message });
      inputRef.current?.focus();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update the workspace.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Stack gap={3}>
      <Stack padding={4} gap={3} data-direction-panel="">
        <Stack gap={0.5}>
          <Heading level={2} color="inherit">
            Identity &amp; Agent Defaults
          </Heading>
          <Text as="p" display="block" type="supporting" color="secondary">
            Configure this shared workspace&apos;s name, default runner harness, effort level, and
            question Plan B deadline.
          </Text>
        </Stack>
        <form onSubmit={(event) => void onSubmit(event)} noValidate>
          <Stack gap={3} hAlign="start">
            <TextField
              ref={inputRef}
              label="Workspace name"
              id="workspace-rename"
              htmlName="name"
              value={name}
              onChange={(value) => {
                setName(value);
                setDirty(true);
                setError(undefined);
                setStatusMessage(undefined);
              }}
              required
              maxLength={120}
              {...(inlineError !== undefined
                ? { status: { type: "error" as const, message: inlineError } }
                : {})}
              width="min(100%, 28rem)"
            />

            <Stack direction="horizontal" gap={3} wrap="wrap" width="100%">
              <Selector
                label="Default harness"
                id="workspace-default-harness"
                htmlName="defaultHarness"
                value={defaultHarness}
                onChange={(value) => {
                  setDefaultHarness(value);
                  setDirty(true);
                  setError(undefined);
                  setStatusMessage(undefined);
                }}
                options={[...harnessOptions]}
                width="min(100%, 16rem)"
              />
              <Selector
                label="Default effort"
                id="workspace-default-effort"
                htmlName="defaultEffort"
                value={defaultEffort}
                onChange={(value) => {
                  setDefaultEffort(value);
                  setDirty(true);
                  setError(undefined);
                  setStatusMessage(undefined);
                }}
                options={[...DEFAULT_EFFORT_OPTIONS]}
                width="min(100%, 14rem)"
              />
            </Stack>

            <NumberInput
              label="Plan B deadline (minutes)"
              id="workspace-question-deadline"
              htmlName="questionDeadlineMinutes"
              value={questionDeadlineMinutes}
              onChange={(value) => {
                setQuestionDeadlineMinutes(value);
                setDirty(true);
                setError(undefined);
                setStatusMessage(undefined);
              }}
              onEntryErrorChange={(entry) => setInvalidDeadline(entry !== null)}
              isIntegerOnly
              isRequired
              description={
                questionDeadlineMinutes !== null && deadlineError === undefined
                  ? `${formatDeadlineMinutes(questionDeadlineMinutes)}, then apply fallback policy.`
                  : "5 to 10,080 minutes (up to 7 days)."
              }
              {...(deadlineError !== undefined
                ? { status: { type: "error" as const, message: deadlineError } }
                : {})}
              width="min(100%, 20rem)"
            />

            {error !== undefined && (
              <FeedbackBanner
                status="error"
                title="Could not save workspace settings"
                description={error}
              />
            )}
            {statusMessage !== undefined && (
              <Text as="p" display="block" type="supporting" role="status">
                {statusMessage}
              </Text>
            )}
            <Button
              type="submit"
              isDisabled={!canSave}
              isLoading={saving}
              label="Save"
              variant="primary"
            />
          </Stack>
        </form>
      </Stack>

      <WorkspaceDangerZone workspace={workspace} />
    </Stack>
  );
}

function WorkspaceDangerZone({ workspace }: { workspace: Workspace }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [isOpen, setIsOpen] = useState(false);
  const [typedName, setTypedName] = useState("");
  const [error, setError] = useState<string>();
  const [isDeleting, setIsDeleting] = useState(false);

  function setDialogOpen(open: boolean) {
    if (!open && isDeleting) return;
    setIsOpen(open);
    if (!open) {
      setTypedName("");
      setError(undefined);
    }
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isDeleting || typedName !== workspace.name) return;

    setIsDeleting(true);
    setError(undefined);
    try {
      await deleteWorkspace(workspace.id);
      setDialogOpen(false);
      let remainingWorkspaces: Workspace[] = [];
      try {
        remainingWorkspaces = await queryClient.fetchQuery({ ...workspacesQuery, staleTime: 0 });
      } catch {
        remainingWorkspaces = (
          queryClient.getQueryData<Workspace[]>(workspacesQuery.queryKey) ?? []
        ).filter((entry) => entry.id !== workspace.id);
        queryClient.setQueryData<Workspace[]>(workspacesQuery.queryKey, remainingWorkspaces);
      }
      const personalWorkspace = remainingWorkspaces.find((entry) => entry.kind === "personal");

      if (personalWorkspace !== undefined) {
        await navigate({
          to: "/workspaces/$workspaceId",
          params: { workspaceId: personalWorkspace.id },
          replace: true,
        });
      } else {
        await navigate({ to: "/", replace: true });
      }

      queryClient.removeQueries({ queryKey: workspaceQuery(workspace.id).queryKey });
      queryClient.removeQueries({ queryKey: workspaceHistoryQuery(workspace.id).queryKey });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: myWorkQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: notificationsQueryKey }),
        queryClient.invalidateQueries({ queryKey: inboxQueryKey }),
      ]);
      toast({ body: `Deleted workspace "${workspace.name}".` });
    } catch (cause) {
      setError(
        cause instanceof ApiProblemError && cause.code === "workspace_has_active_work"
          ? "Active Work sessions or non-ended Dispatches are still running in this workspace. End or wait for that work to finish, then try again."
          : cause instanceof Error
            ? cause.message
            : "Could not delete this workspace.",
      );
    } finally {
      setIsDeleting(false);
    }
  }

  return (
    <>
      <Stack padding={4} gap={3} data-danger-panel="">
        <Heading level={2} color="inherit" data-danger-heading="">
          Danger Zone
        </Heading>
        <Stack direction="horizontal" justify="between" align="center" gap={3} wrap="wrap">
          <Stack gap={0.5} data-row-body="">
            <Text type="label" color="primary">
              Hard-delete workspace
            </Text>
            <Text as="p" type="supporting" color="secondary">
              Permanently deletes all projects, issues, knowledge, invitations, API keys, webhooks,
              runs, and runners. Members keep their accounts and personal workspaces.
            </Text>
          </Stack>
          <Button
            type="button"
            label="Delete workspace"
            icon={<Icon icon={Trash2} />}
            variant="destructive"
            onClick={() => setDialogOpen(true)}
          />
        </Stack>
      </Stack>

      <Dialog
        isOpen={isOpen}
        onOpenChange={setDialogOpen}
        purpose={isDeleting ? "required" : "form"}
        width="30rem"
        padding={4}
      >
        {isOpen && (
          <Stack gap={4}>
            <DialogHeader
              title={`Delete "${workspace.name}"?`}
              subtitle="This action is permanent and cannot be undone."
              onOpenChange={setDialogOpen}
            />
            <Text as="p" color="secondary">
              This permanently deletes the workspace along with all projects, issues, knowledge,
              invitations, API keys, webhooks, runs, and runners inside it. Type the exact workspace
              name to confirm.
            </Text>
            <form onSubmit={(event) => void onSubmit(event)}>
              <Stack gap={3}>
                <TextField
                  label="Type the workspace name to confirm"
                  id="workspace-delete-confirmation"
                  value={typedName}
                  onChange={setTypedName}
                  autoComplete="off"
                  required
                  width="100%"
                />
                {error !== undefined && (
                  <Banner
                    status="error"
                    role="alert"
                    title="Could not delete workspace"
                    description={error}
                    collapsible={false}
                  />
                )}
                <Stack direction="horizontal" hAlign="end" gap={2} wrap="wrap">
                  <Button
                    type="button"
                    label="Cancel"
                    variant="secondary"
                    isDisabled={isDeleting}
                    onClick={() => setDialogOpen(false)}
                  />
                  <Button
                    type="submit"
                    label="Delete workspace"
                    variant="destructive"
                    isLoading={isDeleting}
                    isDisabled={isDeleting || typedName !== workspace.name}
                  />
                </Stack>
              </Stack>
            </form>
          </Stack>
        )}
      </Dialog>
    </>
  );
}
