import { Banner } from "@astryxdesign/core/Banner";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Section } from "@astryxdesign/core/Section";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { Question } from "@orrery/contract";
import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { sessionQuery } from "../features/accounts/index.ts";
import {
  FocusCard,
  inboxQuery,
  isPendingQuestion,
  QuestionDetails,
} from "../features/inbox/index.ts";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";

export const Route = createFileRoute("/inbox")({
  validateSearch: (search: Record<string, unknown>): { issue?: string } =>
    typeof search.issue === "string" ? { issue: search.issue } : {},
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.fetchQuery(sessionQuery);
    if (!session.signedIn) throw redirect({ to: "/signin" });
  },
  loader: async ({ context }) => {
    await context.queryClient.ensureQueryData(inboxQuery);
  },
  component: InboxPage,
  errorComponent: () => (
    <Stack gap={5}>
      <PageHeader title="Inbox" />
      <Banner
        container="section"
        status="error"
        role="alert"
        title="Could not load the inbox"
        description="Check your connection and try reloading."
      />
    </Stack>
  ),
});

function InboxPage() {
  const { issue } = Route.useSearch();
  const { data: questions } = useSuspenseQuery({ ...inboxQuery, refetchInterval: 4000 });
  const visible =
    issue === undefined ? questions : questions.filter((question) => question.issueId === issue);
  const open = visible.filter(isPendingQuestion);
  const resolved = visible.filter((question) => !isPendingQuestion(question));

  const subtitle =
    open.length === 0
      ? "Nothing needs a call from you."
      : open.length === 1
        ? "One agent needs a call from you."
        : `${open.length} questions need a call from you.`;

  return (
    <Stack gap={6}>
      <PageHeader title="Inbox" subtitle={subtitle} />
      {issue !== undefined && (
        <Banner
          status="info"
          title="Filtered to one issue"
          description="Showing questions associated with the selected issue."
          endContent={
            <Link to="/inbox" search={{}} color="accent" hasUnderline>
              View all questions
            </Link>
          }
        />
      )}
      <QuestionList
        title="Needs a call from you"
        questions={open}
        emptyTitle="No questions need an answer"
        emptyDescription="When an agent asks for input on one of your projects, it appears here."
      />
      <QuestionList
        title="Resolved"
        questions={resolved}
        emptyTitle="No resolved questions"
        emptyDescription="Answered questions and fallback outcomes appear here for reference."
      />
    </Stack>
  );
}

function QuestionList({
  title,
  questions,
  emptyTitle,
  emptyDescription,
}: {
  title: string;
  questions: Question[];
  emptyTitle: string;
  emptyDescription: string;
}) {
  return (
    <Stack gap={3}>
      <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
        <Heading level={2} color="inherit">
          {title}
        </Heading>
        <Text type="supporting" color="secondary">
          {questions.length}
        </Text>
      </Stack>
      {questions.length === 0 ? (
        <EmptyState title={emptyTitle} description={emptyDescription} isCompact headingLevel={3} />
      ) : (
        <Stack as="ul" gap={4}>
          {questions.map((question) => (
            <Stack as="li" key={question.id} data-question-id={question.id}>
              {isPendingQuestion(question) ? (
                <FocusCard question={question} />
              ) : (
                <ResolvedQuestion question={question} />
              )}
            </Stack>
          ))}
        </Stack>
      )}
    </Stack>
  );
}

function ResolvedQuestion({ question }: { question: Question }) {
  return (
    <Section variant="muted" padding={4}>
      <Stack gap={2}>
        <Link
          to="/issues/$issueId"
          params={{ issueId: question.issueId }}
          search={{ inspector: true }}
          color="primary"
        >
          <Stack as="span" direction="horizontal" gap={3} vAlign="center" wrap="wrap">
            <Text as="span" type="supporting" color="secondary">
              {question.projectKey}-{question.issueNumber}
            </Text>
            <Text as="span" type="body" color="primary">
              {question.issueTitle}
            </Text>
          </Stack>
        </Link>
        <QuestionDetails question={question} nested />
      </Stack>
    </Section>
  );
}
