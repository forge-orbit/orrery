import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { Section } from "@astryxdesign/core/Section";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useToast } from "@astryxdesign/core/Toast";
import type { Question } from "@orrery/contract";
import { useQuery, useQueryClient, useSuspenseInfiniteQuery } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { type FormEvent, type ReactNode, useState } from "react";
import { sessionQuery } from "../features/accounts/index.ts";
import { AgentBadge } from "../features/agents/index.ts";
import {
  answerQuestion,
  inboxPageQuery,
  inboxQueryKey,
  isPendingQuestion,
  issueQuestionsQuery,
} from "../features/inbox/index.ts";
import { myWorkQuery } from "../features/my-work/index.ts";
import { workspaceRunsQuery } from "../features/runs/index.ts";
import { ApiProblemError } from "../lib/api.ts";
import { FeedbackBanner } from "../lib/FeedbackBanner.tsx";
import { EmptyState, PageFrame } from "../lib/index.ts";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";
import { StatusPill, type StatusPillKind } from "../lib/StatusPill.tsx";
import { formatDateTime, formatDeadlineStatus, formatFullDateTime } from "../lib/time.ts";

export const Route = createFileRoute("/inbox")({
  validateSearch: (search: Record<string, unknown>): { issue?: string } =>
    typeof search.issue === "string" && search.issue.length > 0 ? { issue: search.issue } : {},
  loaderDeps: ({ search }) => ({ issue: search.issue }),
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.fetchQuery(sessionQuery);
    if (!session.signedIn) throw redirect({ to: "/signin" });
  },
  loader: async ({ context, deps }) => {
    await Promise.all([
      context.queryClient.ensureInfiniteQueryData(inboxPageQuery("pending", deps.issue)),
      context.queryClient.ensureInfiniteQueryData(inboxPageQuery("resolved", deps.issue)),
    ]);
  },
  component: InboxPage,
  errorComponent: () => (
    <PageFrame width="reading">
      <Stack gap={5}>
        <PageHeader title="Inbox" hasDivider={false} />
        <FeedbackBanner
          status="error"
          role="alert"
          title="Could not load the inbox"
          description="Check your connection and try reloading."
        />
      </Stack>
    </PageFrame>
  ),
});

const RESOLVED_STATUS_META: Record<
  Exclude<Question["status"], "open" | "paused">,
  { status: StatusPillKind; label: string }
> = {
  answered: { status: "done", label: "Answered" },
  fallback_used: { status: "backlog", label: "Fallback used" },
};

function summarizeInbox(openCount: number, resolvedCount: number): string {
  if (openCount === 0 && resolvedCount === 0) {
    return "Questions from agents waiting for your direction appear here.";
  }
  if (openCount === 0) {
    return "All caught up. No agents are waiting on your call right now.";
  }
  if (openCount === 1) {
    return "One agent needs a call from you before its Plan B deadline.";
  }
  return `${openCount} agents need a call from you before their Plan B deadline.`;
}

function InboxPage() {
  const { issue } = Route.useSearch();
  const pendingQuery = useSuspenseInfiniteQuery({
    ...inboxPageQuery("pending", issue),
    refetchInterval: 4000,
  });
  const resolvedQuery = useSuspenseInfiniteQuery({
    ...inboxPageQuery("resolved", issue),
    refetchInterval: 10_000,
  });
  // A poll or answer can move a question between pages or sections.
  const seen = new Set<string>();
  function uniqueRows(pages: Question[][]) {
    return pages.flat().filter(({ id }) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }
  const open = uniqueRows(pendingQuery.data.pages);
  const resolved = uniqueRows(resolvedQuery.data.pages);

  function loadMore(query: typeof pendingQuery, label: string) {
    if (!query.hasNextPage) return null;
    return (
      <Stack hAlign="start">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          label={label}
          isLoading={query.isFetchingNextPage}
          isDisabled={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        />
        {query.isFetchNextPageError && <Text>Could not load more questions. Try again.</Text>}
      </Stack>
    );
  }

  return (
    <PageFrame width="reading">
      <Stack gap={5} data-inbox-page="">
        <PageHeader
          title="Inbox"
          subtitle={
            pendingQuery.hasNextPage
              ? "Showing the earliest deadlines first."
              : summarizeInbox(open.length, resolved.length)
          }
          hasDivider={false}
          actions={
            open.length > 0 ? (
              <StatusPill
                status="needs_input"
                label={`${open.length}${pendingQuery.hasNextPage ? "+" : ""} open`}
                hasIcon={false}
              />
            ) : undefined
          }
        />
        {issue !== undefined && (
          <FeedbackBanner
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
          title="Needs an answer"
          questions={open}
          emptyTitle="No questions need an answer"
          emptyDescription="When an agent asks for input on one of your projects, it appears here."
          expandFirst
          footer={loadMore(pendingQuery, "Load more pending")}
        />
        <QuestionList
          title="Resolved"
          questions={resolved}
          emptyTitle="No resolved questions"
          emptyDescription="Answered questions and fallback outcomes appear here for reference."
          hasTopDivider
          footer={loadMore(resolvedQuery, "Load older resolved")}
        />
      </Stack>
    </PageFrame>
  );
}

function QuestionList({
  title,
  questions,
  emptyTitle,
  emptyDescription,
  hasTopDivider = false,
  expandFirst = false,
  footer,
}: {
  title: string;
  questions: Question[];
  emptyTitle: string;
  emptyDescription: string;
  hasTopDivider?: boolean;
  expandFirst?: boolean;
  footer?: ReactNode;
}) {
  return (
    <Section
      variant="transparent"
      {...(hasTopDivider ? { dividers: ["top" as const] } : {})}
      padding={0}
      paddingBlockStart={hasTopDivider ? 5 : 0}
    >
      <Stack gap={3}>
        <Stack direction="horizontal" gap={1.5} vAlign="center" wrap="wrap">
          <Heading level={2} color="inherit">
            {title}
          </Heading>
          {questions.length > 0 && <Badge label={questions.length} />}
        </Stack>
        {questions.length === 0 ? (
          <EmptyState
            heading={emptyTitle}
            description={emptyDescription}
            isCompact
            headingLevel={3}
          />
        ) : (
          <Stack as="ul" gap={3}>
            {questions.map((question, index) => (
              <QuestionCard
                key={question.id}
                question={question}
                defaultExpanded={expandFirst && index === 0}
              />
            ))}
          </Stack>
        )}
        {footer}
      </Stack>
    </Section>
  );
}

function QuestionCard({
  question,
  defaultExpanded,
}: {
  question: Question;
  defaultExpanded: boolean;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const { data: runs = [] } = useQuery(workspaceRunsQuery(question.workspaceId));
  const run = runs.find((entry) => entry.id === question.runId);
  const pending = isPendingQuestion(question);
  const [composerOpen, setComposerOpen] = useState(defaultExpanded);
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState<"custom" | "fallback" | null>(null);

  const agentName = run?.agentName ?? "Agent";
  const deadline = question.responseDeadlineAt;
  const deadlineStatus = formatDeadlineStatus(deadline);
  const deadlinePillLabel =
    deadlineStatus === null
      ? "Deadline set"
      : deadlineStatus.isExpired
        ? "Deadline passed"
        : deadlineStatus.label;

  async function submitAnswer(body: string, mode: "custom" | "fallback") {
    const trimmed = body.trim();
    if (trimmed === "" || submitting !== null) return;
    setSubmitting(mode);
    setError(undefined);
    try {
      await answerQuestion(question.id, trimmed);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: inboxQueryKey }),
        queryClient.invalidateQueries({ queryKey: myWorkQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: issueQuestionsQuery(question.issueId).queryKey }),
      ]);
      setAnswer("");
      toast({ body: mode === "fallback" ? "Went with Plan B." : "Answer sent." });
    } catch (cause) {
      setError(
        cause instanceof ApiProblemError
          ? cause.message
          : "Could not submit the answer. Please try again.",
      );
    } finally {
      setSubmitting(null);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitAnswer(answer, "custom");
  }

  if (!pending) {
    const meta =
      question.status === "answered"
        ? RESOLVED_STATUS_META.answered
        : RESOLVED_STATUS_META.fallback_used;
    const resolvedAt = question.resolvedAt ?? question.answeredAt ?? question.responseDeadlineAt;
    return (
      <Stack as="li" data-question-id={question.id} data-inbox-card="resolved">
        <Card data-pending="false" padding={4}>
          <Stack gap={3}>
            <Stack direction="horizontal" gap={2} justify="between" vAlign="center" wrap="wrap">
              <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
                <Stack as="span" data-question-status={question.status}>
                  <StatusPill status={meta.status} label={meta.label} size="sm" hasIcon={false} />
                </Stack>
                {run !== undefined && (
                  <AgentBadge harness={run.harness} name={run.agentName} size="sm" />
                )}
              </Stack>
              <Text type="supporting" size="xsm" color="secondary">
                <time dateTime={resolvedAt} title={formatFullDateTime(resolvedAt)}>
                  {formatDateTime(resolvedAt)}
                </time>
              </Text>
            </Stack>

            <Stack gap={1}>
              <Link
                to="/issues/$issueId"
                params={{ issueId: question.issueId }}
                search={{ inspector: true }}
                color="primary"
                weight="semibold"
              >
                <Stack as="span" direction="horizontal" gap={1.5} vAlign="center" wrap="wrap">
                  <Text as="span" type="code" size="xsm" color="secondary">
                    {question.projectKey}-{question.issueNumber}
                  </Text>
                  <Text as="span" type="body" size="sm" weight="semibold" color="primary">
                    {question.issueTitle}
                  </Text>
                </Stack>
              </Link>
              <Text
                as="p"
                display="block"
                type="body"
                size="sm"
                color="secondary"
                data-question-text=""
              >
                {question.question}
              </Text>
            </Stack>

            <Stack padding={3} gap={2} data-inbox-fallback="resolved">
              <Stack gap={0.5}>
                <Text as="span" type="supporting" size="xsm" weight="semibold" color="secondary">
                  {question.authorizedFallback === null ? "Proposed fallback" : "Fallback used"}
                </Text>
                <Text as="p" display="block" type="body" size="sm" color="primary">
                  {question.authorizedFallback ?? question.proposedFallback}
                </Text>
              </Stack>
              {question.answer !== null && (
                <Stack gap={0.5}>
                  <Text as="span" type="supporting" size="xsm" weight="semibold" color="secondary">
                    Answer
                  </Text>
                  <Text
                    as="p"
                    display="block"
                    type="body"
                    size="sm"
                    color="primary"
                    data-question-answer=""
                  >
                    {question.answer}
                  </Text>
                </Stack>
              )}
              {question.followUp !== null && (
                <Stack gap={0.5}>
                  <Text as="span" type="supporting" size="xsm" weight="semibold" color="secondary">
                    Follow-up
                  </Text>
                  <Text
                    as="p"
                    display="block"
                    type="body"
                    size="sm"
                    color="primary"
                    data-question-follow-up=""
                  >
                    {question.followUp}
                  </Text>
                </Stack>
              )}
            </Stack>
          </Stack>
        </Card>
      </Stack>
    );
  }

  return (
    <Stack as="li" data-question-id={question.id} data-inbox-card="open">
      <Card data-pending="true" padding={4}>
        <Stack gap={3}>
          <Stack direction="horizontal" gap={2} justify="between" vAlign="center" wrap="wrap">
            <Stack
              as="span"
              direction="horizontal"
              gap={1.5}
              vAlign="center"
              wrap="wrap"
              data-inbox-agent-callout={defaultExpanded ? "focus" : "default"}
            >
              <AgentBadge harness={run?.harness} name={agentName} size="sm" />
              <Text as="span" type="supporting" size="sm" weight="semibold" color="inherit">
                needs a call from you
              </Text>
              <Stack as="span" data-question-status={question.status}>
                {question.status === "paused" ? (
                  <StatusPill status="needs_input" label="Paused" size="sm" hasIcon={false} />
                ) : (
                  <Text as="span" type="supporting" size="2xs" color="secondary">
                    · Open
                  </Text>
                )}
              </Stack>
            </Stack>
            <Stack as="span" data-inbox-deadline="">
              <time dateTime={deadline} title={formatFullDateTime(deadline)}>
                <StatusPill
                  status={defaultExpanded || deadlineStatus?.isExpired ? "needs_input" : "backlog"}
                  label={deadlinePillLabel}
                  size="sm"
                  hasIcon={false}
                />
              </time>
            </Stack>
          </Stack>

          <Stack gap={1}>
            <Link
              to="/issues/$issueId"
              params={{ issueId: question.issueId }}
              search={{ inspector: true }}
              color="primary"
              weight="semibold"
            >
              <Heading level={3} color="inherit">
                {question.issueTitle}
              </Heading>
            </Link>
            <Text as="p" display="block" type="supporting" color="secondary" data-question-text="">
              <Text as="span" type="code" size="xsm" color="secondary">
                {question.projectKey}-{question.issueNumber}
              </Text>
              {` — ${question.question}`}
            </Text>
          </Stack>

          <Stack
            padding={3}
            gap={1}
            data-inbox-fallback={defaultExpanded ? "attention" : "resolved"}
          >
            <Text
              as="span"
              type="supporting"
              size="xsm"
              weight="semibold"
              color={defaultExpanded ? "inherit" : "secondary"}
              {...(defaultExpanded ? { "data-inbox-fallback-label": "" } : {})}
            >
              Plan B, if you don&apos;t weigh in
            </Text>
            <Text as="p" display="block" type="body" size="sm" color="primary">
              {question.proposedFallback}
            </Text>
          </Stack>

          {question.canAnswer ? (
            composerOpen ? (
              <form onSubmit={onSubmit} aria-label="Answer agent question">
                <Stack gap={2}>
                  <Stack direction="horizontal" gap={2} vAlign="center" data-inbox-composer="">
                    <StackItem size="fill">
                      <TextInput
                        id={`answer-${question.id}`}
                        label="Answer"
                        isLabelHidden
                        placeholder={`Or tell ${agentName} what you'd prefer…`}
                        value={answer}
                        onChange={setAnswer}
                        isDisabled={submitting !== null}
                        width="100%"
                      />
                    </StackItem>
                    <StackItem size="static">
                      <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          label="Go with Plan B"
                          isDisabled={submitting !== null}
                          isLoading={submitting === "fallback"}
                          onClick={() => void submitAnswer(question.proposedFallback, "fallback")}
                        />
                        <Button
                          type="submit"
                          variant="primary"
                          size="sm"
                          label="Answer question"
                          isDisabled={submitting !== null || answer.trim() === ""}
                          isLoading={submitting === "custom"}
                        />
                      </Stack>
                    </StackItem>
                  </Stack>
                  {error !== undefined && (
                    <FeedbackBanner status="error" role="alert" title={error} />
                  )}
                </Stack>
              </form>
            ) : (
              <Stack gap={2}>
                <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    label="Go with Plan B"
                    isDisabled={submitting !== null}
                    isLoading={submitting === "fallback"}
                    onClick={() => void submitAnswer(question.proposedFallback, "fallback")}
                  />
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    label="Reply"
                    isDisabled={submitting !== null}
                    onClick={() => setComposerOpen(true)}
                  />
                </Stack>
                {error !== undefined && (
                  <FeedbackBanner status="error" role="alert" title={error} />
                )}
              </Stack>
            )
          ) : (
            <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
              Only project contributors can answer this question.
            </Text>
          )}
        </Stack>
      </Card>
    </Stack>
  );
}
