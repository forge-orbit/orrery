import { Divider } from "@astryxdesign/core/Divider";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { Question } from "@orrery/contract";
import { StatusPill, type StatusPillKind } from "../../lib/StatusPill.tsx";
import { formatDateTime, formatDeadlineStatus, formatFullDateTime } from "../../lib/time.ts";

const statusMeta: Record<Question["status"], { status: StatusPillKind; label: string }> = {
  open: { status: "needs_input", label: "Needs input" },
  paused: { status: "needs_input", label: "Paused" },
  answered: { status: "done", label: "Answered" },
  fallback_used: { status: "backlog", label: "Fallback used" },
};

export function isPendingQuestion(question: Question) {
  return question.status === "open" || question.status === "paused";
}

export function QuestionDetails({
  question,
  nested = false,
}: {
  question: Question;
  nested?: boolean;
}) {
  const deadline = question.responseDeadlineAt;
  const status = statusMeta[question.status];
  const pending = isPendingQuestion(question);
  const deadlineStatus = formatDeadlineStatus(deadline);

  const details = (
    <Stack gap={2}>
      <Stack
        padding={nested ? 0 : 3}
        gap={1}
        {...(nested ? {} : { "data-inbox-fallback": pending ? "attention" : "resolved" })}
      >
        <Text
          as="span"
          type="supporting"
          size="xsm"
          weight="semibold"
          color={pending ? "inherit" : "secondary"}
          {...(pending && !nested ? { "data-inbox-fallback-label": "" } : {})}
        >
          {question.authorizedFallback === null
            ? pending
              ? "Plan B, if you don't weigh in"
              : "Proposed fallback"
            : "Fallback used"}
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
  );

  return (
    <Stack gap={2}>
      <Stack direction="horizontal" gap={1.5} vAlign="center" justify="between" wrap="wrap">
        <Stack as="span" data-question-status={question.status}>
          <StatusPill status={status.status} label={status.label} size="sm" hasIcon={false} />
        </Stack>
        <Text type="supporting" size="xsm" color="secondary">
          <time dateTime={deadline} title={formatFullDateTime(deadline)}>
            {pending && deadlineStatus !== null
              ? deadlineStatus.label
              : `Deadline ${formatDateTime(deadline)}`}
          </time>
        </Text>
      </Stack>
      <Text
        as="p"
        display="block"
        type="body"
        size="sm"
        color="primary"
        weight="semibold"
        data-question-text=""
      >
        {question.question}
      </Text>
      {nested ? (
        <>
          <Divider />
          {details}
        </>
      ) : (
        details
      )}
    </Stack>
  );
}
