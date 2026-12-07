import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import type { Question } from "@orrery/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { ApiProblemError } from "../../lib/api.ts";
import { AgentAvatar } from "../../lib/harness.tsx";
import { Link } from "../../lib/Link.tsx";
import { timeLeft } from "../../lib/time.ts";
import { IssueMentionTextArea, issuesQuery } from "../projects/index.ts";
import { workspaceRunsQuery } from "../runs/index.ts";
import { answerQuestion } from "./commands.ts";
import { inboxQuery, issueQuestionsQuery } from "./queries.ts";

/** The amber pill: "59 min to decide" while there is time, otherwise the question's state. */
export function decisionLabel(question: Pick<Question, "status" | "responseDeadlineAt">): string {
  if (question.status === "paused") return "Paused";
  if (question.status === "answered") return "Answered";
  if (question.status === "fallback_used") return "Plan B used";
  const left = timeLeft(question.responseDeadlineAt);
  return left === undefined ? "Deciding now" : `${left} to decide`;
}

/** A pending question as the one decision to make: who asks, what, the fallback and the answer. */
export function FocusCard({
  question,
  projectName,
  footer,
}: {
  question: Question;
  projectName?: string;
  footer?: ReactNode;
}) {
  const { data: runs = [] } = useQuery(workspaceRunsQuery(question.workspaceId));
  const run = runs.find((entry) => entry.id === question.runId);
  const agentName = run?.agentName ?? "An agent";

  return (
    <Card data-pending="true" padding={6}>
      <Stack gap={3}>
        <Stack direction="horizontal" gap={2} justify="between" vAlign="center" wrap="wrap">
          <Stack direction="horizontal" gap={2} vAlign="center" data-focus-agent="">
            {run !== undefined && (
              <AgentAvatar name={run.agentName} harness={run.harness} size={18} />
            )}
            <Text type="body" weight="semibold" color="inherit">
              {agentName} needs a call from you
            </Text>
          </Stack>
          <Token
            label={decisionLabel(question)}
            color="orange"
            size="sm"
            data-question-status={question.status}
          />
        </Stack>
        <Stack gap={1}>
          <Link
            to="/issues/$issueId"
            params={{ issueId: question.issueId }}
            search={{ inspector: true }}
            color="primary"
          >
            <Heading level={3} color="inherit">
              {question.issueTitle}
            </Heading>
          </Link>
          <Text type="supporting" color="secondary">
            {question.projectKey}-{question.issueNumber}
            {projectName === undefined ? "" : ` · ${projectName}`}
          </Text>
        </Stack>
        <Text as="p" display="block" type="body" color="primary" data-question-text="">
          {question.question}
        </Text>
        <Stack gap={0.5} padding={3} data-muted-well="">
          <Text type="supporting" weight="semibold" color="secondary">
            Plan B, if you don't weigh in
          </Text>
          <Text as="p" display="block" type="body" color="primary">
            {question.authorizedFallback ?? question.proposedFallback}
          </Text>
        </Stack>
        {question.canAnswer && <AnswerForm question={question} agentName={agentName} />}
        {footer}
      </Stack>
    </Card>
  );
}

function AnswerForm({ question, agentName }: { question: Question; agentName: string }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [mentionsEnabled, setMentionsEnabled] = useState(false);
  const { data: projectIssues = [] } = useQuery({
    ...issuesQuery(question.projectId),
    enabled: mentionsEnabled,
  });
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  // One line is enough for most answers; the full editor adds Markdown, mentions and files.
  const [expanded, setExpanded] = useState(false);
  const prompt = `Or tell ${agentName} what you'd prefer`;

  async function send(text: string) {
    if (submitting || text.trim() === "") return;
    setSubmitting(true);
    setError(undefined);
    try {
      const resolved = await answerQuestion(question.id, text);
      queryClient.setQueryData(inboxQuery.queryKey, (current: Question[] | undefined) =>
        current?.map((item) => (item.id === resolved.id ? resolved : item)),
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: inboxQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: issueQuestionsQuery(question.issueId).queryKey }),
        queryClient.invalidateQueries({ queryKey: ["my-work"] }),
      ]);
      setAnswer("");
      toast({ body: "Answer sent." });
    } catch (cause) {
      setError(
        cause instanceof ApiProblemError
          ? cause.message
          : "Could not submit the answer. Please try again.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void send(answer);
  }

  return (
    <form onSubmit={onSubmit} aria-label="Answer agent question">
      <Stack gap={2}>
        <Stack direction="horizontal" gap={2} vAlign="end" wrap="wrap">
          <StackItem size="fill">
            {expanded ? (
              <IssueMentionTextArea
                label="Answer"
                id={`answer-${question.id}`}
                htmlName="answer"
                placeholder={prompt}
                value={answer}
                onChange={(next) => {
                  setMentionsEnabled(true);
                  setAnswer(next);
                }}
                rows={4}
                required
                issues={projectIssues}
                projectId={question.projectId}
                mentionsEnabled={mentionsEnabled}
                onFocus={() => setMentionsEnabled(true)}
              />
            ) : (
              <TextInput
                id={`answer-${question.id}`}
                htmlName="answer"
                label="Answer"
                isLabelHidden
                placeholder={prompt}
                value={answer}
                onChange={setAnswer}
              />
            )}
          </StackItem>
          <Button
            type="button"
            variant="secondary"
            label="Go with plan B"
            isDisabled={submitting}
            onClick={() => void send(question.proposedFallback)}
          />
          <Button
            type="submit"
            variant="primary"
            label="Send answer"
            endContent={<Icon icon={ArrowRight} />}
            isLoading={submitting}
          />
        </Stack>
        {/* At rest the card is exactly the design; the longer editor appears once you start typing. */}
        {(expanded || answer !== "") && (
          <Stack hAlign="start">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              label={expanded ? "Use a single line" : "Markdown and files"}
              onClick={() => setExpanded((value) => !value)}
            />
          </Stack>
        )}
        {error !== undefined && <Banner status="error" role="alert" title={error} />}
      </Stack>
    </form>
  );
}
