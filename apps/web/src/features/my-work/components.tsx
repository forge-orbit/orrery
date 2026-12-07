import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { Section } from "@astryxdesign/core/Section";
import { Stack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import {
  type MyWorkActiveSession,
  type MyWorkAssignedIssue,
  type MyWorkQuestion,
  type MyWorkResponse,
} from "@orrery/contract";
import { useQuery } from "@tanstack/react-query";
import { Check, Play } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { ApiProblemError } from "../../lib/api.ts";
import { HarnessBadge } from "../../lib/harness.tsx";
import { Link } from "../../lib/Link.tsx";
import { LoadingRows } from "../../lib/LoadingRows.tsx";
import { PageHeader } from "../../lib/PageHeader.tsx";
import { formatFullDateTime, timeAgo, timeLeft } from "../../lib/time.ts";
import { FocusCard, inboxQuery } from "../inbox/index.ts";
import { issueStatusLabels, PriorityBadge } from "../projects/index.ts";
import { NewIssueButton } from "../shell/index.ts";

const number = new Intl.NumberFormat();

const currency = new Intl.NumberFormat(undefined, {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 6,
});

export function MyWorkSections({ work }: { work: MyWorkResponse }) {
  const { data: inbox = [] } = useQuery({ ...inboxQuery, refetchInterval: 4000 });
  // The most urgent question that can be answered here gets the card; the rest are rows.
  const byDeadline = work.needsInputQuestions.toSorted((a, b) =>
    a.responseDeadlineAt.localeCompare(b.responseDeadlineAt),
  );
  const focus = byDeadline
    .map((item) => ({ item, question: inbox.find((entry) => entry.id === item.id) }))
    .find((entry) => entry.question !== undefined);
  const others = byDeadline.filter((item) => item.id !== focus?.item.id);
  const inReview = work.assignedIssues.filter((issue) => issue.status === "review");

  return (
    <Stack gap={6}>
      <Stack gap={4} data-my-work-section="needs-input">
        {focus?.question !== undefined && (
          <Stack data-my-work-question-id={focus.item.id}>
            <FocusCard question={focus.question} projectName={focus.item.projectName} />
          </Stack>
        )}
        {byDeadline.length === 0 && inReview.length === 0 && (
          <Stack padding={4} data-all-clear="">
            <EmptyState
              icon={<Icon icon={Check} />}
              title="All clear"
              description="Nothing needs you right now. Hand a new issue to an agent?"
              isCompact
              headingLevel={2}
              actions={
                <NewIssueButton
                  label="Hand an issue to an agent"
                  variant="secondary"
                  hasIcon={false}
                />
              }
            />
          </Stack>
        )}
        {(others.length > 0 || inReview.length > 0) && (
          <Stack gap={3}>
            <SectionTitle title="Also waiting on you" count={others.length + inReview.length} />
            <Section variant="muted" padding={2}>
              <List hasDividers aria-label="Also waiting on you">
                {others.map((question) => (
                  <QuestionRow key={question.id} question={question} />
                ))}
                {inReview.map((issue) => (
                  <WaitingRow
                    key={issue.id}
                    rowKey={issue.id}
                    glyph="review"
                    identifier={issue.identifier}
                    title={issue.title}
                    meta={`Finished ${timeAgo(issue.updatedAt)}`}
                    action={
                      <Button
                        variant="secondary"
                        size="sm"
                        label="Check the work"
                        href={`/issues/${issue.id}`}
                      />
                    }
                  />
                ))}
              </List>
            </Section>
          </Stack>
        )}
      </Stack>

      {/* As in the design, a section with nothing in it is left out rather than shown empty. */}
      {work.activeAgentSessions.length > 0 && (
        <Stack gap={3} data-my-work-section="active-sessions">
          <SectionTitle title="Your agents" />
          <Stack as="ul" data-card-grid="">
            {work.activeAgentSessions.map((session) => (
              <AgentTile key={session.sessionId} session={session} />
            ))}
          </Stack>
        </Stack>
      )}

      {work.assignedIssues.length > 0 && (
        <Stack gap={3} data-my-work-section="assigned-issues">
          <SectionTitle title="Assigned to me" count={work.assignedIssues.length} />
          <List hasDividers aria-label="Assigned to me">
            {work.assignedIssues.map((issue) => (
              <AssignedIssueRow key={issue.id} issue={issue} />
            ))}
          </List>
        </Stack>
      )}
    </Stack>
  );
}

function SectionTitle({ title, count }: { title: string; count?: number }) {
  return (
    <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
      <Heading level={2} color="inherit">
        {title}
      </Heading>
      {count !== undefined && (
        <Text type="supporting" color="secondary">
          {count}
        </Text>
      )}
    </Stack>
  );
}

/** One row of "Also waiting on you": glyph, key, title, then who did what and the next step. */
function WaitingRow({
  rowKey,
  glyph,
  identifier,
  title,
  meta,
  action,
  ...rest
}: {
  rowKey: string;
  glyph: "review" | "question";
  identifier: string;
  title: string;
  meta: ReactNode;
  action: ReactNode;
  "data-my-work-question-id"?: string;
}) {
  return (
    <ListItem
      {...rest}
      itemKey={rowKey}
      label={
        <Stack as="span" direction="horizontal" gap={4} vAlign="center">
          <Stack as="span" data-row-glyph={glyph} aria-hidden="true" />
          <Text as="span" type="body" color="secondary">
            {identifier}
          </Text>
          <Text as="span" type="body" color="primary" maxLines={1}>
            {title}
          </Text>
        </Stack>
      }
      endContent={
        <Stack direction="horizontal" gap={3} vAlign="center">
          <Text type="supporting" color="secondary">
            {meta}
          </Text>
          {action}
        </Stack>
      }
    />
  );
}

function AssignedIssueRow({ issue }: { issue: MyWorkAssignedIssue }) {
  const linkRef = useRef<HTMLAnchorElement>(null);
  return (
    <ListItem
      data-my-work-issue-id={issue.id}
      itemKey={issue.id}
      interactiveRef={linkRef}
      label={
        <Link ref={linkRef} to="/issues/$issueId" params={{ issueId: issue.id }}>
          <Stack as="span" direction="horizontal" gap={1.5} vAlign="center" wrap="wrap">
            <Text as="span" type="code" color="inherit">
              {issue.identifier}
            </Text>{" "}
            <Text as="span" type="body" weight="semibold" color="primary">
              {issue.title}
            </Text>
          </Stack>
        </Link>
      }
      description={
        <Stack as="span" direction="horizontal" gap={1.5} vAlign="center" wrap="wrap">
          <Text as="span" type="supporting" color="secondary">
            {issue.workspaceName} · {issue.projectName} · {issueStatusLabels[issue.status]}
          </Text>
          {issue.needsInput && <Token label="Needs input" color="orange" size="sm" />}
        </Stack>
      }
      endContent={<PriorityBadge priority={issue.priority} />}
    />
  );
}

function AgentTile({ session }: { session: MyWorkActiveSession }) {
  const telemetry = [
    session.inputTokens === null ? undefined : `${number.format(session.inputTokens)} input tokens`,
    session.outputTokens === null
      ? undefined
      : `${number.format(session.outputTokens)} output tokens`,
    session.costUsdMicros === null
      ? undefined
      : `${currency.format(session.costUsdMicros / 1_000_000)} cost`,
  ].filter((part) => part !== undefined);
  const stopping = session.stopRequestedAt !== null;

  return (
    <Stack as="li" data-my-work-session-id={session.sessionId}>
      <Card padding={4}>
        <Stack gap={3}>
          <Stack direction="horizontal" gap={2} justify="between" vAlign="center">
            <Stack direction="horizontal" gap={2} vAlign="center">
              <StatusDot
                variant={stopping ? "warning" : "success"}
                label={stopping ? "stopping" : "working"}
              />
              <Text type="body" weight="semibold" color="primary">
                {session.agentName}
              </Text>
            </Stack>
            <Token
              label={stopping ? "stopping" : "working"}
              color={stopping ? "orange" : "green"}
              size="sm"
              data-session-status={stopping ? "stopping" : "active"}
            />
          </Stack>
          <Text type="body" color="primary" display="block" maxLines={2}>
            {session.issueTitle}
          </Text>
          <Text type="supporting" color="secondary">
            {session.issueIdentifier} · {session.projectName} ·{" "}
            <HarnessBadge harness={session.harness} empty="unknown" />
            {session.model === null ? "" : ` · ${session.model}`}
            {telemetry.length > 0 ? ` · ${telemetry.join(" · ")}` : ""}
          </Text>
          <Stack direction="horizontal" gap={2} justify="between" vAlign="center">
            <Text type="supporting" color="secondary" maxLines={1}>
              {session.stopRequestedAt !== null
                ? `Stop requested ${timeAgo(session.stopRequestedAt)}`
                : session.progress === ""
                  ? "Working"
                  : session.progress}
            </Text>
            <Button
              variant="ghost"
              size="sm"
              label="Watch live"
              icon={<Icon icon={Play} />}
              href={`/issues/${session.issueId}?inspector=true&session=${session.sessionId}`}
            />
          </Stack>
        </Stack>
      </Card>
    </Stack>
  );
}

function QuestionRow({ question }: { question: MyWorkQuestion }) {
  const left = timeLeft(question.responseDeadlineAt);
  return (
    <WaitingRow
      data-my-work-question-id={question.id}
      rowKey={question.id}
      glyph="question"
      identifier={question.issueIdentifier}
      title={question.issueTitle}
      meta={
        <time
          dateTime={question.responseDeadlineAt}
          title={formatFullDateTime(question.responseDeadlineAt)}
        >
          {question.agentName} has a question
          {question.status === "paused"
            ? " · paused"
            : left === undefined
              ? " · deciding now"
              : ` · ${left} to answer`}
        </time>
      }
      action={
        <Button
          variant="secondary"
          size="sm"
          label="Answer"
          href={`/inbox?issue=${question.issueId}`}
        />
      }
    />
  );
}

export function MyWorkErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const problem = error instanceof ApiProblemError ? error.problem : undefined;

  return (
    <Stack gap={5} data-my-work-error="">
      <PageHeader title="My work" subtitle="We couldn't reach your agents." />
      <Banner
        container="section"
        status="error"
        role="alert"
        title={problem?.title ?? "Couldn't load your work"}
        description={
          problem === undefined
            ? "Check your connection, then try again."
            : (problem.errors?.[0]?.detail ?? problem.detail)
        }
        collapsible={false}
        endContent={
          onRetry === undefined ? undefined : (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              label="Try again"
              onClick={onRetry}
            />
          )
        }
      />
      <LoadingRows rows={3} />
    </Stack>
  );
}
