import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { MultiSelector } from "@astryxdesign/core/MultiSelector";
import { Selector } from "@astryxdesign/core/Selector";
import { Stack } from "@astryxdesign/core/Stack";
import { useToast } from "@astryxdesign/core/Toast";
import {
  type CreateIssueRequest,
  type IssueDetail,
  IssuePriority,
  IssueStatus,
} from "@orrery/contract";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import type { FormEvent } from "react";
import { useState } from "react";
import {
  type AssigneeCandidate,
  createIssue,
  invalidateProjectReadyWork,
  invalidateWorkspaceReviewQueue,
  IssueMentionTextArea,
  issueQuery,
  issuesQuery,
  issueStatusLabels,
  missingProjectAccessHumanIds,
  PRIORITY_LABELS,
  projectAccessHumanIdsQuery,
  projectActivityQuery,
  projectLabelsQuery,
  projectQuery,
  ResourceLoadError,
} from "../features/projects/index.ts";
import { workspaceMembersQuery, workspaceQuery } from "../features/workspaces/index.ts";
import { FeedbackBanner } from "../lib/FeedbackBanner.tsx";
import { TextField } from "../lib/fields.tsx";
import { PageFrame } from "../lib/index.ts";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";

const STATUSES: IssueStatus[] = ["backlog", "todo", "in_progress", "review", "done", "cancelled"];
const FORM_ID = "new-issue-form";

export const Route = createFileRoute("/projects/$projectId_/issues/new")({
  validateSearch: (search: Record<string, unknown>) => {
    const parsed: { status?: IssueStatus; parentIssueId?: string } = {};
    const status = IssueStatus.safeParse(search.status);
    if (status.success) parsed.status = status.data;
    if (typeof search.parentIssueId === "string" && search.parentIssueId !== "") {
      parsed.parentIssueId = search.parentIssueId;
    }
    return parsed;
  },
  loader: async ({ context, params }) => {
    const project = await context.queryClient.ensureQueryData(projectQuery(params.projectId));
    await Promise.all([
      context.queryClient.ensureQueryData(workspaceQuery(project.workspaceId)),
      context.queryClient.ensureQueryData(issuesQuery(project.id)),
      context.queryClient.ensureQueryData(projectLabelsQuery(project.id)),
    ]);
  },
  component: NewIssuePage,
  errorComponent: ({ error }) => (
    <PageFrame width="detail">
      <ResourceLoadError resource="issue" error={error} />
    </PageFrame>
  ),
});

function NewIssuePage() {
  const { projectId } = Route.useParams();
  const { status: initialStatus, parentIssueId: initialParent } = Route.useSearch();
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const { data: project } = useSuspenseQuery(projectQuery(projectId));
  const { data: workspace } = useSuspenseQuery(workspaceQuery(project.workspaceId));
  const { data: issues } = useSuspenseQuery(issuesQuery(projectId));
  const { data: labels } = useSuspenseQuery(projectLabelsQuery(projectId));
  const canReadMembers =
    workspace.kind === "shared" &&
    (workspace.isOwner || workspace.canManageMemberPermissions || workspace.canRemoveMembers);
  const { data: members = [] } = useQuery({
    ...workspaceMembersQuery(project.workspaceId),
    enabled: canReadMembers,
  });
  const accessIds = useQuery({
    ...projectAccessHumanIdsQuery(projectId),
    enabled: canReadMembers,
  });
  const withoutAccess =
    accessIds.data === undefined
      ? new Set<string>()
      : missingProjectAccessHumanIds(members, accessIds.data);

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [status, setStatus] = useState<IssueStatus>(initialStatus ?? "todo");
  const [priority, setPriority] = useState<IssuePriority>(IssuePriority.enum.none);
  const [assigneeValue, setAssigneeValue] = useState("");
  const [labelIds, setLabelIds] = useState<string[]>([]);
  const [parentIssueId, setParentIssueId] = useState(initialParent ?? "");
  const [createMore, setCreateMore] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();

  // Only workspace humans with project access can be assigned; an assignee is
  // never an Agent (ADR-0013).
  const candidates: AssigneeCandidate[] = [];
  const seenHumans = new Set<string>();
  for (const actor of [project.createdBy]) {
    if (
      actor.humanId != null &&
      !withoutAccess.has(actor.humanId) &&
      !seenHumans.has(actor.humanId)
    ) {
      seenHumans.add(actor.humanId);
      candidates.push({
        value: `human:${actor.humanId}`,
        label: `Human · ${actor.email ?? actor.displayName}`,
        humanId: actor.humanId,
      });
    }
  }
  for (const member of members) {
    if (seenHumans.has(member.humanId) || withoutAccess.has(member.humanId)) continue;
    seenHumans.add(member.humanId);
    candidates.push({
      value: `human:${member.humanId}`,
      label: `Human · ${member.email}`,
      humanId: member.humanId,
    });
  }

  const canContribute = project.accessLevel !== "read";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(undefined);
    try {
      const chosen = candidates.find((candidate) => candidate.value === assigneeValue);
      const input: CreateIssueRequest = {
        title,
        body,
        status,
        priority,
        ...(chosen !== undefined ? { assigneeHumanId: chosen.humanId } : {}),
        ...(labelIds.length > 0 ? { labelIds } : {}),
        ...(parentIssueId !== "" ? { parentIssueId } : {}),
      };
      const created = await createIssue(projectId, input);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issuesQuery(projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: projectActivityQuery(projectId).queryKey }),
        invalidateProjectReadyWork(queryClient, projectId),
        invalidateWorkspaceReviewQueue(queryClient, project.workspaceId),
      ]);
      queryClient.setQueryData<IssueDetail>(issueQuery(created.id).queryKey, {
        ...created,
        links: [],
        attachments: [],
      });
      if (createMore) {
        toast({
          body: `Created ${created.identifier}.`,
          endContent: (
            <Button
              data-new-issue-created-link=""
              size="sm"
              variant="ghost"
              label={`View ${created.identifier}`}
              onClick={() =>
                void navigate({ to: "/issues/$issueId", params: { issueId: created.id } })
              }
            />
          ),
        });
        setTitle("");
        setBody("");
      } else {
        await navigate({ to: "/issues/$issueId", params: { issueId: created.id } });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create the issue.");
    } finally {
      setSubmitting(false);
    }
  }

  const finePointer = useMediaQuery("(pointer: fine)");
  const mainCard = (
    <Card padding={4} data-new-issue-main="">
      <Stack gap={4} width="100%">
        <TextField
          label="Issue title"
          id="new-issue-title"
          hasAutoFocus={finePointer}
          htmlName="title"
          placeholder="e.g. Add keyboard shortcut Cmd+K to open Command Palette"
          value={title}
          onChange={setTitle}
          required
          maxLength={200}
          width="100%"
        />
        <Stack data-new-issue-body="" gap={1.5} width="100%">
          <IssueMentionTextArea
            label="Description"
            id="new-issue-body"
            htmlName="body"
            placeholder="What should be true when this is done? Include acceptance criteria so an agent can verify its own work."
            value={body}
            onChange={setBody}
            rows={15}
            issues={issues}
            projectId={projectId}
          />
        </Stack>
        {error !== undefined && <FeedbackBanner status="error" role="alert" title={error} />}
      </Stack>
    </Card>
  );

  const propertiesCard = (
    <Card padding={4} role="complementary" aria-label="Issue properties" data-new-issue-rail="">
      <Stack gap={3} width="100%">
        <Heading level={2} accessibilityLevel={3} color="inherit">
          Properties
        </Heading>
        <Selector
          label="Status"
          id="new-issue-status"
          data-new-issue-status=""
          size="sm"
          width="100%"
          value={status}
          onChange={(value) => {
            const next = IssueStatus.safeParse(value);
            if (next.success) setStatus(next.data);
          }}
          options={STATUSES.map((option) => ({
            value: option,
            label: issueStatusLabels[option],
          }))}
        />
        <Selector
          label="Priority"
          id="new-issue-priority"
          size="sm"
          width="100%"
          value={priority}
          onChange={(value) => {
            const next = IssuePriority.safeParse(value);
            if (next.success) setPriority(next.data);
          }}
          options={IssuePriority.options.map((option) => ({
            value: option,
            label: PRIORITY_LABELS[option],
          }))}
        />
        <Selector
          label="Assignee"
          id="new-issue-assignee"
          size="sm"
          width="100%"
          value={assigneeValue}
          onChange={setAssigneeValue}
          options={[
            { value: "", label: "Unassigned" },
            ...candidates.map((candidate) => ({
              value: candidate.value,
              label: candidate.label,
            })),
          ]}
        />
        <MultiSelector
          label="Labels"
          id="new-issue-labels"
          size="sm"
          width="100%"
          triggerDisplay="labels"
          value={labelIds}
          onChange={setLabelIds}
          options={labels.map((label) => ({ value: label.id, label: label.name }))}
          placeholder="No labels"
        />
        <Selector
          label="Parent issue"
          id="new-issue-parent"
          size="sm"
          width="100%"
          value={parentIssueId}
          onChange={(value) => setParentIssueId(value ?? "")}
          hasClear
          placeholder="No parent"
          options={[
            { value: "", label: "No parent" },
            ...issues
              .filter((issue) => issue.parentIssueId === null)
              .map((issue) => ({
                value: issue.id,
                label: `${issue.identifier} ${issue.title}`,
              })),
            ...(parentIssueId !== "" && !issues.some((issue) => issue.id === parentIssueId)
              ? [{ value: parentIssueId, label: parentIssueId }]
              : []),
          ]}
        />
        <CheckboxInput
          label="Create more"
          description="Keep this page open and clear the title and description after each issue."
          size="sm"
          width="100%"
          value={createMore}
          onChange={setCreateMore}
        />
        {!canContribute && (
          <FeedbackBanner
            status="warning"
            title="Read-only access"
            description="You cannot create issues here."
          />
        )}
      </Stack>
    </Card>
  );

  return (
    <PageFrame width="detail">
      <Stack gap={5} data-new-issue-page="">
        <PageHeader
          breadcrumbs={[
            <Link
              key="workspace"
              to="/workspaces/$workspaceId"
              params={{ workspaceId: workspace.id }}
              color="secondary"
              weight="medium"
            >
              {workspace.name}
            </Link>,
            <Link
              key="project"
              to="/projects/$projectId"
              params={{ projectId }}
              color="secondary"
              weight="medium"
            >
              {project.name}
            </Link>,
          ]}
          title="New issue"
          badge={project.key}
          subtitle="Short and specific works best. Agents read this."
          hasDivider={false}
          actions={
            <Stack direction="horizontal" gap={2} vAlign="center">
              <Button
                type="button"
                label="Cancel"
                variant="secondary"
                size="sm"
                onClick={() => void navigate({ to: "/projects/$projectId", params: { projectId } })}
              />
              <Button
                type="submit"
                form={FORM_ID}
                label="Create issue"
                icon={<Icon icon={Plus} />}
                variant="primary"
                size="sm"
                isDisabled={submitting || !canContribute}
                isLoading={submitting}
              />
            </Stack>
          }
        />

        <form id={FORM_ID} data-new-issue-form="" onSubmit={(event) => void handleSubmit(event)}>
          <Stack data-new-issue-grid="">
            {mainCard}
            {propertiesCard}
          </Stack>
        </form>
      </Stack>
    </PageFrame>
  );
}
