import { Stack } from "@astryxdesign/core/Stack";
import { Tab, TabList } from "@astryxdesign/core/TabList";
import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { HistoryList, installationHistoryQuery } from "../features/history/index.ts";
import { FeedbackBanner } from "../lib/FeedbackBanner.tsx";
import { PageFrame } from "../lib/index.ts";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";

export const Route = createFileRoute("/history/installation")({
  loader: async ({ context }) => {
    await context.queryClient.ensureQueryData(installationHistoryQuery);
  },
  component: InstallationHistoryPage,
  errorComponent: () => (
    <PageFrame width="detail">
      <FeedbackBanner
        status="error"
        title="Could not load installation history"
        description="Check your connection and try reloading."
      />
    </PageFrame>
  ),
});

function InstallationHistoryPage() {
  const { data: events } = useSuspenseQuery(installationHistoryQuery);
  const navigate = useNavigate();

  return (
    <PageFrame width="detail">
      <PageHeader
        breadcrumbs={[
          <Link key="home" to="/" color="secondary" weight="medium">
            Instance Admin
          </Link>,
        ]}
        title="Instance admin"
        subtitle="Security and access events for this server."
        hasDivider={false}
      />

      <Stack data-tab-bar-scroll="">
        <TabList
          value="history"
          onChange={(value) => {
            if (value === "smtp") void navigate({ to: "/settings/smtp" });
          }}
          role="tablist"
          aria-label="Instance admin sections"
          size="sm"
          hasDivider
        >
          <Tab value="smtp" label="SMTP & Email" />
          <Tab value="history" label="Installation History" />
        </TabList>
      </Stack>

      {events === null ? (
        <FeedbackBanner
          status="error"
          title="Administrator access required"
          description="Installation history is available to system administrators only."
        />
      ) : (
        <HistoryList
          events={events}
          emptyMessage="No installation access events have been recorded yet."
        />
      )}
    </PageFrame>
  );
}
