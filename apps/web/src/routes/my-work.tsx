import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { MyWorkResponse } from "@orrery/contract";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { sessionQuery } from "../features/accounts/index.ts";
import { MyWorkErrorState, MyWorkSections, myWorkQuery } from "../features/my-work/index.ts";
import { LoadingRows } from "../lib/LoadingRows.tsx";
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

function MyWorkLoadingState() {
  return (
    <Stack gap={5} data-my-work-loading="">
      <PageHeader
        title="My work"
        subtitle={<Text role="status">Checking in with your agents…</Text>}
      />
      <LoadingRows />
    </Stack>
  );
}

function summary({ needsInputQuestions, activeAgentSessions }: MyWorkResponse) {
  const waiting = needsInputQuestions.length;
  const agents = activeAgentSessions.length;
  const need =
    waiting === 0
      ? "Nothing needs you."
      : `${waiting} ${waiting === 1 ? "thing needs" : "things need"} you.`;
  const busy =
    agents === 0
      ? "No agent is running."
      : `${agents} ${agents === 1 ? "agent is" : "agents are"} at work.`;
  return `${need} ${busy}`;
}

function MyWorkPage() {
  const work = useQuery(myWorkQuery);

  if (work.isPending) return <MyWorkLoadingState />;

  if (work.isError) {
    return <MyWorkErrorState error={work.error} onRetry={() => void work.refetch()} />;
  }

  return (
    <Stack gap={5} data-my-work-page="">
      <PageHeader title="My work" subtitle={summary(work.data)} />
      <MyWorkSections work={work.data} />
    </Stack>
  );
}
