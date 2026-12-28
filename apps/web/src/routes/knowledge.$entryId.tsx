import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { MoreMenu } from "@astryxdesign/core/MoreMenu";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import {
  deleteKnowledgeEntry,
  issuesQuery,
  knowledgeEntriesQuery,
  knowledgeEntryQuery,
  KnowledgeTagsInput,
  knowledgeTrashQuery,
  MentionMarkdown,
  projectActivityQuery,
  projectQuery,
  ResourceLoadError,
  TitleBodyForm,
  updateKnowledgeEntry,
} from "../features/projects/index.ts";
import { PageFrame } from "../lib/index.ts";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";
import { formatFullDateTime, relativeTime } from "../lib/time.ts";

export const Route = createFileRoute("/knowledge/$entryId")({
  loader: async ({ context, params }) => {
    const entry = await context.queryClient.ensureQueryData(knowledgeEntryQuery(params.entryId));
    await context.queryClient.ensureQueryData(projectQuery(entry.projectId));
  },
  component: KnowledgePage,
  errorComponent: ({ error }) => <ResourceLoadError resource="knowledge" error={error} />,
});

function sameTags(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const a = left.toSorted();
  const b = right.toSorted();
  return a.every((tag, index) => tag === b[index]);
}

function KnowledgePage() {
  const { entryId } = Route.useParams();
  return <KnowledgePageContent key={entryId} entryId={entryId} />;
}

function KnowledgePageContent({ entryId }: { entryId: string }) {
  const { data: entry } = useSuspenseQuery(knowledgeEntryQuery(entryId));
  const { data: project } = useSuspenseQuery(projectQuery(entry.projectId));
  const { data: projectIssues = [] } = useQuery(issuesQuery(entry.projectId));
  const queryClient = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [editorBase, setEditorBase] = useState<{
    title: string;
    body: string;
    tags: string[];
  } | null>(null);
  const [editorRevision, setEditorRevision] = useState(0);
  const isCompact = useMediaQuery("(max-width: 62rem)");
  const [draftTags, setDraftTags] = useState<string[]>(entry.tags);
  const [confirmTrashOpen, setConfirmTrashOpen] = useState(false);
  const [trashing, setTrashing] = useState(false);
  const canContribute = project.accessLevel !== "read";

  function openEditor() {
    setEditorBase({
      title: entry.title,
      body: entry.body,
      tags: entry.tags,
    });
    setDraftTags(entry.tags);
  }

  function closeEditor() {
    setEditorBase(null);
  }

  function reloadEditor() {
    openEditor();
    setEditorRevision((current) => current + 1);
  }

  async function onDelete() {
    if (trashing) return;
    setTrashing(true);
    try {
      await deleteKnowledgeEntry(entry.id);
      setConfirmTrashOpen(false);
      toast({ body: "Moved the knowledge entry to Trash." });
      // Leave the entry route before dropping its cached query: while this page
      // is mounted, an invalidation would refetch the now-trashed entry.
      await navigate({
        to: "/projects/$projectId",
        params: { projectId: entry.projectId },
        search: { tab: "knowledge" },
      });
      queryClient.removeQueries({ queryKey: knowledgeEntryQuery(entry.id).queryKey });
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: knowledgeEntriesQuery(entry.projectId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: knowledgeTrashQuery(entry.projectId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: projectActivityQuery(entry.projectId).queryKey,
        }),
      ]);
    } catch (cause) {
      setConfirmTrashOpen(false);
      toast({
        body: cause instanceof Error ? cause.message : "Could not move the entry to trash.",
        type: "error",
      });
    } finally {
      setTrashing(false);
    }
  }

  return (
    <PageFrame width="detail">
      <PageHeader
        breadcrumbs={[
          <Link
            key="project"
            to="/projects/$projectId"
            params={{ projectId: entry.projectId }}
            color="secondary"
            weight="medium"
          >
            {project.name}
          </Link>,
          <Link
            key="knowledge"
            to="/projects/$projectId"
            params={{ projectId: entry.projectId }}
            search={{ tab: "knowledge" }}
            color="secondary"
            weight="medium"
          >
            Knowledge
          </Link>,
        ]}
        title={entry.title}
        subtitle={
          <>
            Updated{" "}
            <time dateTime={entry.updatedAt} title={formatFullDateTime(entry.updatedAt)}>
              {relativeTime(entry.updatedAt)}
            </time>{" "}
            by {entry.updatedBy.displayName} · Indexed for agent retrieval
          </>
        }
        actions={
          canContribute ? (
            isCompact && editorBase === null ? (
              <Stack direction="horizontal" gap={2} align="center" wrap="nowrap">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  label="Edit"
                  icon={<Icon icon={Pencil} />}
                  data-knowledge-edit=""
                  onClick={openEditor}
                />
                <MoreMenu
                  label="More knowledge actions"
                  size="sm"
                  variant="ghost"
                  alignment="end"
                  presentation="adaptive"
                  data-knowledge-actions-menu=""
                  data-compact-trigger=""
                  items={[
                    {
                      id: "trash",
                      label: "Move to Trash",
                      icon: Trash2,
                      variant: "destructive",
                      onClick: () => setConfirmTrashOpen(true),
                    },
                  ]}
                />
              </Stack>
            ) : (
              <>
                {editorBase === null && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    label="Edit"
                    icon={<Icon icon={Pencil} />}
                    data-knowledge-edit=""
                    onClick={openEditor}
                  />
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  label="Move to Trash"
                  icon={<Icon icon={Trash2} />}
                  data-knowledge-trash=""
                  onClick={() => setConfirmTrashOpen(true)}
                />
              </>
            )
          ) : undefined
        }
      />

      <Stack data-knowledge-detail-grid="">
        <Stack padding={4} data-direction-panel="">
          {editorBase !== null ? (
            <Stack gap={2} data-knowledge-editor="">
              <TitleBodyForm
                key={`${entry.id}-${editorRevision}`}
                idPrefix="edit-knowledge"
                titleLabel="Title"
                bodyLabel="Markdown content"
                bodyRows={15}
                submitLabel="Save knowledge"
                fallbackError="Could not save the entry."
                initialTitle={editorBase.title}
                initialBody={editorBase.body}
                latestTitle={entry.title}
                latestBody={entry.body}
                extraDirty={!sameTags(draftTags, editorBase.tags)}
                extraConflict={!sameTags(entry.tags, editorBase.tags)}
                conflictTitle="This document was updated while you were editing"
                onReloadLatest={reloadEditor}
                mentionIssues={projectIssues}
                projectId={entry.projectId}
                extraFields={
                  <KnowledgeTagsInput
                    id="edit-knowledge-tags"
                    tags={draftTags}
                    onChange={setDraftTags}
                  />
                }
                secondaryAction={
                  <Button type="button" variant="secondary" label="Cancel" onClick={closeEditor} />
                }
                onSubmit={async ({ title, body }) => {
                  const updated = await updateKnowledgeEntry(entry.id, {
                    title,
                    body,
                    tags: draftTags,
                  });
                  queryClient.setQueryData(knowledgeEntryQuery(entry.id).queryKey, updated);
                  await Promise.all([
                    queryClient.invalidateQueries({
                      queryKey: knowledgeEntriesQuery(entry.projectId).queryKey,
                    }),
                    queryClient.invalidateQueries({
                      queryKey: projectActivityQuery(entry.projectId).queryKey,
                    }),
                  ]);
                  closeEditor();
                  toast({ body: "Knowledge document saved." });
                }}
              />
            </Stack>
          ) : entry.body === "" ? (
            <EmptyState
              title="No content yet"
              description="Add architecture notes, runbooks, or project decisions in Markdown."
              isCompact
              headingLevel={2}
              actions={
                canContribute ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    label="Add content"
                    onClick={openEditor}
                  />
                ) : undefined
              }
            />
          ) : (
            <Stack data-knowledge-body="" maxWidth="68ch">
              <MentionMarkdown projectId={entry.projectId} issueRefs={projectIssues}>
                {entry.body}
              </MentionMarkdown>
            </Stack>
          )}
        </Stack>

        <Stack as="aside" gap={3} padding={4} data-direction-panel="">
          <Heading level={2} weight="semibold" color="inherit">
            Document Metadata
          </Heading>
          <Stack direction="horizontal" justify="between" align="center" gap={2}>
            <Text type="supporting" color="secondary">
              Author
            </Text>
            <Text type="body" size="sm" color="primary">
              {entry.createdBy.displayName}
            </Text>
          </Stack>
          <Divider />
          <Stack direction="horizontal" justify="between" align="center" gap={2}>
            <Text type="supporting" color="secondary">
              Updated
            </Text>
            <Text type="supporting" color="primary">
              <time dateTime={entry.updatedAt} title={formatFullDateTime(entry.updatedAt)}>
                {relativeTime(entry.updatedAt)}
              </time>
            </Text>
          </Stack>
          <Divider />
          <Stack direction="horizontal" justify="between" align="center" gap={2}>
            <Text type="supporting" color="secondary">
              FTS Status
            </Text>
            <Text type="body" size="sm" color="secondary">
              Indexed
            </Text>
          </Stack>
          <Divider />
          <Stack gap={2}>
            <Text type="supporting" weight="medium" color="primary">
              Tags
            </Text>
            {entry.tags.length === 0 ? (
              <Text type="supporting" size="xsm" color="secondary">
                No tags yet.
              </Text>
            ) : (
              <Stack direction="horizontal" gap={1.5} wrap="wrap">
                {entry.tags.map((tag) => (
                  <Token
                    key={tag}
                    label={tag}
                    color="gray"
                    size="sm"
                    href={`/projects/${entry.projectId}?tab=knowledge&tag=${encodeURIComponent(tag)}`}
                    data-knowledge-detail-tag={tag}
                  />
                ))}
              </Stack>
            )}
          </Stack>
        </Stack>
      </Stack>

      {canContribute && (
        <AlertDialog
          isOpen={confirmTrashOpen}
          onOpenChange={setConfirmTrashOpen}
          title={`Move "${entry.title}" to Trash?`}
          description="Trashed knowledge entries stay recoverable from project Trash for 30 days."
          actionLabel="Move to Trash"
          actionVariant="destructive"
          isActionLoading={trashing}
          onAction={() => void onDelete()}
        />
      )}
    </PageFrame>
  );
}
