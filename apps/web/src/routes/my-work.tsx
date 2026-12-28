import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { MyWorkResponse } from "@orrery/contract";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { sessionQuery } from "../features/accounts/index.ts";
import {
  MyWorkErrorState,
  MyWorkSections,
  myWorkQuery,
  NewIssueDialogButton,
} from "../features/my-work/index.ts";
import { LoadingRows, PageFrame } from "../lib/index.ts";
import { PageHeader } from "../lib/PageHeader.tsx";

export const Route = createFileRoute("/my-work")({
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.fetchQuery(sessionQuery);
    if (!session.signedIn) throw redirect({ to: "/signin" });
  },
  loader: async ({ context }) => {
    await context.queryClient.ensureQueryData(myWorkQuery);
  },
  component: MyWorkPage,
  pendingComponent: MyWorkLoadingState,
  errorComponent: ({ error }) => <MyWorkErrorState error={error} />,
});

function summarizeMyWork({
  needsInputQuestions,
  activeAgentSessions,
  assignedIssues,
}: MyWorkResponse): string {
  const waitingCount =
    needsInputQuestions.length + assignedIssues.filter((issue) => issue.status === "review").length;
  const activeCount = activeAgentSessions.length;

  if (waitingCount === 0 && activeCount === 0) {
    return "All clear. Nothing needs you right now.";
  }

  const parts: string[] = [];
  if (waitingCount > 0) {
    parts.push(`${waitingCount} ${waitingCount === 1 ? "thing needs" : "things need"} you.`);
  }
  if (activeCount > 0) {
    parts.push(`${activeCount} ${activeCount === 1 ? "agent is" : "agents are"} active.`);
  }
  return parts.join(" ");
}

function MyWorkLoadingState() {
  return (
    <PageFrame width="reading">
      <Stack gap={5} data-my-work-loading="">
        <PageHeader
          title="My work"
          subtitle={
            <Text as="span" type="supporting" role="status">
              Loading your work…
            </Text>
          }
        />
        <LoadingRows label="Loading your work" hasLeading />
      </Stack>
    </PageFrame>
  );
}

function MyWorkPage() {
  const work = useQuery(myWorkQuery);
  const isCompact = useMediaQuery("(max-width: 62rem)");

  if (work.isPending) return <MyWorkLoadingState />;

  if (work.isError) {
    return <MyWorkErrorState error={work.error} onRetry={() => void work.refetch()} />;
  }

  return (
    <PageFrame width="reading">
      <Stack gap={5} data-my-work-page="">
        <PageHeader
          title="My work"
          subtitle={summarizeMyWork(work.data)}
          hasCompactActions={isCompact}
          actions={<NewIssueDialogButton />}
          hasDivider={false}
        />
        <MyWorkSections work={work.data} />
      </Stack>
    </PageFrame>
  );
}
