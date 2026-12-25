import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { Section } from "@astryxdesign/core/Section";
import { Stack } from "@astryxdesign/core/Stack";
import { useToast } from "@astryxdesign/core/Toast";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { useState } from "react";
import {
  createKnowledgeEntry,
  issuesQuery,
  knowledgeEntriesQuery,
  knowledgeEntryQuery,
  KnowledgeTagsInput,
  projectActivityQuery,
  projectQuery,
  ResourceLoadError,
  TitleBodyForm,
} from "../features/projects/index.ts";
import { PageFrame } from "../lib/index.ts";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";

export const Route = createFileRoute("/projects/$projectId_/knowledge/new")({
  loader: async ({ context, params }) => {
    const project = await context.queryClient.ensureQueryData(projectQuery(params.projectId));
    await context.queryClient.ensureQueryData(issuesQuery(project.id));
  },
  component: NewKnowledgePage,
  errorComponent: ({ error }) => <ResourceLoadError resource="project" error={error} />,
});

function NewKnowledgePage() {
  const { projectId } = Route.useParams();
  const { data: project } = useSuspenseQuery(projectQuery(projectId));
  const { data: projectIssues = [] } = useQuery(issuesQuery(projectId));
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [tags, setTags] = useState<string[]>([]);
  const [createMore, setCreateMore] = useState(false);
  const readOnly = project.accessLevel === "read";

  return (
    <PageFrame width="reading">
      <PageHeader
        breadcrumbs={[
          <Link
            key="project"
            to="/projects/$projectId"
            params={{ projectId }}
            search={{ tab: "knowledge" }}
            color="secondary"
            weight="medium"
          >
            {project.name}
          </Link>,
          <Link
            key="knowledge"
            to="/projects/$projectId"
            params={{ projectId }}
            search={{ tab: "knowledge" }}
            color="secondary"
            weight="medium"
          >
            Knowledge
          </Link>,
        ]}
        title="New knowledge entry"
        subtitle="Agents automatically search these entries before starting work."
        actions={
          <Button
            variant="secondary"
            size="sm"
            label="Cancel"
            href={`/projects/${projectId}?tab=knowledge`}
          />
        }
      />
      {readOnly ? (
        <Section padding={4} data-direction-panel="">
          <EmptyState
            title="You cannot create knowledge here"
            description="You have read-only access to this project."
            headingLevel={2}
            actions={
              <Link to="/projects/$projectId" params={{ projectId }} search={{ tab: "knowledge" }}>
                Back to knowledge
              </Link>
            }
          />
        </Section>
      ) : (
        <Stack padding={4} data-direction-panel="">
          <Stack gap={3} width="100%">
            <TitleBodyForm
              idPrefix="new-knowledge"
              titleLabel="Title"
              bodyLabel="Markdown content"
              bodyRows={15}
              submitLabel="Publish entry"
              submitIcon={<Icon icon={Plus} />}
              fallbackError="Could not create the entry."
              resetOnSuccess
              mentionIssues={projectIssues}
              projectId={projectId}
              extraFields={
                <KnowledgeTagsInput id="new-knowledge-tags" tags={tags} onChange={setTags} />
              }
              createMore={{ value: createMore, onChange: setCreateMore }}
              secondaryAction={
                <Button
                  variant="secondary"
                  label="Cancel"
                  href={`/projects/${projectId}?tab=knowledge`}
                />
              }
              onSubmit={async ({ title, body }) => {
                const entry = await createKnowledgeEntry(projectId, { title, body, tags });
                queryClient.setQueryData(knowledgeEntryQuery(entry.id).queryKey, entry);
                await Promise.all([
                  queryClient.invalidateQueries({
                    queryKey: knowledgeEntriesQuery(projectId).queryKey,
                  }),
                  queryClient.invalidateQueries({
                    queryKey: projectActivityQuery(projectId).queryKey,
                  }),
                ]);
                setTags([]);
                if (createMore) {
                  toast({
                    body: "Knowledge entry published.",
                    endContent: (
                      <Button
                        size="sm"
                        variant="ghost"
                        label="View entry"
                        onClick={() =>
                          void navigate({
                            to: "/knowledge/$entryId",
                            params: { entryId: entry.id },
                          })
                        }
                      />
                    ),
                  });
                  return;
                }
                await navigate({ to: "/knowledge/$entryId", params: { entryId: entry.id } });
              }}
            />
          </Stack>
        </Stack>
      )}
    </PageFrame>
  );
}
