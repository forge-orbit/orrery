import { Card } from "@astryxdesign/core/Card";
import { Heading } from "@astryxdesign/core/Heading";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { type ProjectTelemetry, ProjectTelemetryWindow } from "@orrery/contract";
import { useQuery } from "@tanstack/react-query";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { formatUsdMicros } from "../../lib/telemetry.tsx";
import { projectTelemetryQuery } from "./queries.ts";

const WINDOWS: readonly { value: ProjectTelemetryWindow; label: string }[] = [
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "all", label: "All" },
];

const number = new Intl.NumberFormat();

function formatCount(value: number): string {
  return number.format(value);
}

function formatSum(value: number | null): string {
  return value === null ? "—" : number.format(value);
}

function formatCostSum(value: number | null): string {
  return value === null ? "—" : formatUsdMicros(value);
}

function TelemetryMetric({
  metric,
  label,
  value,
}: {
  metric: string;
  label: string;
  value: string;
}) {
  return (
    <Stack gap={0} data-project-telemetry-metric={metric}>
      <Text type="supporting" size="xsm" color="secondary">
        {label}
      </Text>
      <Text
        type="body"
        size="sm"
        weight="semibold"
        color="primary"
        data-project-telemetry-value={metric}
      >
        {value}
      </Text>
    </Stack>
  );
}

export function ProjectTelemetryStripView({
  telemetry,
  window: activeWindow,
  onWindowChange,
  isError = false,
}: {
  telemetry: ProjectTelemetry | undefined;
  window: ProjectTelemetryWindow;
  onWindowChange: (window: ProjectTelemetryWindow) => void;
  isError?: boolean;
}) {
  return (
    <Card padding={3} data-project-telemetry-strip="">
      <Stack gap={3}>
        <Stack direction="horizontal" gap={2} justify="between" vAlign="center" wrap="wrap">
          <Stack gap={0.5}>
            <Heading level={2} accessibilityLevel={3} color="inherit">
              Telemetry
            </Heading>
            {telemetry !== undefined && (
              <Text
                type="supporting"
                size="xsm"
                color="secondary"
                data-project-telemetry-coverage=""
              >
                {`${telemetry.reportedSessionsCount} of ${telemetry.totalSessionsCount} sessions reported`}
              </Text>
            )}
          </Stack>
          <SegmentedControl
            label="Telemetry window"
            size="sm"
            value={activeWindow}
            onChange={(value) => {
              const parsed = ProjectTelemetryWindow.safeParse(value);
              if (parsed.success && parsed.data !== activeWindow) onWindowChange(parsed.data);
            }}
          >
            {WINDOWS.map((entry) => (
              <SegmentedControlItem key={entry.value} value={entry.value} label={entry.label} />
            ))}
          </SegmentedControl>
        </Stack>
        {isError ? (
          <FeedbackBanner status="error" role="alert" title="Could not load project telemetry." />
        ) : telemetry === undefined ? (
          <Text as="p" display="block" type="supporting" size="xsm" color="secondary" role="status">
            Loading telemetry…
          </Text>
        ) : (
          <Stack direction="horizontal" gap={4} wrap="wrap" data-project-telemetry-metrics="">
            <TelemetryMetric
              metric="input-tokens"
              label="Input tokens"
              value={formatSum(telemetry.inputTokensSum)}
            />
            <TelemetryMetric
              metric="output-tokens"
              label="Output tokens"
              value={formatSum(telemetry.outputTokensSum)}
            />
            <TelemetryMetric
              metric="cost"
              label="Reported cost"
              value={formatCostSum(telemetry.costUsdMicrosSum)}
            />
            <TelemetryMetric
              metric="send-backs"
              label="Send-backs"
              value={formatCount(telemetry.sendBackCount)}
            />
            <TelemetryMetric
              metric="retries"
              label="Retries"
              value={formatCount(telemetry.retryCount)}
            />
          </Stack>
        )}
      </Stack>
    </Card>
  );
}

export function ProjectTelemetryStrip({
  projectId,
  window: activeWindow,
  onWindowChange,
}: {
  projectId: string;
  window: ProjectTelemetryWindow;
  onWindowChange: (window: ProjectTelemetryWindow) => void;
}) {
  const telemetry = useQuery(projectTelemetryQuery(projectId, activeWindow));
  return (
    <ProjectTelemetryStripView
      telemetry={telemetry.data}
      window={activeWindow}
      onWindowChange={onWindowChange}
      isError={telemetry.isError}
    />
  );
}
