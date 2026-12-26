import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Code } from "@astryxdesign/core/Code";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Stack } from "@astryxdesign/core/Stack";
import {
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
} from "@astryxdesign/core/Table";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type {
  AgentKey,
  AgentKeyQuota,
  AgentKeyRequest,
  AgentKeyRequestFilter,
  LaneQuota,
} from "@orrery/contract";
import { formatDuration, formatExpiry, keyStatus, relativeTime } from "./format.ts";

const FILTER_OPTIONS: readonly { value: AgentKeyRequestFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "errors", label: "Errors & 429s" },
  { value: "writes", label: "Writes" },
];

function statusColor(statusCode: number): "green" | "yellow" | "orange" | "red" | "gray" {
  if (statusCode === 429) return "orange";
  if (statusCode >= 500) return "red";
  if (statusCode >= 400) return "yellow";
  if (statusCode >= 200 && statusCode < 300) return "green";
  return "gray";
}

function quotaVariant(quota: LaneQuota): "accent" | "warning" | "error" {
  if (quota.throttledLastHour) return "warning";
  const used = quota.limit - quota.remaining;
  return used / quota.limit >= 0.9 ? "error" : "accent";
}

function resetLabel(resetAt: number): string {
  return new Date(resetAt * 1000).toLocaleTimeString();
}

function QuotaLane({ label, quota }: { label: string; quota: LaneQuota }) {
  const used = Math.max(0, quota.limit - quota.remaining);
  return (
    <Stack gap={1} data-quota-lane={label.toLowerCase().replaceAll(" ", "-")}>
      <Stack direction="horizontal" gap={2} wrap="wrap" vAlign="center">
        <Text type="label" color="primary">
          {label}
        </Text>
        {quota.throttledLastHour && (
          <Badge variant="warning" label="Throttled in last hour" data-quota-throttled="" />
        )}
      </Stack>
      <ProgressBar
        label={`${label} req/min quota`}
        value={used}
        max={quota.limit}
        hasValueLabel
        formatValueLabel={() => `${quota.remaining}/${quota.limit} req/min`}
        variant={quotaVariant(quota)}
      />
      <Text type="supporting" size="xsm" color="secondary">
        Resets at {resetLabel(quota.resetAt)}
      </Text>
    </Stack>
  );
}

function emptyCopyFor(filter: AgentKeyRequestFilter): { title: string; description: string } {
  if (filter === "errors") {
    return {
      title: "No errors or 429s",
      description:
        "No failed, throttled, or tool-error requests appear in the retained window for this key.",
    };
  }
  if (filter === "writes") {
    return {
      title: "No write requests",
      description: "This key has only made read requests in the retained window.",
    };
  }
  return {
    title: "No request activity yet",
    description: "Requests made with this API key will appear here.",
  };
}

export function KeyUsagePanel({
  quota,
  requests,
  filter,
  onFilterChange,
  nextCursor,
  onLoadMore,
  isLoading,
  isLoadingMore,
  error,
}: {
  quota: AgentKeyQuota | undefined;
  requests: readonly AgentKeyRequest[];
  filter: AgentKeyRequestFilter;
  onFilterChange: (filter: AgentKeyRequestFilter) => void;
  nextCursor: string | null;
  onLoadMore: () => void;
  isLoading: boolean;
  isLoadingMore: boolean;
  error?: string | undefined;
}) {
  const showSafety =
    quota !== undefined &&
    (quota.sessionSafety.remaining < quota.sessionSafety.limit ||
      quota.sessionSafety.throttledLastHour);
  const emptyCopy = emptyCopyFor(filter);

  return (
    <Stack gap={3} data-key-usage="">
      <Stack gap={2}>
        <Heading level={3} color="inherit">
          Usage &amp; Requests
        </Heading>
        {quota !== undefined && (
          <Stack gap={3}>
            <QuotaLane label="General" quota={quota.general} />
            {showSafety && <QuotaLane label="Session safety" quota={quota.sessionSafety} />}
          </Stack>
        )}
      </Stack>

      <SegmentedControl
        label="Filter request activity"
        size="sm"
        value={filter}
        onChange={(value) => {
          const next = FILTER_OPTIONS.find((option) => option.value === value)?.value;
          if (next !== undefined) onFilterChange(next);
        }}
      >
        {FILTER_OPTIONS.map((option) => (
          <SegmentedControlItem key={option.value} value={option.value} label={option.label} />
        ))}
      </SegmentedControl>

      {error !== undefined && (
        <Banner
          status="error"
          role="alert"
          title="Could not load request activity"
          description={error}
          collapsible={false}
        />
      )}

      {isLoading && requests.length === 0 ? (
        <Text as="p" display="block" type="supporting" data-usage-loading="">
          Loading request activity…
        </Text>
      ) : requests.length === 0 && error === undefined ? (
        <EmptyState
          title={emptyCopy.title}
          description={emptyCopy.description}
          headingLevel={4}
          data-usage-empty={filter}
        />
      ) : requests.length > 0 ? (
        <Table aria-label="API key request activity">
          <TableHeader>
            <TableRow>
              <TableHeaderCell>Operation</TableHeaderCell>
              <TableHeaderCell>Transport</TableHeaderCell>
              <TableHeaderCell>Status</TableHeaderCell>
              <TableHeaderCell>Error</TableHeaderCell>
              <TableHeaderCell>Duration</TableHeaderCell>
              <TableHeaderCell>When</TableHeaderCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            {requests.map((request) => (
              <TableRow
                key={request.id}
                data-request-id={request.id}
                data-status-code={String(request.statusCode)}
                data-request-kind={request.kind}
              >
                <TableCell>
                  <Code>{request.operation}</Code>
                </TableCell>
                <TableCell>
                  <Token
                    size="sm"
                    color={request.transport === "mcp" ? "purple" : "blue"}
                    label={request.transport === "mcp" ? "MCP" : "REST"}
                  />
                </TableCell>
                <TableCell>
                  <Token
                    size="sm"
                    color={statusColor(request.statusCode)}
                    label={String(request.statusCode)}
                  />
                </TableCell>
                <TableCell>
                  {request.errorCode !== null ? (
                    <Code data-request-error-code="">{request.errorCode}</Code>
                  ) : (
                    <Text type="supporting">—</Text>
                  )}
                </TableCell>
                <TableCell>
                  <Text type="supporting">{formatDuration(request.durationMs)}</Text>
                </TableCell>
                <TableCell>
                  <Text type="supporting">
                    <time
                      dateTime={request.createdAt}
                      title={new Date(request.createdAt).toLocaleString()}
                    >
                      {relativeTime(request.createdAt)}
                    </time>
                  </Text>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : null}

      {nextCursor !== null && (
        <Stack direction="horizontal">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            label="Load more"
            isLoading={isLoadingMore}
            isDisabled={isLoadingMore}
            onClick={onLoadMore}
          />
        </Stack>
      )}
    </Stack>
  );
}

export function KeyDetailDrawerBody({
  agentKey,
  quota,
  requests,
  filter,
  onFilterChange,
  nextCursor,
  onLoadMore,
  isLoading,
  isLoadingMore,
  error,
}: {
  agentKey: AgentKey;
  quota: AgentKeyQuota | undefined;
  requests: readonly AgentKeyRequest[];
  filter: AgentKeyRequestFilter;
  onFilterChange: (filter: AgentKeyRequestFilter) => void;
  nextCursor: string | null;
  onLoadMore: () => void;
  isLoading: boolean;
  isLoadingMore: boolean;
  error?: string | undefined;
}) {
  const status = keyStatus(agentKey);
  return (
    <Stack gap={4} data-key-detail="">
      <Stack gap={1}>
        <Stack direction="horizontal" gap={2} wrap="wrap" vAlign="center">
          <Text type="label" color="primary">
            {agentKey.agentName}
          </Text>
          <Token size="sm" color={status.color} label={status.label} />
          {agentKey.keyHint !== null ? (
            <Code>{agentKey.keyHint}</Code>
          ) : (
            <Text type="supporting">legacy · {agentKey.id.slice(0, 8)}</Text>
          )}
        </Stack>
        <Text type="supporting">Expires: {formatExpiry(agentKey)}</Text>
        {agentKey.projects.length > 0 && (
          <Stack direction="horizontal" gap={1} wrap="wrap">
            {agentKey.projects.map((grant) => (
              <Token
                key={grant.projectId}
                size="sm"
                color={grant.level === "contribute" ? "blue" : "default"}
                label={`${grant.projectName} · ${grant.level}`}
              />
            ))}
          </Stack>
        )}
      </Stack>

      <KeyUsagePanel
        quota={quota}
        requests={requests}
        filter={filter}
        onFilterChange={onFilterChange}
        nextCursor={nextCursor}
        onLoadMore={onLoadMore}
        isLoading={isLoading}
        isLoadingMore={isLoadingMore}
        error={error}
      />
    </Stack>
  );
}
