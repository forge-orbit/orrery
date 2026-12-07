import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { List, ListItem } from "@astryxdesign/core/List";
import { Section } from "@astryxdesign/core/Section";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import {
  type MyWorkActiveSession,
  type MyWorkAssignedIssue,
  type MyWorkQuestion,
  type MyWorkResponse,
} from "@orrery/contract";
import { useQuery } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { useRef } from "react";
import { ApiProblemError } from "../../lib/api.ts";
import { AgentAvatar, HarnessBadge } from "../../lib/harness.tsx";
import { Link } from "../../lib/Link.tsx";
import { LoadingRows } from "../../lib/LoadingRows.tsx";
import { PageHeader } from "../../lib/PageHeader.tsx";
import { formatFullDateTime, relativeCountdown } from "../../lib/time.ts";
import { FocusCard, inboxQuery } from "../inbox/index.ts";
import { issueStatusLabels, PriorityBadge } from "../projects/index.ts";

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
            <FocusCard
              question={focus.question}
              projectName={focus.item.projectName}
              footer={
                <Stack hAlign="start">
                  <Link
                    to="/inbox"
                    search={{ issue: focus.item.issueId }}
                    color="secondary"
                    hasUnderline
                  >
                    Answer in Inbox
                  </Link>
                </Stack>
              }
            />
          </Stack>
        )}
        {byDeadline.length === 0 && (
          <Stack padding={4} data-all-clear="">
            <EmptyState
              icon={<Icon icon={Check} />}
              title="All clear"
              description="No agent is waiting on an answer from you."
              isCompact
              headingLevel={2}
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
                  <ListItem
                    key={issue.id}
                    itemKey={issue.id}
                    label={
                      <Text type="body" color="primary">
                        {issue.identifier} · {issue.title}
                      </Text>
                    }
                    description="Ready for your review"
                    endContent={
                      <Link
                        to="/issues/$issueId"
                        params={{ issueId: issue.id }}
                        color="primary"
                        weight="semibold"
                      >
                        Check the work
                      </Link>
                    }
                  />
                ))}
              </List>
            </Section>
          </Stack>
        )}
      </Stack>

      <Stack gap={3} data-my-work-section="active-sessions">
        <SectionTitle title="Your agents" count={work.activeAgentSessions.length} />
        {work.activeAgentSessions.length === 0 ? (
          <EmptyState
            title="No active agent sessions"
            description="Live sessions running under your agents appear here as soon as they claim an issue."
            isCompact
            headingLevel={3}
          />
        ) : (
          <Stack as="ul" data-card-grid="">
            {work.activeAgentSessions.map((session) => (
              <AgentTile key={session.sessionId} session={session} />
            ))}
          </Stack>
        )}
      </Stack>

      <Stack gap={3} data-my-work-section="assigned-issues">
        <SectionTitle title="Assigned to me" count={work.assignedIssues.length} />
        {work.assignedIssues.length === 0 ? (
          <EmptyState
            title="Nothing assigned to you"
            description="Open issues assigned to you appear here across all your workspaces."
            isCompact
            headingLevel={3}
          />
        ) : (
          <List hasDividers aria-label="Assigned to me">
            {work.assignedIssues.map((issue) => (
              <AssignedIssueRow key={issue.id} issue={issue} />
            ))}
          </List>
        )}
      </Stack>
    </Stack>
  );
}

function SectionTitle({ title, count }: { title: string; count: number }) {
  return (
    <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
      <Heading level={2} color="inherit">
        {title}
      </Heading>
      <Text type="supporting" color="secondary">
        {count}
      </Text>
    </Stack>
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
              <AgentAvatar name={session.agentName} harness={session.harness} size={18} />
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
          <Link
            to="/issues/$issueId"
            params={{ issueId: session.issueId }}
            search={{ inspector: true, session: session.sessionId }}
            color="primary"
            display="block"
          >
            <Text type="body" color="primary" display="block" maxLines={2}>
              {session.issueIdentifier} · {session.issueTitle}
            </Text>
          </Link>
          {session.progress !== "" && (
            <Text type="supporting" color="secondary">
              {session.progress}
            </Text>
          )}
          <Text type="supporting" color="secondary">
            {session.workspaceName} · {session.projectName} · Harness{" "}
            <HarnessBadge harness={session.harness} empty="unknown" /> · Model{" "}
            {session.model ?? "unknown"}
            {telemetry.length > 0 ? ` · ${telemetry.join(" · ")}` : ""}
          </Text>
        </Stack>
      </Card>
    </Stack>
  );
}

function QuestionRow({ question }: { question: MyWorkQuestion }) {
  return (
    <ListItem
      data-my-work-question-id={question.id}
      itemKey={question.id}
      label={
        <Stack as="span" direction="horizontal" gap={1.5} vAlign="center" wrap="wrap">
          <Token
            label={question.status === "paused" ? "Paused" : "Needs input"}
            color="orange"
            size="sm"
          />{" "}
          <Text as="span" type="body" weight="semibold" color="primary">
            {question.question}
          </Text>
        </Stack>
      }
      description={
        <Text as="span" type="supporting" color="secondary">
          {question.workspaceName} · {question.projectName} · {question.issueIdentifier}{" "}
          {question.issueTitle} · {question.agentName} · Due{" "}
          <time
            dateTime={question.responseDeadlineAt}
            title={formatFullDateTime(question.responseDeadlineAt)}
          >
            {relativeCountdown(question.responseDeadlineAt)}
          </time>
        </Text>
      }
      endContent={
        <Link to="/inbox" search={{ issue: question.issueId }} color="accent" hasUnderline>
          Answer in Inbox
        </Link>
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
