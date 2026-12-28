import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { MoreMenu } from "@astryxdesign/core/MoreMenu";
import type { PowerSearchFilter } from "@astryxdesign/core/PowerSearch";
import { Section } from "@astryxdesign/core/Section";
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
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import type { AgentIntakeStatus } from "@orrery/contract";
import {
  FallbackPolicy,
  ProjectAccessLevel,
  type Issue,
  type ProjectLabel,
  type IssueStatus,
  type Project,
  type ProjectAccessGrant,
  type ProjectActivityType,
  type ProjectTelemetryWindow,
} from "@orrery/contract";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Plus, Trash2, UserPlus } from "lucide-react";
import type { FormEvent } from "react";
import { memo, useState } from "react";
import {
  AgentIntakeControl,
  countAgentCreatedIssues,
  countIssueScopes,
  deleteProject,
  filterAndSortIssues,
  IssueFilterBar,
  issueMoves,
  IssuePriorityControls,
  issuesQuery,
  type IssueSortKey,
  type IssueStatusScope,
  projectAccessCandidates,
  projectAccessCandidatesQuery,
  issueStatusLabels,
  knowledgeEntriesQuery,
  LabelGroup,
  PriorityBadge,
  projectAccessQuery,
  projectActivityQuery,
  projectLabelsQuery,
  projectQuery,
  projectSettingsKey,
  ProjectTelemetryStrip,
  projectsQuery,
  ProjectLabels,
  removeProjectAccess,
  ResourceLoadError,
  setProjectAccess,
  setProjectAgentIntakeStatus,
  setProjectFallbackPolicy,
  updateProject,
  workspaceTrashProjectsQuery,
} from "../features/projects/index.ts";
import { workspaceHistoryQuery } from "../features/history/index.ts";
import { workspaceRunsQuery } from "../features/runs/index.ts";
import { activeSessionsQuery } from "../features/work-sessions/index.ts";
import { PageFrame } from "../lib/index.ts";
import { ApiProblemError } from "../lib/api.ts";
import { HumanAvatar } from "../lib/avatar.tsx";
import { TextAreaField, TextField } from "../lib/fields.tsx";
import { AgentAvatar } from "../lib/harness.tsx";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";
import { formatFullDateTime, relativeTime } from "../lib/time.ts";
import { workspacesQuery } from "../features/workspaces/index.ts";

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

function summarizeKnowledgeBody(body: string): string {
  const firstLine = body
    .split("\n")
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line.length > 0 && !line.startsWith("```"));
  if (firstLine === undefined) return "";
  return firstLine.length > 140 ? `${firstLine.slice(0, 140)}…` : firstLine;
}

export const Route = createFileRoute("/projects/$projectId")({
  loader: async ({ context, params }) => {
    const project = await context.queryClient.ensureQueryData(projectQuery(params.projectId));
    await Promise.all([
      context.queryClient.ensureQueryData(issuesQuery(project.id)),
      context.queryClient.ensureQueryData(projectLabelsQuery(project.id)),
      context.queryClient.ensureQueryData(knowledgeEntriesQuery(project.id)),
      context.queryClient.ensureQueryData(projectActivityQuery(project.id)),
      context.queryClient.ensureQueryData(workspacesQuery),
      ...(project.accessLevel === "manage" && project.workspaceKind === "shared"
        ? [
            context.queryClient.ensureQueryData(projectAccessQuery(project.id)),
            context.queryClient.ensureQueryData(projectAccessCandidatesQuery(project.id)),
          ]
        : []),
    ]);
  },
  validateSearch: (
    search: Record<string, unknown>,
  ): { tab?: ProjectTab; q?: string; tag?: string } => {
    const result: { tab?: ProjectTab; q?: string; tag?: string } = {};
    if (typeof search.tab === "string" && isProjectTab(search.tab)) result.tab = search.tab;
    if (typeof search.q === "string" && search.q.trim().length > 0) result.q = search.q;
    if (typeof search.tag === "string" && search.tag.trim().length > 0) {
      result.tag = search.tag.trim().toLowerCase();
    }
    return result;
  },
  component: ProjectPage,
  errorComponent: ({ error }) => <ResourceLoadError resource="project" error={error} />,
});

const statusTokenColors: Record<
  IssueStatus,
  "gray" | "blue" | "orange" | "purple" | "green" | "red"
> = {
  backlog: "gray",
  todo: "blue",
  in_progress: "orange",
  review: "purple",
  done: "green",
  cancelled: "red",
};

const activityLabels: Record<ProjectActivityType, string> = {
  project_created: "created the project",
  project_renamed: "renamed the project",
  project_fallback_policy_changed: "changed the project fallback policy",
  project_deleted: "moved the project to Trash",
  project_restored: "restored the project from Trash",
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
  issue_dependency_added: "added a blocker to issue",
  issue_dependency_removed: "removed a blocker from issue",
  issue_link_added: "linked on issue",
  issue_link_removed: "unlinked from issue",
  issue_question_asked: "asked for input on issue",
  issue_question_answered: "answered a question on issue",
  issue_question_paused: "paused a question on issue",
  issue_question_fallback_used: "used an authorized fallback on issue",
  issue_question_follow_up: "added a follow-up to an authorized fallback on issue",
  issue_fallback_policy_override_changed: "changed the fallback policy override on issue",
  issue_stop_requested: "asked the agent to stop on issue",
  issue_session_expired: "lost its claim lease on issue",
  project_label_created: "created a project label",
  project_label_edited: "edited a project label",
  project_label_deleted: "deleted a project label",
  issue_label_added: "labelled issue",
  issue_label_removed: "unlabelled issue",
  issue_parent_changed: "changed the parent of issue",
  issue_deleted: "moved issue to trash",
  issue_restored: "restored issue from trash",
  knowledge_created: "created knowledge",
  knowledge_edited: "edited knowledge",
  knowledge_deleted: "moved knowledge to trash",
  knowledge_restored: "restored knowledge from trash",
};

type ProjectTab = "issues" | "knowledge" | "labels" | "activity" | "settings";

const projectTabs: readonly ProjectTab[] = [
  "issues",
  "knowledge",
  "labels",
  "activity",
  "settings",
];

function isProjectTab(value: string): value is ProjectTab {
  return projectTabs.some((tab) => tab === value);
}

function ProjectPage() {
  const { projectId } = Route.useParams();
  const { data: project } = useSuspenseQuery(projectQuery(projectId));
  const { data: workspaces } = useSuspenseQuery(workspacesQuery);
  const { data: labels } = useSuspenseQuery(projectLabelsQuery(project.id));
  const { data: knowledge } = useSuspenseQuery(knowledgeEntriesQuery(project.id));
  const canContribute = project.accessLevel !== "read";
  const canManage = project.accessLevel === "manage";
  const isWorkspaceOwner = workspaces.some(
    (workspace) => workspace.id === project.workspaceId && workspace.isOwner,
  );
  const owningWorkspace = workspaces.find((workspace) => workspace.id === project.workspaceId);
  const canSeeSettings = canManage || isWorkspaceOwner;
  const navigate = useNavigate();
  const search = Route.useSearch();
  const tab = search.tab ?? "issues";
  const [telemetryWindow, setTelemetryWindow] = useState<ProjectTelemetryWindow>("30d");
  const [knowledgeQueryText, setKnowledgeQueryText] = useState(search.q ?? "");
  const [knowledgeTag, setKnowledgeTag] = useState<string | undefined>(search.tag);
  const activeTab: ProjectTab = tab === "settings" && !canSeeSettings ? "issues" : tab;
  const isCompact = useMediaQuery("(max-width: 62rem)");
  const isPhone = useMediaQuery("(max-width: 40rem)");
  const { data: issues } = useSuspenseQuery({
    ...issuesQuery(project.id),
    refetchInterval: activeTab === "issues" ? 4000 : false,
  });
  const activeKnowledgeFilter =
    knowledgeQueryText.trim().length > 0 || knowledgeTag !== undefined
      ? {
          q: knowledgeQueryText.trim() || undefined,
          tags: knowledgeTag === undefined ? undefined : [knowledgeTag],
        }
      : undefined;
  const filteredKnowledgeQuery = useQuery({
    ...knowledgeEntriesQuery(project.id, activeKnowledgeFilter),
    enabled: activeTab === "knowledge" && activeKnowledgeFilter !== undefined,
  });
  const allKnowledgeTags = Array.from(new Set(knowledge.flatMap((entry) => entry.tags))).toSorted();
  const visibleKnowledge =
    activeKnowledgeFilter === undefined ? knowledge : (filteredKnowledgeQuery.data ?? []);
  function updateKnowledgeSearch(nextQ: string, nextTag: string | undefined) {
    setKnowledgeQueryText(nextQ);
    setKnowledgeTag(nextTag);
    void navigate({
      to: "/projects/$projectId",
      params: { projectId: project.id },
      search: {
        tab: "knowledge",
        ...(nextQ.trim().length > 0 ? { q: nextQ.trim() } : {}),
        ...(nextTag !== undefined ? { tag: nextTag } : {}),
      },
      replace: true,
    });
  }

  const countSummary = `${project.openCount} open · ${project.inReviewCount} in review · ${project.activeAgentCount} active ${project.activeAgentCount === 1 ? "agent" : "agents"}`;
  const showNewIssueHeaderButton =
    canContribute && !(activeTab === "issues" && issues.length === 0);
  const compactOverflowItems = isCompact
    ? [
        ...(isPhone
          ? [
              {
                id: "board",
                label: "Board",
                icon: "viewColumns" as const,
                onClick: () =>
                  void navigate({
                    to: "/board/$projectId",
                    params: { projectId: project.id },
                  }),
              },
            ]
          : []),
        {
          id: "history",
          label: "View history",
          icon: "clock" as const,
          onClick: () =>
            void navigate({
              to: "/history/project/$projectId",
              params: { projectId: project.id },
            }),
        },
        ...(canManage
          ? [
              { type: "divider" as const },
              {
                id: "trash",
                label: "Trash",
                icon: Trash2,
                variant: "destructive" as const,
                onClick: () =>
                  void navigate({
                    to: "/trash/$projectId",
                    params: { projectId: project.id },
                  }),
              },
            ]
          : []),
      ]
    : [];
  const useCompactOverflow = isCompact && (isPhone || canManage);

  return (
    <PageFrame width="detail">
      <PageHeader
        breadcrumbs={[
          <Link
            key="workspace"
            to="/workspaces/$workspaceId"
            params={{ workspaceId: project.workspaceId }}
            color="secondary"
            weight="medium"
          >
            {owningWorkspace?.name ?? "Back to workspace"}
          </Link>,
        ]}
        title={project.name}
        badge={project.key}
        hasDivider={false}
        statusToken={
          <Token
            label={
              project.accessLevel === "manage"
                ? "Manager"
                : project.accessLevel === "contribute"
                  ? "Contributor"
                  : "Read-only"
            }
            color={project.accessLevel === "read" ? "gray" : "blue"}
            size="sm"
            data-project-access-level={project.accessLevel}
          />
        }
        subtitle={
          project.description !== ""
            ? `${project.description} · ${countSummary}`
            : `${countSummary} · Created by ${project.createdBy.displayName}`
        }
        hasCompactActions={isCompact}
        actions={
          isCompact ? (
            <>
              {!isPhone && (
                <Link
                  to="/board/$projectId"
                  params={{ projectId: project.id }}
                  color="secondary"
                  weight="medium"
                  isStandalone
                  data-board-link=""
                >
                  <Stack as="span" direction="horizontal" gap={1} vAlign="center">
                    <Icon icon="viewColumns" size="xsm" aria-hidden="true" />
                    Board
                  </Stack>
                </Link>
              )}
              {!useCompactOverflow && (
                <Link
                  to="/history/project/$projectId"
                  params={{ projectId: project.id }}
                  color="secondary"
                  weight="medium"
                  isStandalone
                >
                  <Stack as="span" direction="horizontal" gap={1} vAlign="center">
                    <Icon icon="clock" size="xsm" aria-hidden="true" />
                    View history
                  </Stack>
                </Link>
              )}
              {showNewIssueHeaderButton && (
                <IconButton
                  label="New issue"
                  tooltip="New issue"
                  icon={<Icon icon={Plus} />}
                  variant="primary"
                  size="sm"
                  data-compact-trigger=""
                  onClick={() =>
                    void navigate({
                      to: "/projects/$projectId/issues/new",
                      params: { projectId: project.id },
                    })
                  }
                />
              )}
              {useCompactOverflow && (
                <MoreMenu
                  label="More project actions"
                  size="sm"
                  variant="ghost"
                  alignment="end"
                  presentation="adaptive"
                  data-project-actions-menu=""
                  data-compact-trigger=""
                  items={compactOverflowItems}
                />
              )}
            </>
          ) : (
            <>
              <Stack direction="horizontal" gap={3} align="center" wrap="wrap">
                {canManage && (
                  <Link
                    to="/trash/$projectId"
                    params={{ projectId: project.id }}
                    color="secondary"
                    weight="medium"
                    isStandalone
                    data-trash-link=""
                  >
                    <Stack as="span" direction="horizontal" gap={1} vAlign="center">
                      <Icon icon={Trash2} size="xsm" aria-hidden="true" />
                      Trash
                    </Stack>
                  </Link>
                )}
                <Link
                  to="/history/project/$projectId"
                  params={{ projectId: project.id }}
                  color="secondary"
                  weight="medium"
                  isStandalone
                >
                  <Stack as="span" direction="horizontal" gap={1} vAlign="center">
                    <Icon icon="clock" size="xsm" aria-hidden="true" />
                    View history
                  </Stack>
                </Link>
                <Link
                  to="/board/$projectId"
                  params={{ projectId: project.id }}
                  color="secondary"
                  weight="medium"
                  isStandalone
                  data-board-link=""
                >
                  <Stack as="span" direction="horizontal" gap={1} vAlign="center">
                    <Icon icon="viewColumns" size="xsm" aria-hidden="true" />
                    Board
                  </Stack>
                </Link>
              </Stack>
              {showNewIssueHeaderButton && (
                <Button
                  type="button"
                  label="New issue"
                  icon={<Icon icon={Plus} />}
                  variant="primary"
                  size="sm"
                  onClick={() =>
                    void navigate({
                      to: "/projects/$projectId/issues/new",
                      params: { projectId: project.id },
                    })
                  }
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
            if (isProjectTab(value)) {
              void navigate({
                to: "/projects/$projectId",
                params: { projectId: project.id },
                search: value === "issues" ? {} : { tab: value },
                replace: true,
              });
            }
          }}
          role="tablist"
          aria-label="Project sections"
          size="sm"
          hasDivider
        >
          <Tab
            value="issues"
            label="Issues"
            panelId="panel-issues"
            {...(issues.length > 0 ? { endContent: <Badge label={issues.length} /> } : {})}
          />
          <Tab
            value="knowledge"
            label="Knowledge"
            panelId="panel-knowledge"
            {...(knowledge.length > 0 ? { endContent: <Badge label={knowledge.length} /> } : {})}
          />
          <Tab
            value="labels"
            label="Labels"
            panelId="panel-labels"
            {...(labels.length > 0 ? { endContent: <Badge label={labels.length} /> } : {})}
          />
          <Tab value="activity" label="Activity" panelId="panel-activity" />
          {canSeeSettings && <Tab value="settings" label="Settings" panelId="panel-settings" />}
        </TabList>
      </Stack>

      <IssuesPanel key={project.id} active={activeTab === "issues"}>
        <ProjectIssues project={project} issues={issues} labels={labels} />
      </IssuesPanel>

      {activeTab === "knowledge" && (
        <section id="panel-knowledge" role="tabpanel">
          <Stack gap={3}>
            <Stack
              direction="horizontal"
              gap={2}
              wrap={isCompact ? "nowrap" : "wrap"}
              justify="between"
              align={isCompact ? "start" : "center"}
            >
              <Stack gap={0.5} data-section-header-title="">
                <Heading level={2} color="inherit">
                  Knowledge
                </Heading>
                <Text as="p" type="supporting" color="secondary">
                  Project memory indexed with Postgres full-text search for humans and agents.
                </Text>
              </Stack>
              {canContribute &&
                knowledge.length > 0 &&
                (isCompact ? (
                  <IconButton
                    label="New entry"
                    tooltip="New entry"
                    icon={<Icon icon={Plus} />}
                    variant="primary"
                    size="sm"
                    data-compact-trigger=""
                    href={`/projects/${project.id}/knowledge/new`}
                    data-new-knowledge=""
                  />
                ) : (
                  <Button
                    type="button"
                    label="New entry"
                    icon={<Icon icon={Plus} />}
                    variant="primary"
                    size="sm"
                    href={`/projects/${project.id}/knowledge/new`}
                    data-new-knowledge=""
                  />
                ))}
            </Stack>

            {knowledge.length > 0 && (
              <Stack direction="horizontal" gap={2} justify="between" align="end" wrap="wrap">
                <TextField
                  label="Search knowledge"
                  isLabelHidden
                  id="knowledge-search"
                  value={knowledgeQueryText}
                  onChange={(value) => updateKnowledgeSearch(value, knowledgeTag)}
                  placeholder="Full-text search knowledge docs (FTS)…"
                  hasClear
                  width="min(100%, 24rem)"
                />
                {allKnowledgeTags.length > 0 && (
                  <Stack
                    direction="horizontal"
                    gap={1.5}
                    wrap="nowrap"
                    align="center"
                    data-filter-scroll="inline"
                    role="group"
                    aria-label="Filter knowledge by tag"
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant={knowledgeTag === undefined ? "primary" : "secondary"}
                      label={`All (${knowledge.length})`}
                      onClick={() => updateKnowledgeSearch(knowledgeQueryText, undefined)}
                    />
                    {allKnowledgeTags.map((tag) => (
                      <Button
                        key={tag}
                        type="button"
                        size="sm"
                        variant={knowledgeTag === tag ? "primary" : "secondary"}
                        label={tag}
                        data-knowledge-filter-tag={tag}
                        onClick={() =>
                          updateKnowledgeSearch(
                            knowledgeQueryText,
                            knowledgeTag === tag ? undefined : tag,
                          )
                        }
                      />
                    ))}
                  </Stack>
                )}
              </Stack>
            )}

            {knowledge.length === 0 ? (
              <Stack paddingInline={4} paddingBlock={6}>
                <EmptyState
                  title="No knowledge entries yet"
                  description="Capture architecture notes and decisions for humans and agents."
                  headingLevel={2}
                  actions={
                    canContribute ? (
                      <Button
                        label="New entry"
                        icon={<Icon icon={Plus} />}
                        variant="primary"
                        href={`/projects/${project.id}/knowledge/new`}
                        data-new-knowledge=""
                      />
                    ) : undefined
                  }
                />
              </Stack>
            ) : filteredKnowledgeQuery.isPending && activeKnowledgeFilter !== undefined ? (
              <Stack paddingInline={4} paddingBlock={6}>
                <Text as="p" display="block" type="supporting" role="status">
                  Searching knowledge…
                </Text>
              </Stack>
            ) : visibleKnowledge.length === 0 ? (
              <Stack paddingInline={4} paddingBlock={6}>
                <EmptyState
                  title="No matching documents"
                  description="Try adjusting or clearing your search query or tag filter."
                  headingLevel={2}
                  actions={
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      label="Clear filters"
                      onClick={() => updateKnowledgeSearch("", undefined)}
                    />
                  }
                />
              </Stack>
            ) : (
              <Stack data-direction-panel="">
                <Stack role="list" aria-label="Knowledge documents" data-row-list="">
                  {visibleKnowledge.map((entry) => {
                    const excerpt = summarizeKnowledgeBody(entry.body);
                    return (
                      <Stack
                        key={entry.id}
                        role="listitem"
                        direction="horizontal"
                        align="start"
                        justify="between"
                        gap={3}
                        paddingInline={4}
                        paddingBlock={3}
                        data-row-item=""
                        data-interactive="true"
                        data-row-clickable=""
                        data-wrap-mobile="true"
                        data-knowledge-id={entry.id}
                        onClick={(event) => {
                          if (
                            event.target instanceof Element &&
                            event.target.closest("a, button")
                          ) {
                            return;
                          }
                          const link = event.currentTarget.querySelector<HTMLAnchorElement>(
                            `a[href="/knowledge/${entry.id}"]`,
                          );
                          link?.click();
                        }}
                      >
                        <Stack gap={1.5} data-row-body="">
                          <Link
                            to="/knowledge/$entryId"
                            params={{ entryId: entry.id }}
                            color="primary"
                            weight="semibold"
                          >
                            {entry.title}
                          </Link>
                          {excerpt !== "" && (
                            <Text
                              as="p"
                              type="supporting"
                              size="xsm"
                              color="secondary"
                              maxLines={2}
                            >
                              {excerpt}
                            </Text>
                          )}
                          {entry.tags.length > 0 && (
                            <Stack direction="horizontal" gap={1} wrap="wrap">
                              {entry.tags.map((tag) => (
                                <Token
                                  key={tag}
                                  label={tag}
                                  color="gray"
                                  size="sm"
                                  onClick={() => updateKnowledgeSearch(knowledgeQueryText, tag)}
                                />
                              ))}
                            </Stack>
                          )}
                        </Stack>
                        <Stack
                          direction="horizontal"
                          gap={2}
                          align="center"
                          wrap="wrap"
                          data-row-actions=""
                        >
                          <Text as="span" type="supporting" size="xsm" color="secondary">
                            {entry.updatedBy.displayName} ·{" "}
                            <time
                              dateTime={entry.updatedAt}
                              title={formatFullDateTime(entry.updatedAt)}
                            >
                              {relativeTime(entry.updatedAt)}
                            </time>
                          </Text>
                          <Button
                            variant="secondary"
                            size="sm"
                            label="Read"
                            href={`/knowledge/${entry.id}`}
                          />
                        </Stack>
                      </Stack>
                    );
                  })}
                </Stack>
              </Stack>
            )}
          </Stack>
        </section>
      )}

      {activeTab === "labels" && (
        <section id="panel-labels" role="tabpanel">
          <ProjectLabels projectId={project.id} labels={labels} canContribute={canContribute} />
        </section>
      )}

      {activeTab === "activity" && (
        <section id="panel-activity" role="tabpanel">
          <Stack gap={4}>
            <ProjectTelemetryStrip
              projectId={project.id}
              window={telemetryWindow}
              onWindowChange={setTelemetryWindow}
            />
            <Activity projectId={project.id} />
          </Stack>
        </section>
      )}

      {activeTab === "settings" && canSeeSettings && (
        <section id="panel-settings" role="tabpanel">
          <Stack gap={3}>
            {canManage && (
              <ProjectSettings
                key={projectSettingsKey(project)}
                project={project}
                questionDeadlineMinutes={owningWorkspace?.questionDeadlineMinutes}
              />
            )}
            {canManage && project.workspaceKind === "shared" && (
              <ProjectAccess projectId={project.id} />
            )}
            {isWorkspaceOwner && <ProjectDangerZone project={project} />}
          </Stack>
        </section>
      )}
    </PageFrame>
  );
}

// Defer the list on direct links to other tabs. After the first visit keep
// its controls mounted so a tab switch doesn't rebuild every issue row.
function IssuesPanel({ active, children }: { active: boolean; children: React.ReactNode }) {
  const [visited, setVisited] = useState(active);
  if (!visited && !active) return null;
  if (!visited) setVisited(true);
  return (
    <section id="panel-issues" role="tabpanel" inert={!active} aria-hidden={!active}>
      {children}
    </section>
  );
}

const ProjectIssues = memo(function ProjectIssues({
  project,
  issues,
  labels,
}: {
  project: Project;
  issues: Issue[];
  labels: ProjectLabel[];
}) {
  const navigate = useNavigate();
  const canContribute = project.accessLevel !== "read";
  const { data: sessions = [] } = useQuery(activeSessionsQuery(project.workspaceId));
  const { data: runs = [] } = useQuery(workspaceRunsQuery(project.workspaceId));
  const sessionsByIssue = new Map(
    sessions
      .filter((session) => session.projectId === project.id && session.status === "active")
      .map((session) => [session.issueId, session]),
  );
  const runsById = new Map(runs.map((run) => [run.id, run]));
  const [issueScope, setIssueScope] = useState<IssueStatusScope>("all");
  const [issueFilters, setIssueFilters] = useState<PowerSearchFilter[]>([]);
  const [issueSort, setIssueSort] = useState<IssueSortKey>("priority");
  const [agentCreatedOnly, setAgentCreatedOnly] = useState(false);
  const activeSessionIssueIds = new Set(sessionsByIssue.keys());
  const moves = issueMoves(issues);
  const issueScopeCounts = countIssueScopes(issues);
  const agentCreatedIssueCount = countAgentCreatedIssues(issues);
  const visibleIssues = filterAndSortIssues({
    issues,
    scope: issueScope,
    filters: issueFilters,
    sort: issueSort,
    activeSessionIssueIds,
    agentCreatedOnly,
  });
  function resetIssueFilters() {
    setIssueScope("all");
    setIssueFilters([]);
    setIssueSort("priority");
    setAgentCreatedOnly(false);
  }
  return (
    <>
      {issues.length === 0 ? (
        <Stack paddingInline={4} paddingBlock={6}>
          <EmptyState
            title="No issues yet"
            description="Create your first issue or open the Board to start staging work."
            icon={<Icon icon="viewColumns" size="lg" />}
            headingLevel={2}
            actions={
              canContribute ? (
                <Button
                  label="New issue"
                  icon={<Icon icon={Plus} />}
                  variant="primary"
                  onClick={() =>
                    void navigate({
                      to: "/projects/$projectId/issues/new",
                      params: { projectId: project.id },
                    })
                  }
                />
              ) : undefined
            }
          />
        </Stack>
      ) : (
        <Stack gap={3}>
          <IssueFilterBar
            issues={issues}
            labels={labels}
            scope={issueScope}
            onScopeChange={setIssueScope}
            filters={issueFilters}
            onFiltersChange={setIssueFilters}
            sort={issueSort}
            onSortChange={setIssueSort}
            counts={issueScopeCounts}
            agentCreatedOnly={agentCreatedOnly}
            onAgentCreatedOnlyChange={setAgentCreatedOnly}
            agentCreatedCount={agentCreatedIssueCount}
            filteredCount={visibleIssues.length}
            onReset={resetIssueFilters}
          />
          {visibleIssues.length === 0 ? (
            <Stack paddingInline={4} paddingBlock={6}>
              <EmptyState
                title="No matching issues"
                description="Try adjusting or clearing your filters to see more issues."
                headingLevel={2}
                actions={
                  <Button
                    type="button"
                    label="Clear filters"
                    variant="secondary"
                    size="sm"
                    onClick={resetIssueFilters}
                  />
                }
              />
            </Stack>
          ) : (
            <Stack data-direction-panel="">
              <Stack role="list" aria-label="Project issues" data-row-list="" data-project-rows="">
                {visibleIssues.map((issue) => {
                  const session = sessionsByIssue.get(issue.id);
                  const run = session === undefined ? undefined : runsById.get(session.runId);
                  const assignee = issue.assignee;
                  // The assignee is always a human now, so a live session
                  // always shows the Agent that is executing.
                  const showWorkingAgent = session !== undefined && run !== undefined;

                  return (
                    <Stack
                      key={issue.id}
                      role="listitem"
                      gap={1}
                      paddingBlock={2}
                      paddingInline={4}
                      data-row-item=""
                      data-interactive="true"
                      data-issue-id={issue.id}
                    >
                      <Stack
                        direction="horizontal"
                        gap={1.5}
                        vAlign="center"
                        wrap="wrap"
                        data-row-body=""
                      >
                        <Text
                          as="span"
                          type="supporting"
                          size="xsm"
                          color="secondary"
                          data-issue-identifier={issue.identifier}
                        >
                          {issue.identifier}
                        </Text>
                        <Token
                          label={issueStatusLabels[issue.status]}
                          color={statusTokenColors[issue.status]}
                          size="sm"
                          data-issue-status={issue.status}
                        />
                        {issue.priority !== "none" && <PriorityBadge priority={issue.priority} />}
                      </Stack>
                      <Stack direction="horizontal" gap={1} vAlign="center" data-row-actions="">
                        <Stack
                          as="span"
                          direction="horizontal"
                          align="center"
                          justify="center"
                          data-issue-assignee-slot=""
                          {...(assignee === null ? { "aria-hidden": true } : {})}
                        >
                          {assignee !== null && (
                            <Stack
                              as="span"
                              direction="horizontal"
                              vAlign="center"
                              data-issue-assignee=""
                            >
                              <HumanAvatar
                                name={assignee.displayName}
                                avatarUrl={assignee.avatarUrl}
                                size="xsm"
                              />
                              <VisuallyHidden>{assignee.displayName}</VisuallyHidden>
                            </Stack>
                          )}
                        </Stack>
                        <Stack
                          as="span"
                          direction="horizontal"
                          align="center"
                          justify="center"
                          data-working-agent-slot=""
                          {...(showWorkingAgent ? {} : { "aria-hidden": true, "data-empty": "" })}
                        >
                          {showWorkingAgent && (
                            <Stack
                              as="span"
                              direction="horizontal"
                              vAlign="center"
                              data-working-agent=""
                            >
                              <AgentAvatar name={run.agentName} harness={run.harness} size={18} />
                              <VisuallyHidden>{run.agentName}</VisuallyHidden>
                            </Stack>
                          )}
                        </Stack>
                        {canContribute && (
                          <IssuePriorityControls issue={issue} moves={moves.get(issue.id)!} />
                        )}
                      </Stack>
                      <Stack hAlign="start" gap={1.5} data-row-body="" data-project-title="">
                        <Link
                          to="/issues/$issueId"
                          params={{ issueId: issue.id }}
                          color="primary"
                          weight="medium"
                          title={issue.title}
                        >
                          {issue.title}
                        </Link>
                        <LabelGroup labels={issue.labels} />
                      </Stack>
                    </Stack>
                  );
                })}
              </Stack>
            </Stack>
          )}
        </Stack>
      )}
    </>
  );
});

function ProjectDangerZone({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [isOpen, setIsOpen] = useState(false);
  const [typedName, setTypedName] = useState("");
  const [error, setError] = useState<string>();
  const [isDeleting, setIsDeleting] = useState(false);

  function setDialogOpen(open: boolean) {
    setIsOpen(open);
    if (!open) {
      setTypedName("");
      setError(undefined);
    }
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isDeleting || typedName !== project.name) return;

    setIsDeleting(true);
    setError(undefined);
    try {
      await deleteProject(project.id);
      setDialogOpen(false);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: projectsQuery(project.workspaceId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: workspaceTrashProjectsQuery(project.workspaceId).queryKey,
        }),
        queryClient.invalidateQueries({ queryKey: workspacesQuery.queryKey }),
        queryClient.invalidateQueries({
          queryKey: workspaceHistoryQuery(project.workspaceId).queryKey,
        }),
      ]);
      await navigate({
        to: "/workspaces/$workspaceId",
        params: { workspaceId: project.workspaceId },
      });
      queryClient.removeQueries({ queryKey: projectQuery(project.id).queryKey });
      toast({ body: `Moved "${project.name}" to Workspace Trash.` });
    } catch (cause) {
      setError(
        cause instanceof ApiProblemError && cause.code === "project_active_work_exists"
          ? "Active Work sessions or non-ended Dispatches are still using this project. End or wait for that work to finish, then try again."
          : cause instanceof Error
            ? cause.message
            : "Could not move this project to Trash.",
      );
    } finally {
      setIsDeleting(false);
    }
  }

  return (
    <>
      <Stack padding={4} gap={3} data-danger-panel="">
        <Heading level={2} color="inherit" data-danger-heading="">
          Transfer &amp; Danger Zone
        </Heading>
        <Stack direction="horizontal" justify="between" align="center" gap={3} wrap="wrap">
          <Stack gap={0.5} data-row-body="">
            <Text type="label" color="primary">
              Transfer project
            </Text>
            <Text as="p" type="supporting" color="secondary">
              Two-phase transfer supports moving {project.name} to another workspace you own or to
              another owner&apos;s workspace once authorized.
            </Text>
          </Stack>
          <Text type="supporting" size="xsm" color="secondary">
            Via API / owner transfer
          </Text>
        </Stack>
        <Divider />
        <Stack direction="horizontal" justify="between" align="center" gap={3} wrap="wrap">
          <Stack gap={0.5} data-row-body="">
            <Text type="label" color="primary">
              Move project to trash
            </Text>
            <Text as="p" type="supporting" color="secondary">
              Soft-deletes the project and its contents for 30 days before permanent removal.
            </Text>
          </Stack>
          <Button
            type="button"
            label="Move to Trash"
            icon={<Icon icon={Trash2} />}
            variant="destructive"
            onClick={() => setDialogOpen(true)}
          />
        </Stack>
      </Stack>

      <Dialog isOpen={isOpen} onOpenChange={setDialogOpen} purpose="form" width="30rem" padding={4}>
        <Stack gap={4}>
          <DialogHeader
            title={`Move "${project.name}" to Trash?`}
            subtitle="The project stays recoverable for 30 days."
            onOpenChange={setDialogOpen}
          />
          <Text as="p" color="secondary">
            This moves the project, its issues, and its knowledge to Trash. Type the exact project
            name to confirm.
          </Text>
          <form onSubmit={(event) => void onSubmit(event)}>
            <Stack gap={3}>
              <TextField
                label="Type the project name to confirm"
                id="project-trash-confirmation"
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
                  title="Could not move project to Trash"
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
                  label="Move to Trash"
                  variant="destructive"
                  isLoading={isDeleting}
                  isDisabled={isDeleting || typedName !== project.name}
                />
              </Stack>
            </Stack>
          </form>
        </Stack>
      </Dialog>
    </>
  );
}

function ProjectSettings({
  project,
  questionDeadlineMinutes,
}: {
  project: Project;
  questionDeadlineMinutes: number | undefined;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description);
  const [fallbackPolicy, setFallbackPolicy] = useState<FallbackPolicy>(project.fallbackPolicy);
  const [agentIntakeStatus, setAgentIntakeStatus] = useState<AgentIntakeStatus>(
    project.agentIntakeStatus,
  );
  const [error, setError] = useState<string>();
  const [policyError, setPolicyError] = useState<string>();
  const [intakeError, setIntakeError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [savingIntake, setSavingIntake] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(undefined);
    try {
      const updated = await updateProject(project.id, { name, description });
      queryClient.setQueryData(projectQuery(project.id).queryKey, updated);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: projectActivityQuery(project.id).queryKey }),
        queryClient.invalidateQueries({ queryKey: projectsQuery(project.workspaceId).queryKey }),
      ]);
      toast({ body: "Project settings saved." });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the project.");
    } finally {
      setSaving(false);
    }
  }

  async function onPolicyChange(next: FallbackPolicy) {
    setFallbackPolicy(next);
    setSavingPolicy(true);
    setPolicyError(undefined);
    try {
      const updated = await setProjectFallbackPolicy(project.id, { fallbackPolicy: next });
      queryClient.setQueryData(projectQuery(project.id).queryKey, updated);
      await queryClient.invalidateQueries({
        queryKey: projectActivityQuery(project.id).queryKey,
      });
      toast({ body: "Fallback policy updated." });
    } catch (cause) {
      setFallbackPolicy(project.fallbackPolicy);
      setPolicyError(cause instanceof Error ? cause.message : "Could not update fallback policy.");
    } finally {
      setSavingPolicy(false);
    }
  }

  async function onAgentIntakeChange(next: AgentIntakeStatus) {
    setAgentIntakeStatus(next);
    setSavingIntake(true);
    setIntakeError(undefined);
    try {
      const updated = await setProjectAgentIntakeStatus(project.id, { agentIntakeStatus: next });
      queryClient.setQueryData(projectQuery(project.id).queryKey, updated);
      toast({ body: "Agent intake updated." });
    } catch (cause) {
      setAgentIntakeStatus(project.agentIntakeStatus);
      setIntakeError(cause instanceof Error ? cause.message : "Could not update agent intake.");
    } finally {
      setSavingIntake(false);
    }
  }

  return (
    <Section padding={4}>
      <Stack gap={4}>
        <Stack gap={3}>
          <Heading level={2} color="inherit">
            Project settings
          </Heading>
          <form onSubmit={(event) => void onSubmit(event)}>
            <Stack gap={3} hAlign="start">
              <TextField
                label="Project name"
                id="project-rename"
                htmlName="name"
                value={name}
                onChange={setName}
                required
                maxLength={120}
                width="min(100%, 28rem)"
              />
              <TextAreaField
                label="Description"
                id="project-description"
                htmlName="description"
                value={description}
                onChange={setDescription}
                isOptional
                rows={3}
                maxLength={350}
                htmlMaxLength={350}
                placeholder="What is this project about?"
                width="min(100%, 28rem)"
              />
              {error !== undefined && (
                <Banner
                  status="error"
                  role="alert"
                  title="Could not save project"
                  description={error}
                />
              )}
              <Button
                type="submit"
                isDisabled={saving}
                isLoading={saving}
                label="Save project"
                variant="primary"
              />
            </Stack>
          </form>
        </Stack>

        <Divider />

        <Stack gap={2} hAlign="start">
          <Heading level={3} color="inherit">
            Agent question fallback policy
          </Heading>
          <Text as="p" display="block" type="supporting">
            Controls what happens when an agent question reaches the workspace&apos;s{" "}
            {questionDeadlineMinutes !== undefined
              ? `${formatDeadlineMinutes(questionDeadlineMinutes)} `
              : ""}
            response deadline without a human answer.
          </Text>
          <Selector
            label="Default fallback policy"
            id="project-fallback-policy"
            width="100%"
            value={fallbackPolicy}
            isDisabled={savingPolicy}
            onChange={(value) => {
              const parsed = FallbackPolicy.safeParse(value);
              if (parsed.success && parsed.data !== project.fallbackPolicy) {
                void onPolicyChange(parsed.data);
              }
            }}
            options={[
              {
                value: "require_human",
                label: "Require human answer (pause at deadline)",
              },
              {
                value: "fallback_allowed",
                label: "Allow proposed fallback (continue at deadline)",
              },
            ]}
          />
          {policyError !== undefined && (
            <Banner
              status="error"
              role="alert"
              title="Could not update policy"
              description={policyError}
            />
          )}
        </Stack>

        <Stack gap={2} hAlign="start">
          <Heading level={3} color="inherit">
            Agent intake
          </Heading>
          <Text as="p" display="block" type="supporting">
            Default status for issues agents create without an explicit status. Stage them in
            Backlog for triage, or let them start ready in Todo.
          </Text>
          <AgentIntakeControl
            value={agentIntakeStatus}
            isDisabled={savingIntake}
            onChange={(next) => {
              if (next !== project.agentIntakeStatus) {
                void onAgentIntakeChange(next);
              }
            }}
          />
          {intakeError !== undefined && (
            <Banner
              status="error"
              role="alert"
              title="Could not update agent intake"
              description={intakeError}
            />
          )}
        </Stack>
      </Stack>
    </Section>
  );
}

function ProjectAccess({ projectId }: { projectId: string }) {
  const { data: grants } = useSuspenseQuery(projectAccessQuery(projectId));
  const { data: eligibleMembers } = useSuspenseQuery(projectAccessCandidatesQuery(projectId));
  const candidates = projectAccessCandidates(
    eligibleMembers,
    grants.map((grant) => grant.humanId),
  );
  const queryClient = useQueryClient();
  const toast = useToast();
  const [email, setEmail] = useState("");
  const [level, setLevel] = useState<ProjectAccessLevel>("read");
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [updatingHumanId, setUpdatingHumanId] = useState<string>();
  const [confirmRevoke, setConfirmRevoke] = useState<ProjectAccessGrant>();

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: projectAccessQuery(projectId).queryKey }),
      queryClient.invalidateQueries({ queryKey: projectAccessCandidatesQuery(projectId).queryKey }),
    ]);
  }

  async function onGrant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(undefined);
    try {
      await setProjectAccess(projectId, { email, level });
      setEmail("");
      await refresh();
      toast({ body: `Granted ${level} access to ${email}.` });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not grant access.");
    } finally {
      setSaving(false);
    }
  }

  async function onChangeLevel(grant: ProjectAccessGrant, nextLevel: ProjectAccessLevel) {
    setUpdatingHumanId(grant.humanId);
    setError(undefined);
    try {
      await setProjectAccess(projectId, { email: grant.email, level: nextLevel });
      await refresh();
      toast({ body: `Updated ${grant.email} to ${nextLevel}.` });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not update access level.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setUpdatingHumanId(undefined);
    }
  }

  async function onRevoke(grant: ProjectAccessGrant) {
    setUpdatingHumanId(grant.humanId);
    setError(undefined);
    try {
      await removeProjectAccess(projectId, grant.humanId);
      setConfirmRevoke(undefined);
      await refresh();
      toast({ body: `Revoked access for ${grant.email}.` });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not revoke access.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setUpdatingHumanId(undefined);
    }
  }

  return (
    <Section padding={4}>
      <Stack gap={3}>
        <Heading level={2} color="inherit">
          Project access
        </Heading>
        {grants.length === 0 ? (
          <EmptyState
            title="No explicit project grants"
            description="Workspace owners always have manage access. Add workspace members below to grant read, contribute, or manage access."
            isCompact
            headingLevel={3}
          />
        ) : (
          <Table aria-label="Project access grants">
            <TableHeader>
              <TableRow>
                <TableHeaderCell>Member</TableHeaderCell>
                <TableHeaderCell>Access level</TableHeaderCell>
                <TableHeaderCell>Granted by</TableHeaderCell>
                <TableHeaderCell>Actions</TableHeaderCell>
              </TableRow>
            </TableHeader>
            <TableBody>
              {grants.map((grant) => (
                <TableRow key={grant.humanId} data-project-access-for={grant.email}>
                  <TableCell data-nowrap="">
                    <Text type="body" weight="semibold" color="primary" data-nowrap="">
                      {grant.email}
                    </Text>
                  </TableCell>
                  <TableCell data-nowrap="">
                    <Stack
                      direction="horizontal"
                      gap={1.5}
                      vAlign="center"
                      wrap="nowrap"
                      data-access-level={grant.level}
                    >
                      <Selector
                        label={`Permission for ${grant.email}`}
                        isLabelHidden
                        id={`access-level-${grant.humanId}`}
                        size="sm"
                        variant="ghost"
                        value={grant.level}
                        isDisabled={saving || updatingHumanId !== undefined}
                        onChange={(value) => {
                          const parsed = ProjectAccessLevel.safeParse(value);
                          if (parsed.success && parsed.data !== grant.level) {
                            void onChangeLevel(grant, parsed.data);
                          }
                        }}
                        options={[
                          { value: "read", label: "Read" },
                          { value: "contribute", label: "Contribute" },
                          { value: "manage", label: "Manage" },
                        ]}
                      />
                    </Stack>
                  </TableCell>
                  <TableCell data-nowrap="">
                    <Text type="supporting" color="secondary" data-nowrap="">
                      {grant.grantedBy.email}
                    </Text>
                  </TableCell>
                  <TableCell data-nowrap="">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => setConfirmRevoke(grant)}
                      isDisabled={saving || updatingHumanId !== undefined}
                      label="Revoke access"
                      variant="destructive"
                    />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}

        <Divider />

        <Heading level={3} color="inherit">
          Grant project access
        </Heading>
        {error !== undefined && (
          <Banner status="error" role="alert" title="Could not update access" description={error} />
        )}
        {candidates.length === 0 ? (
          <EmptyState
            title="All workspace members already have access to this project."
            description="When someone new joins the workspace, you can grant them access here."
            isCompact
            headingLevel={4}
          />
        ) : (
          <form onSubmit={(event) => void onGrant(event)}>
            <Stack gap={3} hAlign="start">
              <Stack direction="horizontal" gap={2} wrap="wrap" vAlign="end">
                <Selector
                  label="Member"
                  id="access-member"
                  htmlName="email"
                  hasSearch
                  searchPlaceholder="Search workspace members"
                  placeholder="Choose a workspace member"
                  value={email}
                  onChange={setEmail}
                  isRequired
                  isDisabled={saving}
                  options={candidates.map((candidate) => ({
                    value: candidate.email,
                    label: candidate.label,
                    description: candidate.displayName === null ? undefined : candidate.email,
                    icon: (
                      <HumanAvatar
                        name={candidate.label}
                        avatarUrl={candidate.avatarUrl}
                        size="xsm"
                      />
                    ),
                  }))}
                  width="min(100%, 22rem)"
                />
                <Selector
                  label="Access level"
                  id="access-level"
                  htmlName="level"
                  value={level}
                  onChange={(value) => {
                    const next = ProjectAccessLevel.safeParse(value);
                    if (next.success) setLevel(next.data);
                  }}
                  options={[
                    { value: "read", label: "Read" },
                    { value: "contribute", label: "Contribute" },
                    { value: "manage", label: "Manage" },
                  ]}
                />
              </Stack>
              <Button
                type="submit"
                isDisabled={saving}
                isLoading={saving}
                label="Grant access"
                icon={<Icon icon={UserPlus} />}
                variant="primary"
              />
            </Stack>
          </form>
        )}
      </Stack>

      <AlertDialog
        isOpen={confirmRevoke !== undefined}
        onOpenChange={(open) => {
          if (!open) setConfirmRevoke(undefined);
        }}
        title="Revoke project access?"
        description={
          confirmRevoke === undefined
            ? "Revoke access?"
            : `${confirmRevoke.email} will lose explicit ${confirmRevoke.level} access to this project.`
        }
        actionLabel="Revoke access"
        actionVariant="destructive"
        isActionLoading={confirmRevoke !== undefined && updatingHumanId === confirmRevoke.humanId}
        onAction={() => {
          if (confirmRevoke !== undefined) void onRevoke(confirmRevoke);
        }}
      />
    </Section>
  );
}

function Activity({ projectId }: { projectId: string }) {
  const { data: activity } = useSuspenseQuery(projectActivityQuery(projectId));
  if (activity.length === 0) {
    return (
      <Stack paddingInline={4} paddingBlock={6}>
        <EmptyState title="No activity yet" headingLevel={2} />
      </Stack>
    );
  }
  return (
    <Section padding={4}>
      <Stack gap={3}>
        <Heading level={2} color="inherit">
          Project activity
        </Heading>
        <Table aria-label="Project activity">
          <TableHeader>
            <TableRow>
              <TableHeaderCell>Activity</TableHeaderCell>
              <TableHeaderCell>When</TableHeaderCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            {activity.map((event) => {
              const target =
                event.issueId !== null ? (
                  <Link to="/issues/$issueId" params={{ issueId: event.issueId }}>
                    {event.summary}
                  </Link>
                ) : event.knowledgeEntryId !== null ? (
                  <Link to="/knowledge/$entryId" params={{ entryId: event.knowledgeEntryId }}>
                    {event.summary}
                  </Link>
                ) : (
                  <>“{event.summary}”</>
                );

              return (
                <TableRow key={event.id} data-activity-type={event.type}>
                  <TableCell>
                    <Stack direction="horizontal" gap={1.5} vAlign="center">
                      <HumanAvatar
                        name={event.actor.displayName}
                        avatarUrl={event.actor.avatarUrl}
                        size="sm"
                      />
                      <Text type="body" color="primary">
                        <strong>{event.actor.displayName}</strong> {activityLabels[event.type]}{" "}
                        {target}
                      </Text>
                    </Stack>
                  </TableCell>
                  <TableCell>
                    <Text type="supporting" color="secondary">
                      <time dateTime={event.createdAt} title={formatFullDateTime(event.createdAt)}>
                        {relativeTime(event.createdAt)}
                      </time>
                    </Text>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Stack>
    </Section>
  );
}
