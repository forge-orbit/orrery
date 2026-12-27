import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type { IssueReviewVisit } from "@orrery/contract";
import { formatFullDateTime } from "../../lib/time.ts";
import { Link } from "../../lib/Link.tsx";
import { summarizeReviewHandoff, isReviewHandoffVisit } from "./review-handoff.ts";

export interface ReviewHandoffCardProps {
  issueId: string;
  workspaceId?: string | undefined;
  visit: IssueReviewVisit;
}

/**
 * The captured handoff comparison for the issue's current Review stay (#405).
 * A dirty handoff shows **Awaiting commit** and names its source runner and
 * owner; an early stop or failed capture explains manual selection. The
 * reviewer and server gain no Git write permission.
 */
export function ReviewHandoffCard({ issueId, workspaceId, visit }: ReviewHandoffCardProps) {
  if (!isReviewHandoffVisit(visit)) return null;
  const summary = summarizeReviewHandoff(visit.handoff);
  const handoff = visit.handoff;
  const dispatchLink =
    handoff !== null && handoff.sourceRunnerId !== null && handoff.sourceDispatchId !== null ? (
      <Link
        to="/live/$runnerId/$dispatchId"
        params={{
          runnerId: handoff.sourceRunnerId,
          dispatchId: handoff.sourceDispatchId,
        }}
        search={{
          issueId,
          ...(workspaceId === undefined ? {} : { workspaceId }),
        }}
        data-review-handoff-dispatch={handoff.sourceDispatchId}
        color="accent"
        weight="semibold"
        hasUnderline
      >
        Source dispatch
      </Link>
    ) : null;

  return (
    <Card padding={4}>
      <Stack
        gap={3}
        data-review-handoff={handoff?.state ?? "manual"}
        data-review-visit={visit.id}
        data-review-visit-sequence={String(visit.sequence)}
      >
        <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
          <Heading level={2} color="inherit">
            {summary.title}
          </Heading>
          <Token label={summary.label} color={summary.tone} size="sm" />
          <Text as="span" type="supporting" size="xsm" color="secondary">
            {`Visit #${visit.sequence}`}
          </Text>
        </Stack>
        <Text as="p" display="block" type="supporting" color="secondary">
          {summary.description}
        </Text>
        {(summary.revisions !== null || dispatchLink !== null || handoff !== null) && (
          <Stack direction="horizontal" gap={2} wrap="wrap" vAlign="center">
            {summary.revisions !== null && (
              <Text as="span" type="code" size="sm" color="primary">
                {summary.revisions}
              </Text>
            )}
            {summary.source !== null && (
              <Text as="span" type="supporting" size="xsm" color="secondary">
                {summary.source}
              </Text>
            )}
            {dispatchLink}
            {handoff !== null && (
              <Text as="span" type="supporting" size="xsm" color="secondary">
                {`Captured ${formatFullDateTime(handoff.capturedAt)}`}
              </Text>
            )}
          </Stack>
        )}
      </Stack>
    </Card>
  );
}
