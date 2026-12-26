import { DropdownMenu } from "@astryxdesign/core/DropdownMenu";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Selector } from "@astryxdesign/core/Selector";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import { ISSUE_SORT_STEP, IssuePriority, type Issue, type IssueDetail } from "@orrery/contract";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Check, Ellipsis } from "lucide-react";
import { useState } from "react";
import { updateIssue } from "./commands.ts";
import {
  invalidateReviewQueueForProject,
  issueActivityQuery,
  issueQuery,
  issuesQuery,
  projectActivityQuery,
} from "./queries.ts";

export const PRIORITY_LABELS: Record<IssuePriority, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "None",
};

const PRIORITY_COLORS: Record<IssuePriority, "red" | "orange" | "yellow" | "blue" | "gray"> = {
  urgent: "red",
  high: "orange",
  medium: "yellow",
  low: "blue",
  none: "gray",
};

export function PriorityBadge({ priority }: { priority: IssuePriority }) {
  return (
    <Token
      data-issue-priority={priority}
      label={PRIORITY_LABELS[priority]}
      color={PRIORITY_COLORS[priority]}
      size="sm"
    />
  );
}

function midpointWithinGroup(
  group: Issue[],
  index: number,
  direction: "up" | "down",
): number | undefined {
  const delta = direction === "up" ? -1 : 1;
  const neighbour = group[index + delta];
  if (neighbour === undefined) return undefined;
  const beyond = group[index + 2 * delta];

  const beyondOrder = beyond?.sortOrder ?? neighbour.sortOrder + delta * ISSUE_SORT_STEP;

  if (beyond !== undefined && neighbour.sortOrder === beyond.sortOrder) {
    return direction === "up" ? neighbour.sortOrder - 1 : neighbour.sortOrder + 1;
  }

  return neighbour.sortOrder + (beyondOrder - neighbour.sortOrder) / 2;
}

type Moves = { up: number | undefined; down: number | undefined };

// Reordering uses the full priority group even when filters hide neighboring rows.
export function issueMoves(issues: Issue[]) {
  const moves = new Map<string, Moves>();
  for (const group of Map.groupBy(issues, (issue) => issue.priority).values()) {
    group.forEach((issue, index) =>
      moves.set(issue.id, {
        up: midpointWithinGroup(group, index, "up"),
        down: midpointWithinGroup(group, index, "down"),
      }),
    );
  }
  return moves;
}

export function IssuePriorityControls({ issue, moves }: { issue: Issue; moves?: Moves }) {
  const projectId = issue.projectId;
  const queryClient = useQueryClient();
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();

  async function save(input: { priority?: IssuePriority; sortOrder?: number }) {
    setSaving(true);
    setError(undefined);
    try {
      const updated = await updateIssue(issue.id, input);
      queryClient.setQueryData<IssueDetail>(issueQuery(issue.id).queryKey, (old) =>
        old === undefined ? old : { ...old, ...updated },
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: issuesQuery(projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: projectActivityQuery(projectId).queryKey }),
        queryClient.invalidateQueries({ queryKey: issueActivityQuery(issue.id).queryKey }),
        invalidateReviewQueueForProject(queryClient, projectId),
      ]);
      if (input.priority !== undefined) {
        toast({ body: `Priority set to ${PRIORITY_LABELS[input.priority]}.` });
      }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not update the issue.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setSaving(false);
    }
  }

  if (moves) {
    return (
      <DropdownMenu
        presentation="adaptive"
        alignment="end"
        menuWidth="13rem"
        menuMaxHeight={400}
        renderTrigger={(props) => (
          <IconButton
            {...props}
            type="button"
            variant="ghost"
            size="sm"
            icon={<Icon icon={Ellipsis} />}
            label={`Issue actions for ${issue.identifier}`}
            tooltip="Priority and order"
            isLoading={saving}
          />
        )}
        items={[
          {
            type: "section",
            title: "Priority",
            items: IssuePriority.options.map((priority) => ({
              label: PRIORITY_LABELS[priority],
              endContent:
                issue.priority === priority ? (
                  <Icon icon={Check} size="xsm" aria-hidden="true" />
                ) : undefined,
              onClick: () => {
                if (issue.priority !== priority) void save({ priority });
              },
            })),
          },
          { type: "divider" },
          {
            type: "section",
            title: "Within priority",
            items: [
              {
                label: "Move up",
                icon: ArrowUp,
                isDisabled: moves.up === undefined,
                onClick: () => {
                  if (moves.up !== undefined) void save({ sortOrder: moves.up });
                },
              },
              {
                label: "Move down",
                icon: ArrowDown,
                isDisabled: moves.down === undefined,
                onClick: () => {
                  if (moves.down !== undefined) void save({ sortOrder: moves.down });
                },
              },
            ],
          },
        ]}
      />
    );
  }

  return (
    <Stack gap={1} width="100%" data-issue-order-controls={issue.id}>
      <Selector
        label="Priority"
        id={`issue-priority-${issue.id}`}
        data-issue-priority-select={issue.id}
        size="sm"
        variant="input"
        width="100%"
        value={issue.priority}
        isDisabled={saving}
        onChange={(value) => {
          const next = IssuePriority.safeParse(value);
          if (next.success) void save({ priority: next.data });
        }}
        options={IssuePriority.options.map((option) => ({
          value: option,
          label: PRIORITY_LABELS[option],
        }))}
      />
      {error !== undefined && (
        <Text type="supporting" color="inherit" role="alert">
          {error}
        </Text>
      )}
    </Stack>
  );
}
