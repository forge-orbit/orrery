import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { PowerSearch, type PowerSearchFilter } from "@astryxdesign/core/PowerSearch";
import { Selector } from "@astryxdesign/core/Selector";
import { Stack } from "@astryxdesign/core/Stack";
import { ToggleButton } from "@astryxdesign/core/ToggleButton";
import { IssueStatus, type Issue, type ProjectLabel } from "@orrery/contract";
import { RotateCcw, Search } from "lucide-react";
import { useMemo } from "react";
import {
  buildIssueFilterConfig,
  ISSUE_COMPACT_SORT_OPTIONS,
  ISSUE_SORT_OPTIONS,
  type IssueScopeCounts,
  type IssueSortKey,
  type IssueStatusScope,
} from "./issue-filter.ts";
import { issueStatusLabels } from "./issue-status.ts";

const SCOPE_OPTIONS: readonly { readonly id: IssueStatusScope; readonly label: string }[] = [
  { id: "all", label: "All" },
  ...IssueStatus.options.map((status) => ({ id: status, label: issueStatusLabels[status] })),
];

export function IssueFilterBar({
  issues,
  labels,
  scope,
  onScopeChange,
  filters,
  onFiltersChange,
  sort,
  onSortChange,
  counts,
  agentCreatedOnly,
  onAgentCreatedOnlyChange,
  agentCreatedCount,
  filteredCount,
  onReset,
}: {
  issues: readonly Issue[];
  labels: readonly ProjectLabel[];
  scope: IssueStatusScope;
  onScopeChange: (scope: IssueStatusScope) => void;
  filters: readonly PowerSearchFilter[];
  onFiltersChange: (filters: PowerSearchFilter[]) => void;
  sort: IssueSortKey;
  onSortChange: (sort: IssueSortKey) => void;
  counts: IssueScopeCounts;
  agentCreatedOnly: boolean;
  onAgentCreatedOnlyChange: (agentCreatedOnly: boolean) => void;
  agentCreatedCount: number;
  filteredCount: number;
  onReset: () => void;
}) {
  const isCompact = useMediaQuery("(max-width: 76rem)");
  const config = useMemo(() => buildIssueFilterConfig(issues, labels), [issues, labels]);
  const isFiltered = scope !== "all" || filters.length > 0 || agentCreatedOnly;
  const hasNonDefaultState = isFiltered || sort !== "priority";

  return (
    <Stack gap={2} data-issue-filter-bar="">
      <PowerSearch
        config={config}
        filters={filters}
        onChange={(next) => onFiltersChange([...next])}
        label="Filter project issues"
        placeholder={
          isCompact
            ? "Search or filter issues…"
            : "Search issues or filter by status, label, assignee, priority, agent session…"
        }
        size="sm"
        startIcon={<Icon icon={Search} size="sm" />}
        {...(isFiltered ? { resultCount: `${filteredCount} of ${issues.length}` } : {})}
        data-issue-power-search=""
      />
      {isCompact ? (
        <Stack direction="horizontal" gap={1.5} vAlign="center" wrap="nowrap" data-filter-scroll="">
          <Selector
            label="Filter issues by status"
            isLabelHidden
            id="project-issues-status-filter"
            variant="secondary"
            size="sm"
            value={scope}
            onChange={(value) => {
              if (value === "all") {
                onScopeChange("all");
                return;
              }
              const parsed = IssueStatus.safeParse(value);
              if (parsed.success) onScopeChange(parsed.data);
            }}
            options={SCOPE_OPTIONS.map(({ id, label }) => ({
              value: id,
              label: `${label} (${counts[id]})`,
            }))}
          />
          <ToggleButton
            label={`From agents (${agentCreatedCount})`}
            isPressed={agentCreatedOnly}
            size="sm"
            data-issue-source="agents"
            onPressedChange={(pressed) => onAgentCreatedOnlyChange(pressed)}
          >
            From agents
            {agentCreatedCount > 0 && (
              <>
                {" "}
                <Badge label={agentCreatedCount} />
              </>
            )}
          </ToggleButton>
          <Selector
            label="Sort issues"
            isLabelHidden
            id="project-issues-sort"
            variant="secondary"
            size="sm"
            value={sort}
            onChange={(value) => {
              if (
                value === "priority" ||
                value === "newest" ||
                value === "oldest" ||
                value === "updated" ||
                value === "number_desc"
              ) {
                onSortChange(value);
              }
            }}
            options={[...ISSUE_COMPACT_SORT_OPTIONS]}
          />
          {hasNonDefaultState && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              label="Reset"
              icon={<Icon icon={RotateCcw} />}
              onClick={onReset}
            />
          )}
        </Stack>
      ) : (
        <Stack direction="horizontal" gap={2} vAlign="center" justify="between" wrap="wrap">
          <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
            <Stack
              direction="horizontal"
              gap={1}
              vAlign="center"
              wrap="wrap"
              role="group"
              aria-label="Filter issues by status"
            >
              {SCOPE_OPTIONS.map(({ id, label }) => {
                const count = counts[id];
                return (
                  <ToggleButton
                    key={id}
                    label={`${label} (${count})`}
                    isPressed={scope === id}
                    size="sm"
                    data-issue-scope={id}
                    onPressedChange={(pressed) => onScopeChange(pressed ? id : "all")}
                  >
                    {label}
                    {(id === "all" || count > 0) && (
                      <>
                        {" "}
                        <Badge label={count} />
                      </>
                    )}
                  </ToggleButton>
                );
              })}
            </Stack>
            <Stack
              direction="horizontal"
              gap={1}
              vAlign="center"
              wrap="wrap"
              role="group"
              aria-label="Filter issues by creator"
            >
              <ToggleButton
                label={`From agents (${agentCreatedCount})`}
                isPressed={agentCreatedOnly}
                size="sm"
                data-issue-source="agents"
                onPressedChange={(pressed) => onAgentCreatedOnlyChange(pressed)}
              >
                From agents
                {agentCreatedCount > 0 && (
                  <>
                    {" "}
                    <Badge label={agentCreatedCount} />
                  </>
                )}
              </ToggleButton>
            </Stack>
          </Stack>
          <Stack direction="horizontal" gap={1.5} vAlign="center" wrap="wrap">
            <Selector
              label="Sort issues"
              isLabelHidden
              id="project-issues-sort"
              variant="secondary"
              size="sm"
              value={sort}
              onChange={(value) => {
                if (
                  value === "priority" ||
                  value === "newest" ||
                  value === "oldest" ||
                  value === "updated" ||
                  value === "number_desc"
                ) {
                  onSortChange(value);
                }
              }}
              options={[...ISSUE_SORT_OPTIONS]}
            />
            {hasNonDefaultState && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                label="Reset"
                icon={<Icon icon={RotateCcw} />}
                onClick={onReset}
              />
            )}
          </Stack>
        </Stack>
      )}
    </Stack>
  );
}
