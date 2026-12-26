import { Card } from "@astryxdesign/core/Card";
import { Icon } from "@astryxdesign/core/Icon";
import { Stack } from "@astryxdesign/core/Stack";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { FolderKanban } from "lucide-react";
import { sessionQuery } from "../features/accounts/index.ts";
import { ReviewQueueErrorState, ReviewQueueLoadingState } from "../features/review-queue/index.ts";
import { readLastWorkspaceId, resolveActiveWorkspace } from "../features/shell/index.ts";
import { workspacesQuery } from "../features/workspaces/index.ts";
import { EmptyState } from "../lib/EmptyState.tsx";
import { Link } from "../lib/Link.tsx";
import { PageFrame } from "../lib/PageFrame.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";

export const Route = createFileRoute("/review")({
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.fetchQuery(sessionQuery);
    if (!session.signedIn) throw redirect({ to: "/signin" });

    const workspaces = await context.queryClient.fetchQuery(workspacesQuery);
    const activeWorkspace = resolveActiveWorkspace({
      workspaces,
      routeWorkspaceId: undefined,
      lastWorkspaceId: readLastWorkspaceId(),
    });
    if (activeWorkspace !== null) {
      throw redirect({
        to: "/workspaces/$workspaceId/review",
        params: { workspaceId: activeWorkspace.id },
      });
    }
  },
  component: ReviewRedirectEmptyPage,
  pendingComponent: ReviewQueueLoadingState,
  errorComponent: ({ error }) => <ReviewQueueErrorState error={error} />,
});

function ReviewRedirectEmptyPage() {
  return (
    <PageFrame width="detail">
      <Stack gap={5} data-review-no-workspace="">
        <PageHeader title="Review queue" hasDivider={false} />
        <Card padding={6}>
          <EmptyState
            icon={<Icon icon={FolderKanban} size="lg" color="secondary" />}
            heading="No workspaces available"
            description="Create or join a workspace to review issues assigned to you and your team."
            action={
              <Link to="/" color="accent" hasUnderline>
                Go to Workspaces
              </Link>
            }
          />
        </Card>
      </Stack>
    </PageFrame>
  );
}
