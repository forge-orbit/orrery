import { Banner } from "@astryxdesign/core/Banner";
import { Selector } from "@astryxdesign/core/Selector";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import type { ExpectedReview, Issue, IssueDetail } from "@orrery/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiProblemError } from "../../lib/api.ts";
import { invalidateIssueReviewQueries } from "../../lib/review-query-keys.ts";
import { HumanAvatar } from "../../lib/avatar.tsx";
import { useReviewDecision } from "./ReviewInterruptionWarning.tsx";
import { updateIssue } from "./commands.ts";
import {
  invalidateReviewQueueForProject,
  issueActivityQuery,
  issueQuery,
  issuesQuery,
  projectActivityQuery,
} from "./queries.ts";

export type AssigneeCandidate = {
  value: string;
  label: string;
  humanId: string;
};

export function AssigneeControl({
  issue,
  candidates,
  canContribute,
  expectedReview,
  requesterId,
}: {
  issue: Issue;
  candidates: readonly AssigneeCandidate[];
  canContribute: boolean;
  /** Fences reassignment out of a review against a changed attempt (#409). */
  requesterId?: string | null | undefined;
  expectedReview?: ExpectedReview | undefined;
}) {
  const decision = useReviewDecision();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const value = currentValue(issue);

  async function onChange(nextValue: string) {
    if (nextValue === value) return;
    setSaving(true);
    setError(undefined);
    const chosen = candidates.find((candidate) => candidate.value === nextValue);
    try {
      const updated = await updateIssue(issue.id, {
        assigneeHumanId: chosen?.humanId ?? null,
        ...(expectedReview === undefined ? {} : { expectedReview }),
      });
      queryClient.setQueryData<IssueDetail>(issueQuery(issue.id).queryKey, (old) =>
        old === undefined ? old : { ...old, ...updated },
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issueQuery(issue.id).queryKey }),
        queryClient.invalidateQueries({ queryKey: issuesQuery(issue.projectId).queryKey }),
        queryClient.invalidateQueries({
          queryKey: projectActivityQuery(issue.projectId).queryKey,
        }),
        queryClient.invalidateQueries({ queryKey: issueActivityQuery(issue.id).queryKey }),
        invalidateReviewQueueForProject(queryClient, issue.projectId),
        invalidateIssueReviewQueries(queryClient, issue.id),
      ]);
      toast({ body: chosen ? `Assigned to ${chosen.label}.` : "Assignee cleared." });
    } catch (cause) {
      if (cause instanceof ApiProblemError && cause.code === "review_conflict") {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: issueQuery(issue.id).queryKey }),
          invalidateIssueReviewQueries(queryClient, issue.id),
          invalidateReviewQueueForProject(queryClient, issue.projectId),
        ]);
      }
      const msg = cause instanceof Error ? cause.message : "Could not change the assignee.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setSaving(false);
    }
  }

  const assigneeIdentity =
    issue.assignee === null ? null : (
      <Stack direction="horizontal" gap={1.5} vAlign="center" wrap="wrap">
        <HumanAvatar
          name={issue.assignee.displayName}
          avatarUrl={issue.assignee.avatarUrl}
          size="xsm"
          tooltip={false}
        />
        <Text type="supporting" color="primary" weight="medium">
          {issue.assignee.displayName}
        </Text>
      </Stack>
    );

  if (!canContribute) {
    return (
      <Stack gap={0.5}>
        <Text type="supporting" weight="semibold" color="secondary">
          Assignee
        </Text>
        {assigneeIdentity ?? (
          <Text type="body" color="secondary">
            Unassigned
          </Text>
        )}
      </Stack>
    );
  }

  return (
    <Stack gap={1.5}>
      {decision.dialog}
      <Selector
        label="Assignee"
        id={`assignee-${issue.id}`}
        size="sm"
        width="100%"
        value={value}
        isDisabled={saving || (issue.status === "review" && expectedReview === undefined)}
        onChange={(nextValue) => {
          if (nextValue === value) return;
          const next = candidates.find((c) => c.value === nextValue);
          decision.request({
            title: `Assign ${issue.identifier} to ${next?.label ?? "Unassigned"}?`,
            action: "Assign and cancel review",
            affected:
              expectedReview?.attemptId && next && next.humanId !== requesterId
                ? [issue.identifier + " · " + issue.title]
                : [],
            proceed: () => onChange(nextValue),
          });
        }}
        options={[
          { value: "", label: "Unassigned" },
          ...candidates.map((candidate) => ({
            value: candidate.value,
            label: candidate.label,
          })),
          ...(issue.assignee !== null && !candidates.some((c) => c.value === value)
            ? [{ value, label: currentLabel(issue) }]
            : []),
        ]}
      />
      {assigneeIdentity}
      {error !== undefined && <Banner status="error" role="alert" title={error} />}
    </Stack>
  );
}

function currentValue(issue: Issue): string {
  if (issue.assignee === null) return "";
  return `human:${issue.assignee.humanId}`;
}

function currentLabel(issue: Issue): string {
  if (issue.assignee === null) return "Unassigned";
  return `Human · ${issue.assignee.displayName}`;
}
