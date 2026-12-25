import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { RotateCcw, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  emptyProjectTrash,
  issueQuery,
  issuesQuery,
  issueStatusLabels,
  knowledgeEntriesQuery,
  knowledgeEntryQuery,
  knowledgeTrashQuery,
  PriorityBadge,
  projectActivityQuery,
  projectQuery,
  projectTrashQuery,
  purgeIssue,
  purgeKnowledgeEntry,
  readyWorkQuery,
  ResourceLoadError,
  restoreIssue,
  restoreKnowledgeEntry,
} from "../features/projects/index.ts";
import { FeedbackBanner } from "../lib/FeedbackBanner.tsx";
import { OverlayDialog, PageFrame } from "../lib/index.ts";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";
import { StatusPill } from "../lib/StatusPill.tsx";
import { formatFullDateTime, relativeTime } from "../lib/time.ts";

export const Route = createFileRoute("/trash/$projectId")({
  loader: async ({ context, params }) => {
    const project = await context.queryClient.ensureQueryData(projectQuery(params.projectId));
    if (project.accessLevel === "manage") {
      await Promise.all([
        context.queryClient.ensureQueryData(projectTrashQuery(project.id)),
        context.queryClient.ensureQueryData(knowledgeTrashQuery(project.id)),
      ]);
    }
  },
  component: ProjectTrashPage,
  errorComponent: ({ error }) => <ResourceLoadError resource="trash" error={error} />,
});

type TrashFilter = "all" | "issues" | "knowledge";

type PurgeTarget =
  | { kind: "issue"; id: string; label: string }
  | { kind: "knowledge"; id: string; label: string };

function ProjectTrashPage() {
  const { projectId } = Route.useParams();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { data: project } = useSuspenseQuery(projectQuery(projectId));
  const canManage = project.accessLevel === "manage";
  const {
    data: trashed = [],
    isPending,
    isError,
    refetch,
  } = useQuery({ ...projectTrashQuery(projectId), enabled: canManage });
  const {
    data: trashedKnowledge = [],
    isPending: knowledgePending,
    isError: knowledgeError,
    refetch: refetchKnowledge,
  } = useQuery({ ...knowledgeTrashQuery(projectId), enabled: canManage });
  const [filter, setFilter] = useState<TrashFilter>("all");
  const [error, setError] = useState<string>();
  const [busyId, setBusyId] = useState<string>();
  const [purgeTarget, setPurgeTarget] = useState<PurgeTarget>();
  const [confirmEmptyOpen, setConfirmEmptyOpen] = useState(false);
  const [emptying, setEmptying] = useState(false);

  const totalCount = trashed.length + trashedKnowledge.length;
  const showIssues = filter === "all" || filter === "issues";
  const showKnowledge = filter === "all" || filter === "knowledge";

  async function refreshAll(issueId?: string, entryId?: string) {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: projectTrashQuery(projectId).queryKey }),
      queryClient.invalidateQueries({ queryKey: knowledgeTrashQuery(projectId).queryKey }),
      queryClient.invalidateQueries({ queryKey: issuesQuery(projectId).queryKey }),
      queryClient.invalidateQueries({ queryKey: knowledgeEntriesQuery(projectId).queryKey }),
      queryClient.invalidateQueries({ queryKey: readyWorkQuery(projectId).queryKey }),
      queryClient.invalidateQueries({ queryKey: projectActivityQuery(projectId).queryKey }),
      queryClient.invalidateQueries({ queryKey: projectQuery(projectId).queryKey }),
      ...(issueId === undefined
        ? []
        : [queryClient.invalidateQueries({ queryKey: issueQuery(issueId).queryKey })]),
      ...(entryId === undefined
        ? []
        : [queryClient.invalidateQueries({ queryKey: knowledgeEntryQuery(entryId).queryKey })]),
    ]);
  }

  async function onRestore(issueId: string, identifier: string) {
    if (busyId !== undefined || emptying) return;
    setBusyId(issueId);
    setError(undefined);
    try {
      await restoreIssue(issueId);
      await refreshAll(issueId);
      toast({ body: `Restored ${identifier}.` });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not restore the issue.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setBusyId(undefined);
    }
  }

  async function onRestoreKnowledge(entryId: string, title: string) {
    if (busyId !== undefined || emptying) return;
    setBusyId(entryId);
    setError(undefined);
    try {
      await restoreKnowledgeEntry(entryId);
      await refreshAll(undefined, entryId);
      toast({ body: `Restored “${title}”.` });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not restore the knowledge entry.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setBusyId(undefined);
    }
  }

  async function onConfirmPurge() {
    if (purgeTarget === undefined || busyId !== undefined || emptying) return;
    setBusyId(purgeTarget.id);
    setError(undefined);
    try {
      if (purgeTarget.kind === "issue") {
        await purgeIssue(purgeTarget.id);
        await refreshAll(purgeTarget.id);
        toast({ body: `Permanently deleted ${purgeTarget.label}.` });
      } else {
        await purgeKnowledgeEntry(purgeTarget.id);
        await refreshAll(undefined, purgeTarget.id);
        toast({ body: `Permanently deleted “${purgeTarget.label}”.` });
      }
      setPurgeTarget(undefined);
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not permanently delete item.";
      setPurgeTarget(undefined);
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setBusyId(undefined);
    }
  }

  const emptyScopeCount =
    filter === "issues"
      ? trashed.length
      : filter === "knowledge"
        ? trashedKnowledge.length
        : totalCount;
  const emptyButtonLabel =
    filter === "issues"
      ? "Empty trashed issues"
      : filter === "knowledge"
        ? "Empty trashed knowledge"
        : "Empty project trash";

  async function onEmptyTrash() {
    if (emptying || busyId !== undefined) return;
    setEmptying(true);
    setError(undefined);
    try {
      const result = await emptyProjectTrash(projectId, { scope: filter });
      setConfirmEmptyOpen(false);
      await refreshAll();
      toast({
        body:
          filter === "issues"
            ? `Permanently deleted ${result.purgedIssues} trashed ${result.purgedIssues === 1 ? "issue" : "issues"}.`
            : filter === "knowledge"
              ? `Permanently deleted ${result.purgedKnowledge} trashed knowledge ${result.purgedKnowledge === 1 ? "entry" : "entries"}.`
              : `Emptied project trash (${result.purgedIssues} ${result.purgedIssues === 1 ? "issue" : "issues"}, ${result.purgedKnowledge} knowledge ${result.purgedKnowledge === 1 ? "entry" : "entries"} purged).`,
      });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not empty project trash.";
      setConfirmEmptyOpen(false);
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setEmptying(false);
    }
  }

  return (
    <PageFrame width="detail">
      <PageHeader
        breadcrumbs={[
          <Link
            key="project"
            to="/projects/$projectId"
            params={{ projectId }}
            color="secondary"
            weight="medium"
          >
            {project.name}
          </Link>,
          <Text key="trash" as="span" type="inherit" color="inherit">
            Trash
          </Text>,
        ]}
        title={`${project.name} · Project trash`}
        subtitle="Restore soft-deleted issues and knowledge docs or purge them permanently."
        actions={
          canManage ? (
            <>
              <Stack direction="horizontal" gap={1.5} wrap="wrap" align="center">
                <Button
                  type="button"
                  size="sm"
                  variant={filter === "all" ? "primary" : "secondary"}
                  label={`All (${totalCount})`}
                  onClick={() => setFilter("all")}
                />
                <Button
                  type="button"
                  size="sm"
                  variant={filter === "issues" ? "primary" : "secondary"}
                  label={`Issues (${trashed.length})`}
                  onClick={() => setFilter("issues")}
                />
                <Button
                  type="button"
                  size="sm"
                  variant={filter === "knowledge" ? "primary" : "secondary"}
                  label={`Knowledge (${trashedKnowledge.length})`}
                  onClick={() => setFilter("knowledge")}
                />
              </Stack>
              {emptyScopeCount > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  label={emptyButtonLabel}
                  icon={<Icon icon={Trash2} />}
                  isDisabled={busyId !== undefined || emptying}
                  data-empty-project-trash=""
                  onClick={() => setConfirmEmptyOpen(true)}
                />
              )}
            </>
          ) : undefined
        }
      />

      {error !== undefined && (
        <FeedbackBanner status="error" title="Trash action failed" description={error} />
      )}

      {!canManage ? (
        <Stack padding={4} data-direction-panel="">
          <EmptyState
            title="Manager access required"
            description="Only a project manager can view, restore, or purge trashed items."
            headingLevel={2}
          />
        </Stack>
      ) : (
        <Stack gap={4}>
          {showIssues && (
            <Stack data-direction-panel="">
              <Stack paddingInline={4} paddingBlock={3}>
                <Heading level={2} weight="semibold" color="inherit">
                  Trashed Issues · {trashed.length}
                </Heading>
              </Stack>
              <Divider />
              {isPending ? (
                <Stack padding={4}>
                  <Text as="p" display="block" type="supporting" role="status">
                    Loading trashed issues…
                  </Text>
                </Stack>
              ) : isError ? (
                <Stack padding={4}>
                  <FeedbackBanner
                    status="error"
                    title="Could not load trash"
                    description="Check your connection and try again."
                    endContent={
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        label="Retry"
                        onClick={() => void refetch()}
                      />
                    }
                  />
                </Stack>
              ) : trashed.length === 0 ? (
                <Stack padding={4}>
                  <EmptyState
                    title="No issues in the trash"
                    description="Issues moved to trash will appear here for 30 days."
                    isCompact
                    headingLevel={3}
                  />
                </Stack>
              ) : (
                <Stack role="list" aria-label="Trashed issues" data-row-list="">
                  {trashed.map((issue) => (
                    <Stack
                      key={issue.id}
                      role="listitem"
                      direction="horizontal"
                      justify="between"
                      align="center"
                      gap={3}
                      paddingInline={4}
                      paddingBlock={3}
                      data-row-item=""
                      data-wrap-mobile="true"
                      data-trashed-issue-id={issue.id}
                      data-trashed-identifier={issue.identifier}
                    >
                      <Stack gap={1} data-row-body="">
                        <Stack direction="horizontal" gap={2} align="center" wrap="wrap">
                          <Text as="span" type="supporting" size="xsm" color="secondary">
                            {issue.identifier}
                          </Text>
                          <Text type="label" color="primary">
                            {issue.title}
                          </Text>
                        </Stack>
                        <Stack direction="horizontal" gap={2} align="center" wrap="wrap">
                          <StatusPill
                            status={issue.status}
                            label={issueStatusLabels[issue.status]}
                          />
                          <PriorityBadge priority={issue.priority} />
                          <Text as="span" type="supporting" size="xsm" color="secondary">
                            Updated{" "}
                            <time
                              dateTime={issue.updatedAt}
                              title={formatFullDateTime(issue.updatedAt)}
                            >
                              {relativeTime(issue.updatedAt)}
                            </time>
                          </Text>
                        </Stack>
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
                          aria-label={`Restore ${issue.identifier}`}
                          icon={<Icon icon={RotateCcw} />}
                          variant="secondary"
                          size="sm"
                          isDisabled={busyId !== undefined || emptying}
                          isLoading={busyId === issue.id && purgeTarget === undefined}
                          data-restore-button=""
                          onClick={() => void onRestore(issue.id, issue.identifier)}
                        />
                        <Button
                          type="button"
                          label="Delete forever"
                          variant="destructive"
                          size="sm"
                          isDisabled={busyId !== undefined || emptying}
                          data-purge-issue-button={issue.id}
                          onClick={() =>
                            setPurgeTarget({
                              kind: "issue",
                              id: issue.id,
                              label: issue.identifier,
                            })
                          }
                        />
                      </Stack>
                    </Stack>
                  ))}
                </Stack>
              )}
            </Stack>
          )}

          {showKnowledge && (
            <Stack data-direction-panel="">
              <Stack paddingInline={4} paddingBlock={3}>
                <Heading level={2} weight="semibold" color="inherit">
                  Trashed Knowledge Docs · {trashedKnowledge.length}
                </Heading>
              </Stack>
              <Divider />
              {knowledgePending ? (
                <Stack padding={4}>
                  <Text as="p" display="block" type="supporting" role="status">
                    Loading trashed knowledge…
                  </Text>
                </Stack>
              ) : knowledgeError ? (
                <Stack padding={4}>
                  <FeedbackBanner
                    status="error"
                    title="Could not load trashed knowledge"
                    description="Check your connection and try again."
                    endContent={
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        label="Retry"
                        onClick={() => void refetchKnowledge()}
                      />
                    }
                  />
                </Stack>
              ) : trashedKnowledge.length === 0 ? (
                <Stack padding={4}>
                  <EmptyState
                    title="No knowledge in the trash"
                    description="Knowledge entries moved to trash will appear here for 30 days."
                    isCompact
                    headingLevel={3}
                  />
                </Stack>
              ) : (
                <Stack role="list" aria-label="Trashed knowledge" data-row-list="">
                  {trashedKnowledge.map((entry) => (
                    <Stack
                      key={entry.id}
                      role="listitem"
                      direction="horizontal"
                      justify="between"
                      align="center"
                      gap={3}
                      paddingInline={4}
                      paddingBlock={3}
                      data-row-item=""
                      data-wrap-mobile="true"
                      data-trashed-knowledge-id={entry.id}
                    >
                      <Stack gap={0.5} data-row-body="">
                        <Text type="label" color="primary">
                          {entry.title}
                        </Text>
                        <Text as="p" type="supporting" size="xsm" color="secondary">
                          Knowledge · Updated{" "}
                          <time
                            dateTime={entry.updatedAt}
                            title={formatFullDateTime(entry.updatedAt)}
                          >
                            {relativeTime(entry.updatedAt)}
                          </time>{" "}
                          · Removed from FTS index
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
                          aria-label={`Restore ${entry.title}`}
                          icon={<Icon icon={RotateCcw} />}
                          variant="secondary"
                          size="sm"
                          isDisabled={busyId !== undefined || emptying}
                          isLoading={busyId === entry.id && purgeTarget === undefined}
                          data-restore-knowledge-button=""
                          onClick={() => void onRestoreKnowledge(entry.id, entry.title)}
                        />
                        <Button
                          type="button"
                          label="Delete forever"
                          variant="destructive"
                          size="sm"
                          isDisabled={busyId !== undefined || emptying}
                          data-purge-knowledge-button={entry.id}
                          onClick={() =>
                            setPurgeTarget({
                              kind: "knowledge",
                              id: entry.id,
                              label: entry.title,
                            })
                          }
                        />
                      </Stack>
                    </Stack>
                  ))}
                </Stack>
              )}
            </Stack>
          )}
        </Stack>
      )}

      <OverlayDialog
        isOpen={purgeTarget !== undefined}
        onOpenChange={(open) => {
          if (!open && busyId === undefined) setPurgeTarget(undefined);
        }}
        title={
          purgeTarget === undefined
            ? "Delete permanently?"
            : purgeTarget.kind === "issue"
              ? `Delete ${purgeTarget.label} forever?`
              : `Delete “${purgeTarget.label}” forever?`
        }
        subtitle="This action cannot be undone."
        purpose={busyId !== undefined ? "required" : "form"}
        footer={
          <Stack direction="horizontal" justify="end" gap={2} wrap="wrap">
            <Button
              type="button"
              variant="secondary"
              label="Cancel"
              isDisabled={busyId !== undefined}
              onClick={() => setPurgeTarget(undefined)}
            />
            <Button
              type="button"
              variant="destructive"
              label="Delete forever"
              isLoading={purgeTarget !== undefined && busyId === purgeTarget.id}
              isDisabled={busyId !== undefined}
              onClick={() => void onConfirmPurge()}
            />
          </Stack>
        }
      >
        <Text as="p" color="secondary">
          {purgeTarget?.kind === "issue"
            ? "This issue, along with its comments, links, labels, dependencies, and attachments, will be permanently erased without waiting for the 30-day retention window."
            : "This knowledge entry and its attachment references will be permanently erased without waiting for the 30-day retention window."}
        </Text>
      </OverlayDialog>

      <OverlayDialog
        isOpen={confirmEmptyOpen}
        onOpenChange={(open) => {
          if (!open && !emptying) setConfirmEmptyOpen(false);
        }}
        title={`${emptyButtonLabel}?`}
        subtitle={
          filter === "issues"
            ? `Permanently deletes ${trashed.length} trashed ${trashed.length === 1 ? "issue" : "issues"}.`
            : filter === "knowledge"
              ? `Permanently deletes ${trashedKnowledge.length} trashed knowledge ${trashedKnowledge.length === 1 ? "entry" : "entries"}.`
              : `Permanently deletes ${trashed.length} ${trashed.length === 1 ? "issue" : "issues"} and ${trashedKnowledge.length} knowledge ${trashedKnowledge.length === 1 ? "entry" : "entries"}.`
        }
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
              label={emptyButtonLabel}
              isLoading={emptying}
              isDisabled={emptying}
              onClick={() => void onEmptyTrash()}
            />
          </Stack>
        }
      >
        <Text as="p" color="secondary">
          {filter === "issues"
            ? `Every trashed issue in ${project.name} will be permanently scrubbed, releasing stored attachments. Trashed knowledge entries will remain in Trash. This cannot be undone.`
            : filter === "knowledge"
              ? `Every trashed knowledge entry in ${project.name} will be permanently scrubbed, releasing stored attachments. Trashed issues will remain in Trash. This cannot be undone.`
              : `Every trashed issue and knowledge entry in ${project.name} will be permanently scrubbed, releasing stored attachments. This cannot be undone.`}
        </Text>
      </OverlayDialog>
    </PageFrame>
  );
}
