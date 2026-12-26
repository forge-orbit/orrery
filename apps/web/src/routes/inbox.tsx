import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { Kbd } from "@astryxdesign/core/Kbd";
import { Section } from "@astryxdesign/core/Section";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { useToast } from "@astryxdesign/core/Toast";
import type { Question } from "@orrery/contract";
import { useQuery, useQueryClient, useSuspenseInfiniteQuery } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import { ArrowUpRight, ChevronLeft } from "lucide-react";
import { type FormEvent, type KeyboardEvent, type ReactNode, useState } from "react";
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
import { EmptyState, LoadingRows, PageFrame } from "../lib/index.ts";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";
import { StatusPill, type StatusPillKind } from "../lib/StatusPill.tsx";
import { useAppShortcuts } from "../lib/shortcuts.ts";
import { formatDateTime, formatDeadlineStatus, formatFullDateTime } from "../lib/time.ts";

export const Route = createFileRoute("/inbox")({
  validateSearch: (search: Record<string, unknown>) => ({
    ...(typeof search.issue === "string" && search.issue ? { issue: search.issue } : {}),
    ...(typeof search.question === "string" && search.question
      ? { question: search.question }
      : {}),
  }),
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
  pendingComponent: InboxLoadingState,
  errorComponent: () => (
    <PageFrame width="wide">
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

function InboxLoadingState() {
  return (
    <PageFrame width="wide">
      <Stack gap={5} data-inbox-loading="">
        <PageHeader
          title="Inbox"
          subtitle={
            <Text as="span" type="supporting" role="status">
              Loading questions…
            </Text>
          }
          hasDivider={false}
        />
        <LoadingRows rows={5} label="Loading inbox questions" hasLeading hasTrailing />
      </Stack>
    </PageFrame>
  );
}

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
  const { issue, question: requested } = Route.useSearch();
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

  const questions = [...open, ...resolved];
  const [initialId, setInitialId] = useState(questions[0]?.id);
  const initial = questions.find((q) => q.id === initialId) ?? questions[0];
  if (initial?.id !== initialId) setInitialId(initial?.id);
  const selected = requested ? questions.find((q) => q.id === requested) : initial;
  const position = questions.findIndex((q) => q.id === selected?.id);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const navigate = Route.useNavigate();
  function move(offset: number) {
    const next = questions[position + offset];
    if (!next) return;
    void navigate({
      search: (prev) => ({ ...prev, question: next.id }),
      replace: !!requested,
      resetScroll: false,
    }).then(() => {
      document
        .querySelector<HTMLElement>("[data-question-link][data-current=true]")
        ?.scrollIntoView({ block: "nearest" });
    });
  }
  useAppShortcuts([
    { keys: "j", onPress: () => move(1) },
    { keys: "k", onPress: () => move(-1) },
  ]);
  function row(q: Question) {
    const active = q.id === selected?.id;
    const pending = isPendingQuestion(q);
    return (
      <Stack as="li" key={q.id}>
        <Link
          to="/inbox"
          search={(prev) => ({ ...prev, question: q.id })}
          replace={!!requested}
          resetScroll={false}
          data-question-link=""
          data-current={String(active)}
          color="primary"
          hasUnderline={false}
        >
          <Stack as="span" gap={0.5} paddingBlock={2} paddingInline={2}>
            <Stack as="span" direction="horizontal" gap={2} justify="between" wrap="wrap">
              <Text as="span" type="code" size="xsm" color="secondary">
                {q.projectKey}-{q.issueNumber}
              </Text>
              <Text as="span" type="supporting" size="xsm" color="secondary">
                {drafts[q.id]?.answer ? "Draft · " : ""}
                {pending
                  ? q.status === "paused"
                    ? "Paused"
                    : (formatDeadlineStatus(q.responseDeadlineAt)?.label ?? "Open")
                  : q.status === "answered"
                    ? "Answered"
                    : "Fallback used"}
              </Text>
            </Stack>
            <Text as="span" type="body" size="sm" weight="semibold" maxLines={1}>
              {q.issueTitle}
            </Text>
            <Text as="span" type="supporting" size="sm" color="secondary" maxLines={2}>
              {q.question}
            </Text>
          </Stack>
        </Link>
      </Stack>
    );
  }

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
    <PageFrame width="wide">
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
        {requested && !selected && (
          <FeedbackBanner
            status="info"
            title="This question is not in the loaded results"
            description="Choose another question or load more results."
          />
        )}
        <Stack data-inbox-layout="" data-detail={String(!!selected && (!!requested || !!issue))}>
          <Stack gap={4} data-inbox-index="">
            <QuestionList
              title="Needs an answer"
              row={row}
              questions={open}
              emptyTitle="No questions need an answer"
              emptyDescription="When an agent asks for input on one of your projects, it appears here."
              footer={loadMore(pendingQuery, "Load more pending")}
            />
            <QuestionList
              title="Resolved"
              row={row}
              questions={resolved}
              emptyTitle="No resolved questions"
              emptyDescription="Answered questions and fallback outcomes appear here for reference."
              hasTopDivider
              footer={loadMore(resolvedQuery, "Load older resolved")}
            />
          </Stack>
          {selected && (
            <Stack data-inbox-detail="" gap={3}>
              <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap" justify="between">
                {!issue && (
                  <Stack data-inbox-back="">
                    <Link to="/inbox" search={{}} replace color="primary">
                      <Stack as="span" direction="horizontal" align="center" gap={1}>
                        <Icon icon={ChevronLeft} size="xsm" color="inherit" aria-hidden="true" />
                        <Text as="span" type="inherit" size="sm" weight="medium" color="inherit">
                          All questions
                        </Text>
                      </Stack>
                    </Link>
                  </Stack>
                )}
                <Text type="supporting" size="sm" color="secondary">
                  {position + 1} of {questions.length}
                </Text>
                <Stack direction="horizontal" gap={2} vAlign="center">
                  <Stack direction="horizontal" gap={1} vAlign="center" data-inbox-kbd-hints="">
                    <Kbd keys="j" />
                    <Kbd keys="k" />
                    <Text as="span" type="supporting" size="xsm" color="secondary">
                      Move
                    </Text>
                  </Stack>
                  <Stack direction="horizontal" gap={1}>
                    <Button
                      label="Previous"
                      size="sm"
                      variant="secondary"
                      isDisabled={position <= 0}
                      onClick={() => move(-1)}
                    />
                    <Button
                      label="Next"
                      size="sm"
                      variant="secondary"
                      isDisabled={position >= questions.length - 1}
                      onClick={() => move(1)}
                    />
                  </Stack>
                </Stack>
              </Stack>
              <Stack as="ul">
                <QuestionCard
                  key={selected.id}
                  question={selected}
                  draft={drafts[selected.id] ?? {}}
                  updateDraft={(patch) =>
                    setDrafts((prev) => ({
                      ...prev,
                      [selected.id]: { ...prev[selected.id], ...patch },
                    }))
                  }
                />
              </Stack>
            </Stack>
          )}
        </Stack>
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
  row,
  footer,
}: {
  title: string;
  questions: Question[];
  emptyTitle: string;
  emptyDescription: string;
  hasTopDivider?: boolean;
  row: (q: Question) => ReactNode;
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
          <Stack as="ul" gap={1}>
            {questions.map(row)}
          </Stack>
        )}
        {footer}
      </Stack>
    </Section>
  );
}

interface Draft {
  answer?: string;
  error?: string | undefined;
  submitting?: "custom" | "fallback" | null;
}

function QuestionCard({
  question,
  draft,
  updateDraft,
}: {
  question: Question;
  draft: Draft;
  updateDraft: (patch: Draft) => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const { data: runs = [] } = useQuery(workspaceRunsQuery(question.workspaceId));
  const run = runs.find((entry) => entry.id === question.runId);
  const pending = isPendingQuestion(question);
  const { answer = "", error, submitting = null } = draft;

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
    updateDraft({ submitting: mode, error: undefined });
    try {
      await answerQuestion(question.id, trimmed);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: inboxQueryKey }),
        queryClient.invalidateQueries({ queryKey: myWorkQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: issueQuestionsQuery(question.issueId).queryKey }),
      ]);
      updateDraft({ answer: "" });
      toast({ body: mode === "fallback" ? "Went with Plan B." : "Answer sent." });
    } catch (cause) {
      updateDraft({
        error:
          cause instanceof ApiProblemError
            ? cause.message
            : "Could not submit the answer. Please try again.",
      });
    } finally {
      updateDraft({ submitting: null });
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitAnswer(answer, "custom");
  }

  function onComposerKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.nativeEvent.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && answer.trim() !== "") {
      event.preventDefault();
      void submitAnswer(answer, "custom");
    }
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
              <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
                <Text type="supporting" size="xsm" color="secondary">
                  <time dateTime={resolvedAt} title={formatFullDateTime(resolvedAt)}>
                    {formatDateTime(resolvedAt)}
                  </time>
                </Text>
                <Link
                  to="/issues/$issueId"
                  params={{ issueId: question.issueId }}
                  search={{ inspector: true }}
                  color="accent"
                  hasUnderline
                >
                  <Stack as="span" direction="horizontal" align="center" gap={1}>
                    <Text as="span" type="inherit" size="xsm" weight="medium" color="inherit">
                      Open issue
                    </Text>
                    <Icon icon={ArrowUpRight} size="xsm" color="inherit" aria-hidden="true" />
                  </Stack>
                </Link>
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
              {answer && (
                <Stack gap={1}>
                  <Text weight="semibold">Unsent draft</Text>
                  <Text>{answer}</Text>
                </Stack>
              )}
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
              data-inbox-agent-callout="focus"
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
            <Stack direction="horizontal" gap={2} vAlign="center" data-inbox-deadline="">
              <time dateTime={deadline} title={formatFullDateTime(deadline)}>
                <StatusPill
                  status="needs_input"
                  label={deadlinePillLabel}
                  size="sm"
                  hasIcon={false}
                />
              </time>
              <Link
                to="/issues/$issueId"
                params={{ issueId: question.issueId }}
                search={{ inspector: true }}
                color="accent"
                hasUnderline
              >
                <Stack as="span" direction="horizontal" align="center" gap={1}>
                  <Text as="span" type="inherit" size="xsm" weight="medium" color="inherit">
                    Open issue
                  </Text>
                  <Icon icon={ArrowUpRight} size="xsm" color="inherit" aria-hidden="true" />
                </Stack>
              </Link>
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

          <Stack padding={3} gap={1} data-inbox-fallback="attention">
            <Text
              as="span"
              type="supporting"
              size="xsm"
              weight="semibold"
              color="inherit"
              data-inbox-fallback-label=""
            >
              Plan B, if you don&apos;t weigh in
            </Text>
            <Text as="p" display="block" type="body" size="sm" color="primary">
              {question.proposedFallback}
            </Text>
          </Stack>

          {question.canAnswer ? (
            <form
              onSubmit={onSubmit}
              onKeyDown={onComposerKeyDown}
              aria-label="Answer agent question"
            >
              <Stack gap={2} data-inbox-composer="">
                <TextArea
                  id={`answer-${question.id}`}
                  label="Answer"
                  isLabelHidden
                  rows={2}
                  placeholder={`Or tell ${agentName} what you'd prefer…`}
                  value={answer}
                  onChange={(value) => updateDraft({ answer: value })}
                  isDisabled={submitting !== null}
                  width="100%"
                />
                <Stack direction="horizontal" gap={2} vAlign="center" justify="between" wrap="wrap">
                  <Text
                    as="span"
                    type="supporting"
                    size="xsm"
                    color="secondary"
                    data-inbox-kbd-hints=""
                  >
                    Ctrl/⌘ + Enter to send
                  </Text>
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
                </Stack>
                {error !== undefined && (
                  <FeedbackBanner status="error" role="alert" title={error} />
                )}
              </Stack>
            </form>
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
