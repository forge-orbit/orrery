import { useToast } from "@astryxdesign/core/Toast";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { sessionQuery } from "../features/accounts/index.ts";
import {
  acceptReviewQueueIssues,
  ReviewQueueErrorState,
  ReviewQueueLoadingState,
  reviewQueueQuery,
  ReviewQueueView,
  sendBackIssue,
} from "../features/review-queue/index.ts";
import { writeLastWorkspaceId } from "../features/shell/index.ts";
import { workspaceQuery } from "../features/workspaces/index.ts";

export const Route = createFileRoute("/workspaces/$workspaceId_/review")({
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.fetchQuery(sessionQuery);
    if (!session.signedIn) throw redirect({ to: "/signin" });
  },
  loader: async ({ context, params }) => {
    await Promise.all([
      context.queryClient.ensureQueryData(reviewQueueQuery(params.workspaceId)),
      context.queryClient.ensureQueryData(workspaceQuery(params.workspaceId)).then((workspace) => {
        writeLastWorkspaceId(workspace.id);
      }),
    ]);
  },
  component: WorkspaceReviewQueuePage,
  pendingComponent: ReviewQueueLoadingState,
  errorComponent: ({ error }) => <ReviewQueueErrorState error={error} />,
});

function WorkspaceReviewQueuePage() {
  const { workspaceId } = Route.useParams();
  const queryClient = useQueryClient();
  const toast = useToast();
  const queue = useQuery(reviewQueueQuery(workspaceId));
  const workspace = useQuery(workspaceQuery(workspaceId));

  if (queue.isPending) return <ReviewQueueLoadingState />;

  if (queue.isError) {
    return <ReviewQueueErrorState error={queue.error} onRetry={() => void queue.refetch()} />;
  }

  async function invalidateAfterMutation(issueIds: readonly string[]) {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: reviewQueueQuery(workspaceId).queryKey }),
      queryClient.invalidateQueries({ queryKey: ["my-work"] }),
      queryClient.invalidateQueries({ queryKey: ["workspaces", workspaceId, "projects"] }),
      queryClient.invalidateQueries({ queryKey: ["projects"] }),
      ...issueIds.map((issueId) =>
        queryClient.invalidateQueries({ queryKey: ["issues", issueId] }),
      ),
    ]);
  }

  async function handleAcceptIssues(issueIds: string[]) {
    const result = await acceptReviewQueueIssues(workspaceId, { issueIds });
    await invalidateAfterMutation(result.acceptedIds);
    toast({
      body:
        result.acceptedCount === 1
          ? "Accepted 1 issue."
          : `Accepted ${result.acceptedCount} issues.`,
    });
  }

  async function handleSendBackIssue(issueId: string, body: string) {
    const updated = await sendBackIssue(issueId, { body });
    await invalidateAfterMutation([updated.id]);
    toast({ body: `Sent ${updated.identifier} back to Todo.` });
  }

  return (
    <ReviewQueueView
      workspaceId={workspaceId}
      workspaceName={workspace.data?.name}
      queue={queue.data}
      onAcceptIssues={handleAcceptIssues}
      onSendBackIssue={handleSendBackIssue}
    />
  );
}
