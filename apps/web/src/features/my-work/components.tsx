import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Divider } from "@astryxdesign/core/Divider";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Selector } from "@astryxdesign/core/Selector";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useToast } from "@astryxdesign/core/Toast";
import {
  type MyWorkActiveSession,
  type MyWorkAssignedIssue,
  type MyWorkQuestion,
  type MyWorkResponse,
} from "@orrery/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { GitBranch, Plus } from "lucide-react";
import { type FormEvent, useState } from "react";
import { ApiProblemError } from "../../lib/api.ts";
import { DenseRow, DenseRowList } from "../../lib/DenseRow.tsx";
import { EmptyState } from "../../lib/EmptyState.tsx";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { OverlayDialog, OverlayDialogActions, PageFrame } from "../../lib/index.ts";
import { Link } from "../../lib/Link.tsx";
import { PageHeader } from "../../lib/PageHeader.tsx";
import { PlanStepsList } from "../../lib/PlanStepsList.tsx";
import { PriorityBadge } from "../../lib/PriorityBadge.tsx";
import { StatusPill } from "../../lib/StatusPill.tsx";
import { formatDeadlineStatus, formatFullDateTime, timeAgo } from "../../lib/time.ts";
import { AgentBadge } from "../agents/index.ts";
import { answerQuestion, inboxQueryKey, issueQuestionsQuery } from "../inbox/index.ts";
import { projectsQuery } from "../projects/index.ts";
import { workspacesQuery } from "../workspaces/index.ts";
import { myWorkQuery } from "./queries.ts";

export interface NeedsInputFocusState {
  sortedQuestions: MyWorkQuestion[];
  focusQuestion: MyWorkQuestion | undefined;
  remainingQuestions: MyWorkQuestion[];
  isFocusResolved: boolean;
}

/**
 * Keeps the question currently being answered stable across refreshes, and
 * keeps it visible in a read-only resolved state if it disappears while a
 * draft is present so text is never routed to another question.
 */
export function resolveNeedsInputFocusState(
  questions: readonly MyWorkQuestion[],
  pinnedQuestion: MyWorkQuestion | null,
  resolvedQuestionIds: Readonly<Record<string, true>>,
): NeedsInputFocusState {
  const sortedQuestions = questions.toSorted((a, b) =>
    a.responseDeadlineAt.localeCompare(b.responseDeadlineAt),
  );
  const livePinned =
    pinnedQuestion === null
      ? undefined
      : sortedQuestions.find((question) => question.id === pinnedQuestion.id);
  const focusQuestion = livePinned ?? pinnedQuestion ?? sortedQuestions[0];
  const isFocusResolved =
    focusQuestion !== undefined &&
    (resolvedQuestionIds[focusQuestion.id] === true ||
      (pinnedQuestion !== null &&
        focusQuestion.id === pinnedQuestion.id &&
        livePinned === undefined));
  const remainingQuestions =
    focusQuestion === undefined
      ? []
      : sortedQuestions.filter((question) => question.id !== focusQuestion.id);
  return { sortedQuestions, focusQuestion, remainingQuestions, isFocusResolved };
}

export function MyWorkSections({ work }: { work: MyWorkResponse }) {
  return (
    <Stack gap={6}>
      <NeedsInputSection questions={work.needsInputQuestions} />

      <Stack gap={3} data-my-work-section="assigned-issues">
        <Stack direction="horizontal" gap={2} justify="between" vAlign="center" wrap="wrap">
          <SectionHeading title="Assigned to me" count={work.assignedIssues.length} />
          <Text type="supporting" color="secondary">
            Cross-workspace
          </Text>
        </Stack>
        {work.assignedIssues.length === 0 ? (
          <EmptyState
            heading="Nothing assigned to you"
            description="Open issues assigned to you appear here across all your workspaces."
            isCompact
            headingLevel={3}
          />
        ) : (
          <Card padding={4}>
            <DenseRowList label="Assigned to me" hasDividers>
              {work.assignedIssues.map((issue) => (
                <AssignedIssueRow key={issue.id} issue={issue} />
              ))}
            </DenseRowList>
          </Card>
        )}
      </Stack>

      <Stack gap={3} data-my-work-section="active-sessions">
        <SectionHeading title="My active agent sessions" count={work.activeAgentSessions.length} />
        {work.activeAgentSessions.length === 0 ? (
          <EmptyState
            heading="No active agent sessions"
            description="Live sessions running under your agents appear here as soon as they claim an issue."
            isCompact
            headingLevel={3}
          />
        ) : (
          <Stack data-agent-cards-grid="">
            {work.activeAgentSessions.map((session) => (
              <ActiveSessionCard key={session.sessionId} session={session} />
            ))}
          </Stack>
        )}
      </Stack>
    </Stack>
  );
}

function SectionHeading({ title, count }: { title: string; count: number }) {
  return (
    <Stack direction="horizontal" gap={1.5} vAlign="center" wrap="wrap">
      <Heading level={2} color="inherit">
        {title}
      </Heading>
      {count > 0 && <Badge label={count} />}
    </Stack>
  );
}

function NeedsInputSection({ questions }: { questions: readonly MyWorkQuestion[] }) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [pinnedQuestion, setPinnedQuestion] = useState<MyWorkQuestion | null>(null);
  const [resolvedQuestionIds, setResolvedQuestionIds] = useState<Record<string, true>>({});
  const { sortedQuestions, focusQuestion, remainingQuestions, isFocusResolved } =
    resolveNeedsInputFocusState(questions, pinnedQuestion, resolvedQuestionIds);

  function handleDraftChange(question: MyWorkQuestion, nextValue: string) {
    setDrafts((current) => ({ ...current, [question.id]: nextValue }));
    if (nextValue.trim() !== "") {
      setPinnedQuestion((current) => (current?.id === question.id ? current : question));
    } else if (!isFocusResolved) {
      setPinnedQuestion((current) => (current?.id === question.id ? null : current));
    }
  }

  function handleSubmitted(questionId: string) {
    setDrafts((current) => {
      if (!(questionId in current)) return current;
      const next = { ...current };
      delete next[questionId];
      return next;
    });
    setPinnedQuestion((current) => (current?.id === questionId ? null : current));
  }

  function handleResolved(question: MyWorkQuestion) {
    setPinnedQuestion((current) => current ?? question);
    setResolvedQuestionIds((current) => ({ ...current, [question.id]: true }));
  }

  function handleDismissResolved(questionId: string) {
    handleSubmitted(questionId);
  }

  return (
    <Stack gap={3} data-my-work-section="needs-input">
      <SectionHeading title="Needs input" count={sortedQuestions.length} />
      {focusQuestion === undefined ? (
        <EmptyState
          heading="No questions need your input"
          description="Open or paused questions on your projects appear here with a link to answer them."
          isCompact
          headingLevel={3}
        />
      ) : (
        <Stack gap={3}>
          <QuestionFocusCard
            key={focusQuestion.id}
            question={focusQuestion}
            draft={drafts[focusQuestion.id] ?? ""}
            isResolved={isFocusResolved}
            onDraftChange={(value) => handleDraftChange(focusQuestion, value)}
            onSubmitted={() => handleSubmitted(focusQuestion.id)}
            onResolved={() => handleResolved(focusQuestion)}
            onDismissResolved={() => handleDismissResolved(focusQuestion.id)}
          />
          {remainingQuestions.length > 0 && (
            <Card padding={4}>
              <Stack gap={2}>
                <Text as="p" type="supporting" weight="semibold" color="secondary">
                  More waiting on you
                </Text>
                <Divider />
                <DenseRowList label="More questions needing input" hasDividers>
                  {remainingQuestions.map((question) => (
                    <QuestionRow key={question.id} question={question} />
                  ))}
                </DenseRowList>
              </Stack>
            </Card>
          )}
        </Stack>
      )}
    </Stack>
  );
}

function QuestionFocusCard({
  question,
  draft,
  isResolved,
  onDraftChange,
  onSubmitted,
  onResolved,
  onDismissResolved,
}: {
  question: MyWorkQuestion;
  draft: string;
  isResolved: boolean;
  onDraftChange: (value: string) => void;
  onSubmitted: () => void;
  onResolved: () => void;
  onDismissResolved: () => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [submitting, setSubmitting] = useState<"custom" | "fallback" | null>(null);
  const [error, setError] = useState<string>();

  const deadline = formatDeadlineStatus(question.responseDeadlineAt);
  const deadlineLabel =
    deadline === null ? "Deadline set" : deadline.isExpired ? "Deadline passed" : deadline.label;

  async function submitAnswer(body: string, mode: "custom" | "fallback") {
    const trimmed = body.trim();
    if (trimmed === "" || submitting !== null || isResolved || !question.canAnswer) return;
    setSubmitting(mode);
    setError(undefined);
    try {
      await answerQuestion(question.id, trimmed);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: myWorkQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: inboxQueryKey }),
        queryClient.invalidateQueries({ queryKey: issueQuestionsQuery(question.issueId).queryKey }),
      ]);
      onSubmitted();
      toast({ body: mode === "fallback" ? "Went with Plan B." : "Answer sent." });
    } catch (cause) {
      if (cause instanceof ApiProblemError && cause.code === "question_resolved") {
        onResolved();
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: myWorkQuery.queryKey }),
          queryClient.invalidateQueries({ queryKey: inboxQueryKey }),
          queryClient.invalidateQueries({
            queryKey: issueQuestionsQuery(question.issueId).queryKey,
          }),
        ]);
      } else {
        setError(
          cause instanceof ApiProblemError
            ? cause.message
            : "Could not submit your answer. Please try again.",
        );
      }
    } finally {
      setSubmitting(null);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitAnswer(draft, "custom");
  }

  return (
    <Stack
      data-my-work-question-id={question.id}
      {...(isResolved ? { "data-my-work-question-resolved": "" } : {})}
    >
      <Card padding={4}>
        <Stack gap={3}>
          <Stack direction="horizontal" gap={2} justify="between" vAlign="center" wrap="wrap">
            <Stack
              as="span"
              direction="horizontal"
              gap={1.5}
              vAlign="center"
              wrap="wrap"
              data-my-work-agent-callout=""
            >
              <AgentBadge name={question.agentName} size="sm" />
              <Text as="span" type="supporting" size="sm" weight="semibold" color="inherit">
                {isResolved ? "question resolved" : "needs a call from you"}
              </Text>
              {isResolved ? (
                <StatusPill status="done" label="Resolved" hasIcon={false} />
              ) : (
                question.status === "paused" && (
                  <StatusPill status="needs_input" label="Paused" hasIcon={false} />
                )
              )}
            </Stack>
            <Stack as="span" data-my-work-deadline="">
              <StatusPill
                status={isResolved ? "done" : "needs_input"}
                hasIcon={false}
                label={isResolved ? "Resolved" : deadlineLabel}
              />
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
            <Text as="p" display="block" type="supporting" color="secondary">
              <Text as="span" type="code" size="xsm" color="secondary">
                {question.issueIdentifier}
              </Text>
              {` · ${question.projectName} · ${question.workspaceName}: ${question.question} · Asked `}
              <time dateTime={question.createdAt} title={formatFullDateTime(question.createdAt)}>
                {timeAgo(question.createdAt)}
              </time>
            </Text>
          </Stack>

          <Stack padding={3} gap={1} data-my-work-fallback="">
            <Text
              as="span"
              type="supporting"
              size="xsm"
              weight="semibold"
              color="inherit"
              data-my-work-fallback-label=""
            >
              Plan B, if you don&apos;t weigh in
            </Text>
            <Text as="p" display="block" type="body" size="sm" color="primary">
              {question.proposedFallback}
            </Text>
          </Stack>

          {isResolved && (
            <FeedbackBanner
              status="warning"
              title="This question is no longer pending here"
              description="Copy your draft before moving to the next question. Sending is disabled."
              endContent={
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  label="Show next question"
                  onClick={onDismissResolved}
                />
              }
            />
          )}

          {question.canAnswer || isResolved || draft.trim() !== "" ? (
            <form onSubmit={onSubmit} aria-label="Answer agent question">
              <Stack gap={2}>
                <Stack direction="horizontal" gap={2} vAlign="center" data-my-work-composer="">
                  <StackItem size="fill">
                    <TextInput
                      id={`my-work-answer-${question.id}`}
                      label="Your answer"
                      isLabelHidden
                      placeholder={`Or tell ${question.agentName} what you'd prefer…`}
                      value={draft}
                      onChange={onDraftChange}
                      isDisabled={submitting !== null || (!question.canAnswer && !isResolved)}
                      isReadOnly={isResolved}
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
                        isDisabled={submitting !== null || isResolved || !question.canAnswer}
                        isLoading={submitting === "fallback"}
                        onClick={() => void submitAnswer(question.proposedFallback, "fallback")}
                      />
                      <Button
                        type="submit"
                        variant="primary"
                        size="sm"
                        label="Send answer"
                        isDisabled={
                          submitting !== null ||
                          isResolved ||
                          !question.canAnswer ||
                          draft.trim() === ""
                        }
                        isLoading={submitting === "custom"}
                      />
                    </Stack>
                  </StackItem>
                </Stack>
                {!question.canAnswer && !isResolved && (
                  <Text as="p" type="supporting" color="secondary">
                    Only project contributors can answer this question.
                  </Text>
                )}
                {error !== undefined && (
                  <FeedbackBanner status="error" role="alert" title={error} />
                )}
              </Stack>
            </form>
          ) : (
            <Text as="p" type="supporting" color="secondary">
              Only project contributors can answer this question.
            </Text>
          )}

          <Stack direction="horizontal" justify="end" vAlign="center">
            <Link to="/inbox" search={{ issue: question.issueId }} color="accent" hasUnderline>
              Answer in Inbox
            </Link>
          </Stack>
        </Stack>
      </Card>
    </Stack>
  );
}

function QuestionRow({ question }: { question: MyWorkQuestion }) {
  const deadline = formatDeadlineStatus(question.responseDeadlineAt);
  return (
    <Stack data-my-work-question-id={question.id}>
      <DenseRow
        isAttention
        density="default"
        leading={
          <StatusPill
            status="needs_input"
            label={question.status === "paused" ? "Paused" : "Needs input"}
          />
        }
        title={
          <Text as="span" type="body" size="sm" weight="medium" color="primary">
            {question.question}
          </Text>
        }
        description={
          <Text as="span" type="supporting" size="xsm" color="secondary">
            {`${question.workspaceName} · ${question.projectName} · ${question.issueIdentifier} ${question.issueTitle} · ${question.agentName} · Plan B: ${question.proposedFallback} · Asked `}
            <time dateTime={question.createdAt} title={formatFullDateTime(question.createdAt)}>
              {timeAgo(question.createdAt)}
            </time>
            {" · "}
            <time
              dateTime={question.responseDeadlineAt}
              title={formatFullDateTime(question.responseDeadlineAt)}
            >
              {deadline?.label ?? "Deadline set"}
            </time>
          </Text>
        }
        trailing={
          <Link to="/inbox" search={{ issue: question.issueId }} color="accent" hasUnderline>
            Answer in Inbox
          </Link>
        }
      />
    </Stack>
  );
}

function AssignedIssueRow({ issue }: { issue: MyWorkAssignedIssue }) {
  const navigate = useNavigate();
  const isReview = issue.status === "review";

  return (
    <Stack data-my-work-issue-id={issue.id}>
      <DenseRow
        isInteractive
        align="center"
        leading={
          <Link to="/issues/$issueId" params={{ issueId: issue.id }} color="secondary">
            <Text as="span" type="code" size="xsm" color="secondary">
              {issue.identifier}
            </Text>
          </Link>
        }
        title={
          <Link
            to="/issues/$issueId"
            params={{ issueId: issue.id }}
            color="primary"
            weight="medium"
          >
            {issue.title}
          </Link>
        }
        description={
          <Text as="span" type="supporting" size="xsm" color="secondary">
            {`${issue.workspaceName} · ${issue.projectName} · Updated `}
            <time dateTime={issue.updatedAt} title={formatFullDateTime(issue.updatedAt)}>
              {timeAgo(issue.updatedAt)}
            </time>
          </Text>
        }
        meta={
          <>
            <StatusPill
              status={issue.status}
              {...(isReview ? { label: "In review" } : {})}
              hasIcon={false}
            />
            {issue.needsInput && <StatusPill status="needs_input" hasIcon={false} />}
            {issue.priority !== "none" && (
              <PriorityBadge priority={issue.priority} hasIcon={false} />
            )}
          </>
        }
        trailing={
          <Button
            type="button"
            variant="secondary"
            size="sm"
            label={isReview ? "Check work" : "Open issue"}
            onClick={() => void navigate({ to: "/issues/$issueId", params: { issueId: issue.id } })}
          />
        }
      />
    </Stack>
  );
}

function ActiveSessionCard({ session }: { session: MyWorkActiveSession }) {
  const navigate = useNavigate();
  const isStopping = session.stopRequestedAt !== null;
  const isDisconnected = session.disconnectedAt !== null;
  const isRunnerBacked = session.runnerId !== null && session.dispatchId !== null;
  const runnerLabel = session.runnerDisplayName ?? session.runnerId;

  const metaParts = [
    `${session.workspaceName} · ${session.projectName}`,
    session.harness === null ? null : `Harness ${session.harness}`,
    session.model === null ? null : `Model ${session.model}`,
    runnerLabel,
    session.effort === null ? null : `Effort ${session.effort}`,
    session.dispatchState === null ? null : `Dispatch ${session.dispatchState}`,
  ].filter((part): part is string => part !== null && part !== "");

  return (
    <Stack data-my-work-session-id={session.sessionId}>
      <Card padding={4}>
        <Stack gap={3}>
          <Stack direction="horizontal" gap={2} justify="between" vAlign="center" wrap="wrap">
            <AgentBadge harness={session.harness} name={session.agentName} size="md" />
            {isStopping ? (
              <Stack as="span" data-session-status="stopping">
                <StatusPill status="needs_input" label="Stop requested" hasIcon={false} />
              </Stack>
            ) : isDisconnected ? (
              <Stack as="span" data-session-status="disconnected">
                <StatusPill status="needs_input" label="Disconnected" hasIcon={false} />
              </Stack>
            ) : (
              <StatusPill status="active_agent" label="working" hasIcon={false} />
            )}
          </Stack>

          <Stack gap={1}>
            <Link
              to="/issues/$issueId"
              params={{ issueId: session.issueId }}
              search={{ inspector: true, session: session.sessionId }}
              color="primary"
              weight="semibold"
            >
              <Stack as="span" direction="horizontal" gap={1.5} vAlign="center" wrap="wrap">
                <Text as="span" type="code" size="xsm" color="secondary">
                  {session.issueIdentifier}
                </Text>
                <Text as="span" type="body" size="sm" weight="semibold" color="primary">
                  {session.issueTitle}
                </Text>
              </Stack>
            </Link>

            {session.progress !== "" && (
              <Text as="p" display="block" type="supporting" size="xsm" color="secondary">
                {session.progress}
              </Text>
            )}

            <Stack direction="horizontal" gap={1.5} vAlign="center" wrap="wrap">
              <Text as="span" type="supporting" size="xsm" color="secondary">
                {metaParts.join(" · ")}
              </Text>
              {session.branchName !== null && (
                <Stack as="span" direction="horizontal" gap={0.5} vAlign="center">
                  <Icon icon={GitBranch} size="xsm" color="secondary" aria-hidden="true" />
                  <Text as="span" type="code" size="2xs" color="secondary" maxLines={1}>
                    {session.branchName}
                  </Text>
                </Stack>
              )}
              {session.progressUpdatedAt !== null ? (
                <Text as="span" type="supporting" size="xsm" color="secondary">
                  {"· Updated "}
                  <time
                    dateTime={session.progressUpdatedAt}
                    title={formatFullDateTime(session.progressUpdatedAt)}
                  >
                    {timeAgo(session.progressUpdatedAt)}
                  </time>
                </Text>
              ) : (
                <Text as="span" type="supporting" size="xsm" color="secondary">
                  {"· Started "}
                  <time dateTime={session.createdAt} title={formatFullDateTime(session.createdAt)}>
                    {timeAgo(session.createdAt)}
                  </time>
                </Text>
              )}
            </Stack>

            {isDisconnected && session.disconnectedAt !== null && (
              <Text
                as="p"
                type="supporting"
                size="xsm"
                weight="medium"
                color="inherit"
                data-my-work-attention-text=""
              >
                {"Disconnected "}
                <time
                  dateTime={session.disconnectedAt}
                  title={formatFullDateTime(session.disconnectedAt)}
                >
                  {timeAgo(session.disconnectedAt)}
                </time>
              </Text>
            )}
          </Stack>

          <PlanStepsList steps={session.planSteps} headingLevel={4} />

          <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
            {isRunnerBacked && session.runnerId !== null && session.dispatchId !== null ? (
              <Stack as="span" data-watch-live-button="">
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  label="Watch live"
                  onClick={() =>
                    void navigate({
                      to: "/live/$runnerId/$dispatchId",
                      params: {
                        runnerId: session.runnerId!,
                        dispatchId: session.dispatchId!,
                      },
                      search: {
                        issueId: session.issueId,
                        workspaceId: session.workspaceId,
                      },
                    })
                  }
                />
              </Stack>
            ) : (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                label="Inspect"
                onClick={() =>
                  void navigate({
                    to: "/issues/$issueId",
                    params: { issueId: session.issueId },
                    search: { inspector: true, session: session.sessionId },
                  })
                }
              />
            )}
          </Stack>
        </Stack>
      </Card>
    </Stack>
  );
}

export function NewIssueDialogButton() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [workspaceId, setWorkspaceId] = useState("");
  const [projectId, setProjectId] = useState("");

  const workspaces = useQuery({ ...workspacesQuery, enabled: open });
  const activeWorkspaceId = workspaceId || workspaces.data?.[0]?.id || "";
  const projects = useQuery({
    ...projectsQuery(activeWorkspaceId),
    enabled: open && activeWorkspaceId !== "",
  });
  const activeProjectId = projectId || projects.data?.[0]?.id || "";
  const writableProjects = (projects.data ?? []).filter(
    (project) => project.accessLevel !== "read",
  );
  const selectedProject =
    writableProjects.find((project) => project.id === activeProjectId) ?? writableProjects[0];

  function onConfirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (selectedProject === undefined) return;
    setOpen(false);
    void navigate({
      to: "/projects/$projectId/issues/new",
      params: { projectId: selectedProject.id },
    });
  }

  const isCompact = useMediaQuery("(max-width: 62rem)");

  return (
    <>
      {isCompact ? (
        <IconButton
          label="New issue"
          tooltip="New issue"
          variant="primary"
          size="sm"
          data-compact-trigger=""
          icon={<Icon icon={Plus} />}
          onClick={() => setOpen(true)}
        />
      ) : (
        <Button
          type="button"
          variant="primary"
          size="sm"
          label="New issue"
          icon={<Icon icon={Plus} />}
          onClick={() => setOpen(true)}
        />
      )}
      <OverlayDialog
        isOpen={open}
        onOpenChange={setOpen}
        purpose="form"
        title="New issue"
        subtitle="Choose a workspace and project for the new issue."
        width="28rem"
        footer={
          <OverlayDialogActions
            confirmLabel="Continue"
            confirmType="submit"
            confirmForm="my-work-new-issue-form"
            isConfirmDisabled={selectedProject === undefined}
          />
        }
      >
        <form id="my-work-new-issue-form" onSubmit={onConfirm}>
          <Stack gap={3}>
            <Selector
              id="my-work-new-issue-workspace"
              label="Workspace"
              value={activeWorkspaceId}
              isDisabled={workspaces.isPending}
              onChange={(next) => {
                setWorkspaceId(next);
                setProjectId("");
              }}
              options={(workspaces.data ?? []).map((ws) => ({ value: ws.id, label: ws.name }))}
            />
            <Selector
              id="my-work-new-issue-project"
              label="Project"
              value={selectedProject?.id ?? ""}
              isDisabled={projects.isPending || writableProjects.length === 0}
              onChange={setProjectId}
              options={writableProjects.map((project) => ({
                value: project.id,
                label: `${project.name} (${project.key})`,
              }))}
            />
            {!projects.isPending && activeWorkspaceId !== "" && writableProjects.length === 0 && (
              <FeedbackBanner
                status="info"
                title="No writable projects"
                description="Choose another workspace or create a project first."
              />
            )}
          </Stack>
        </form>
      </OverlayDialog>
    </>
  );
}

export function MyWorkErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const problem = error instanceof ApiProblemError ? error.problem : undefined;

  return (
    <PageFrame width="reading">
      <Stack gap={5} data-my-work-error="">
        <PageHeader title="My work" />
        <FeedbackBanner
          container="section"
          status="error"
          role="alert"
          title={problem?.title ?? "Could not load My work"}
          description={
            problem === undefined
              ? "Check your connection and try again."
              : (problem.errors?.[0]?.detail ?? problem.detail)
          }
          collapsible={false}
          endContent={
            onRetry === undefined ? undefined : (
              <Button type="button" size="sm" variant="secondary" label="Retry" onClick={onRetry} />
            )
          }
        />
      </Stack>
    </PageFrame>
  );
}
