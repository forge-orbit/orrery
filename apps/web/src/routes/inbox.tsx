import { Banner } from "@astryxdesign/core/Banner";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { Question } from "@orrery/contract";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { sessionQuery } from "../features/accounts/index.ts";
import { FocusCard, inboxQuery, isPendingQuestion } from "../features/inbox/index.ts";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";
import { formatFullDateTime, timeAgo } from "../lib/time.ts";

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

const COUNT_WORDS = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];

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
        : `${COUNT_WORDS[open.length] ?? open.length} agents need a call from you.`;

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
        <Stack
          as="ul"
          gap={questions.every(isPendingQuestion) ? 4 : 0}
          data-resolved-list={questions.every(isPendingQuestion) ? undefined : ""}
        >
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

/** A settled question as one row, as drawn: dot, key, title, and how it was settled. */
function ResolvedQuestion({ question }: { question: Question }) {
  const { data: session } = useQuery(sessionQuery);
  const me = session?.signedIn === true ? session.humanId : undefined;
  const settledAt = question.answeredAt ?? question.resolvedAt ?? question.createdAt;
  const how =
    question.status === "fallback_used"
      ? "Plan B used"
      : question.answeredByHumanId !== null && question.answeredByHumanId === me
        ? "You answered"
        : "Answered";
  return (
    <Stack gap={0.5} paddingBlock={2} paddingInline={4}>
      <Stack direction="horizontal" gap={4} vAlign="center" justify="between">
        <Link
          to="/issues/$issueId"
          params={{ issueId: question.issueId }}
          search={{ inspector: true }}
          color="primary"
        >
          <Stack as="span" direction="horizontal" gap={4} vAlign="center">
            <Stack as="span" data-row-glyph="done" aria-hidden="true" />
            <Text as="span" type="body" color="secondary">
              {question.projectKey}-{question.issueNumber}
            </Text>
            <Text as="span" type="body" color="primary" maxLines={1}>
              {question.issueTitle}
            </Text>
          </Stack>
        </Link>
        <Text type="supporting" color="secondary" data-question-status={question.status}>
          <time dateTime={settledAt} title={formatFullDateTime(settledAt)}>
            {how} {timeAgo(settledAt)}
          </time>
        </Text>
      </Stack>
      {question.answer !== null && question.answer !== "" && (
        <Stack paddingInlineStart={6}>
          <Text type="supporting" color="secondary" maxLines={1} data-question-answer="">
            {question.answer}
          </Text>
        </Stack>
      )}
    </Stack>
  );
}
