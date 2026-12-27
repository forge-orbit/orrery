import { expectedReviewFor } from "@orrery/contract";
import { useToast } from "@astryxdesign/core/Toast";
import { ApiProblemError } from "../lib/api.ts";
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
  const queueData = queue.data;
  if (queueData === undefined) return <ReviewQueueLoadingState />;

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

  function expectedReviewForIssue(issueId: string) {
    const items = [...queueData.waitingOnYou, ...queueData.everyoneElse];
    const item = items.find((entry) => entry.id === issueId);
    return expectedReviewFor(item?.visitId ?? null, item?.interruption ?? null);
  }

  async function handleAcceptIssues(issueIds: string[]) {
    try {
      const result = await acceptReviewQueueIssues(workspaceId, {
        issueIds,
        expectedReviews: issueIds.map((issueId) => ({
          issueId,
          ...expectedReviewForIssue(issueId),
        })),
      });
      await invalidateAfterMutation(result.acceptedIds);
      toast({
        body:
          result.acceptedCount === 1
            ? "Accepted 1 issue."
            : `Accepted ${result.acceptedCount} issues.`,
      });
    } catch (cause) {
      if (cause instanceof ApiProblemError && cause.code === "review_conflict") {
        await invalidateAfterMutation(issueIds);
      }
      throw cause;
    }
  }

  async function handleSendBackIssue(issueId: string, body: string) {
    try {
      const updated = await sendBackIssue(issueId, {
        body,
        expectedReview: expectedReviewForIssue(issueId),
      });
      await invalidateAfterMutation([updated.id]);
      toast({ body: `Sent ${updated.identifier} back to Todo.` });
    } catch (cause) {
      if (cause instanceof ApiProblemError && cause.code === "review_conflict") {
        await invalidateAfterMutation([issueId]);
      }
      throw cause;
    }
  }

  return (
    <ReviewQueueView
      workspaceId={workspaceId}
      workspaceName={workspace.data?.name}
      queue={queueData}
      onAcceptIssues={handleAcceptIssues}
      onSendBackIssue={handleSendBackIssue}
    />
  );
}
