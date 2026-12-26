import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Divider } from "@astryxdesign/core/Divider";
import { Heading } from "@astryxdesign/core/Heading";
import { MetadataList } from "@astryxdesign/core/MetadataList";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type { RunChild, Runner, RunnerHost, StreamChunk } from "@orrery/contract";
import { useQuery } from "@tanstack/react-query";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { StatusPill } from "../../lib/StatusPill.tsx";
import { TelemetryFacts } from "../../lib/telemetry.tsx";
import { formatDateTime, relativeTime } from "../../lib/time.ts";
import { AgentBadge } from "../agents/index.ts";
import { studioNowQuery } from "./queries.ts";
import {
  categorizeChunk,
  chunkDetail,
  chunkDiff,
  chunkPath,
  chunkStatus,
  commandSummary,
  diagnosticView,
  formatCountdown,
  leaseSeconds,
  type ChangedFile,
  type DiagnosticEntry,
  type PlanItem,
} from "./stream.ts";

/** Ticks only while a lease countdown is actually shown. */
export function LeaseCountdown({
  leaseExpiresAt,
  enabled,
}: {
  leaseExpiresAt: string;
  enabled: boolean;
}) {
  const { data: now } = useQuery({ ...studioNowQuery(), enabled });
  if (!enabled || now === undefined) return null;
  return (
    <Stack as="span" data-studio-lease="">
      <StatusPill
        status="active_agent"
        label={`${formatCountdown(leaseSeconds(leaseExpiresAt, now))} remaining`}
        size="sm"
        hasIcon={false}
      />
    </Stack>
  );
}

/** One prominent banner per active diagnostic kind in the Studio. */
export function DiagnosticBanners({ entries }: { entries: readonly DiagnosticEntry[] }) {
  const hasCountdown = entries.some(
    ({ diagnostic }) =>
      diagnostic.kind === "usage_limit" || diagnostic.kind === "provider_overload",
  );
  const { data: now } = useQuery({ ...studioNowQuery(), enabled: hasCountdown });
  if (entries.length === 0) return null;
  return (
    <Stack gap={2} data-diagnostic-banners="">
      {entries.map(({ seq, diagnostic }) => {
        const view = diagnosticView(diagnostic, now ?? 0);
        const countdown =
          view.countdownSeconds === undefined ? undefined : formatCountdown(view.countdownSeconds);
        const countdownLabel =
          diagnostic.kind === "provider_overload" ? "retrying in" : "resets in";
        return (
          <Stack
            key={`${seq}:${diagnostic.kind}`}
            data-diagnostic-kind={diagnostic.kind}
            data-diagnostic-seq={String(seq)}
          >
            <FeedbackBanner
              status={view.status}
              {...(view.status === "error" ? { role: "alert" } : {})}
              title={view.title}
              collapsible={false}
              description={
                countdown === undefined
                  ? view.detail
                  : `${view.detail} · ${countdownLabel} ${countdown}`
              }
            >
              {view.hint !== undefined && (
                <Text type="supporting" size="xsm" color="secondary">
                  {view.hint}
                </Text>
              )}
            </FeedbackBanner>
          </Stack>
        );
      })}
    </Stack>
  );
}

function cardLabel(chunk: StreamChunk): string {
  const category = categorizeChunk(chunk);
  if (chunk.eventType === "agent_message") return "Assistant";
  switch (category) {
    case "edit":
      return `Edit · ${chunkPath(chunk) ?? "worktree file"}`;
    case "command":
      return commandSummary(chunk);
    case "diagnostic":
      return chunk.diagnostic?.message ?? chunk.summary ?? "Diagnostic";
    case "raw":
      return `Raw output · seq ${chunk.seq}`;
    case "thought":
      return `Thought · ${chunk.summary ?? chunk.eventType ?? "reasoning"}`;
    case "event":
      return `${chunk.eventType ?? "Event"} · ${chunk.summary ?? "stream event"}`;
    default:
      return chunk.summary ?? "Stream event";
  }
}

function cardBadge(chunk: StreamChunk): {
  label: string;
  color: "gray" | "green" | "orange" | "red" | "blue";
} {
  const category = categorizeChunk(chunk);
  if (chunk.eventType === "agent_message") return { label: "assistant", color: "blue" };
  if (category === "edit") return { label: "edit", color: "green" };
  if (category === "raw") return { label: "owner only", color: "orange" };
  if (category === "diagnostic") return { label: "diagnostic", color: "red" };
  if (category === "command") {
    const status = chunkStatus(chunk);
    if (status === "passed") return { label: "passed", color: "green" };
    if (status === "failed") return { label: "failed", color: "red" };
    if (status === "running") return { label: "running", color: "orange" };
    return { label: "command", color: "gray" };
  }
  return { label: category, color: "gray" };
}

/** A progressive-disclosure stream card; diffs render as collapsible unified diffs. */
export function StreamCard({
  chunk,
  isOpen,
  onOpenChange,
  highlighted,
}: {
  chunk: StreamChunk;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  highlighted: boolean;
}) {
  const category = categorizeChunk(chunk);
  const badge = cardBadge(chunk);
  const detail = chunkDetail(chunk);
  const trigger = (
    <Stack direction="horizontal" gap={2} vAlign="center" wrap="wrap">
      <Token label={badge.label} size="sm" color={badge.color} />
      <Text type="body" size="sm" weight="semibold">
        {cardLabel(chunk)}
      </Text>
    </Stack>
  );

  return (
    <Card
      padding={3}
      elevation="none"
      variant={highlighted ? "orange" : "default"}
      data-stream-card=""
      data-stream-seq={String(chunk.seq)}
      data-stream-category={category}
      data-stream-open={String(isOpen)}
    >
      <Collapsible
        trigger={trigger}
        isOpen={isOpen}
        onOpenChange={onOpenChange}
        chevronPosition="start"
      >
        <Stack gap={2} paddingBlockStart={2}>
          {category === "edit" ? (
            <CodeBlock
              code={chunkDiff(chunk)}
              language="plaintext"
              isDiff
              title={chunkPath(chunk) ?? "Unified diff"}
              container="section"
              size="sm"
              maxHeight={420}
            />
          ) : category === "command" || category === "raw" ? (
            <CodeBlock
              code={detail}
              language="plaintext"
              container="section"
              size="sm"
              maxHeight={320}
            />
          ) : (
            <Text type="body" size="sm" color={category === "thought" ? "secondary" : "primary"}>
              {detail}
            </Text>
          )}
        </Stack>
      </Collapsible>
    </Card>
  );
}

/**
 * Right-rail Session Metadata card (Screen 23).
 * Renders reported token/cost telemetry when the active session has any, and
 * omits unbacked duration, session `filesChanged`, and runner `version`/`spoolPath`.
 */
export function SessionMetadataCard({
  agentName,
  harness,
  model,
  effort,
  host,
  runner,
  branchName,
  dirtyWorktree,
  leaseExpiresAt,
  sessionStatus,
  inputTokens,
  outputTokens,
  costUsdMicros,
}: {
  agentName: string;
  harness: string | null | undefined;
  model: string | null;
  effort: string | null;
  host: RunnerHost | undefined;
  runner: Runner | undefined;
  branchName: string | null;
  dirtyWorktree: boolean;
  leaseExpiresAt: string | null;
  sessionStatus: string | undefined;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsdMicros: number | null;
}) {
  const presence = runner?.presence ?? (host === undefined ? "offline" : "online");
  const hasTelemetry = inputTokens !== null || outputTokens !== null || costUsdMicros !== null;
  return (
    <Card padding={4} data-studio-meta-card="">
      <Stack gap={3}>
        <Heading level={2} accessibilityLevel={3} color="inherit">
          Session Metadata
        </Heading>
        <Stack gap={0} data-studio-meta-list="">
          <MetadataRow label="Agent">
            <AgentBadge harness={harness} name={agentName} size="sm" />
          </MetadataRow>
          {model !== null && (
            <MetadataRow label="Model">
              <Text as="span" type="code" size="xsm" color="primary">
                {model}
              </Text>
            </MetadataRow>
          )}
          {effort !== null && (
            <MetadataRow label="Effort">
              <StatusPill status="backlog" label={effort} size="sm" hasIcon={false} />
            </MetadataRow>
          )}
          <MetadataRow label="Runner">
            <Stack direction="horizontal" gap={1.5} vAlign="center" wrap="wrap">
              <Text as="span" type="body" size="sm" weight="medium" color="primary">
                {host?.displayName ?? "Runner host"}
              </Text>
              <Token
                label={presence}
                size="sm"
                color={presence === "busy" ? "orange" : presence === "offline" ? "gray" : "green"}
                data-host-health-presence=""
              />
            </Stack>
          </MetadataRow>
          <MetadataRow label="Worktree">
            <Stack direction="horizontal" gap={1.5} vAlign="center" wrap="wrap">
              <Text as="span" type="code" size="xsm" color="primary">
                {branchName ?? "—"}
              </Text>
              {dirtyWorktree && <Token label="dirty" size="sm" color="orange" />}
            </Stack>
          </MetadataRow>
          {leaseExpiresAt !== null ? (
            <MetadataRow label="Lease">
              <LeaseCountdown leaseExpiresAt={leaseExpiresAt} enabled />
            </MetadataRow>
          ) : sessionStatus !== undefined ? (
            <MetadataRow label="Status">
              <StatusPill status="backlog" label={sessionStatus} size="sm" hasIcon={false} />
            </MetadataRow>
          ) : null}
        </Stack>
        {hasTelemetry && (
          <MetadataList data-studio-meta-telemetry="">
            <TelemetryFacts
              inputTokens={inputTokens}
              outputTokens={outputTokens}
              costUsdMicros={costUsdMicros}
            />
          </MetadataList>
        )}
      </Stack>
    </Card>
  );
}

function MetadataRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Stack
      direction="horizontal"
      justify="between"
      align="center"
      gap={2}
      paddingBlock={2}
      wrap="wrap"
      data-studio-meta-row=""
    >
      <Text as="span" type="supporting" size="xsm" color="secondary">
        {label}
      </Text>
      {children}
    </Stack>
  );
}

/** Right-hand contextual rail: dispatch prompt, streamed plan, stream-derived edited files, child workers, and host health. */
export function ContextRail({
  plan,
  hasStructuredPlan = false,
  files,
  childWorkers,
  host,
  runner,
  prompt,
  selectedFile,
  onSelectFile,
}: {
  plan: readonly PlanItem[];
  hasStructuredPlan?: boolean;
  files: readonly ChangedFile[];
  childWorkers: readonly RunChild[];
  host: RunnerHost | undefined;
  runner: Runner | undefined;
  prompt: string | undefined;
  selectedFile: string | undefined;
  onSelectFile: (path: string) => void;
}) {
  const done = plan.filter((item) => item.done).length;
  const firstPending = plan.findIndex((item) => !item.done);
  const dispatchPrompt = prompt?.trim() ?? "";
  const promptIsLong = dispatchPrompt.length > 280;
  const showStreamPlan = plan.length > 0 || !hasStructuredPlan;
  return (
    <Card padding={4} data-context-rail="">
      <Stack gap={4}>
        {dispatchPrompt !== "" && (
          <>
            <Stack gap={2} data-dispatch-prompt="">
              <Heading level={3} color="inherit">
                Dispatch prompt
              </Heading>
              {promptIsLong ? (
                <Collapsible
                  trigger={
                    <Text type="body" size="sm" weight="semibold">
                      Show the full prompt
                    </Text>
                  }
                  defaultIsOpen={false}
                >
                  <Stack paddingBlockStart={1}>
                    <Text type="body" size="sm" color="secondary">
                      {dispatchPrompt}
                    </Text>
                  </Stack>
                </Collapsible>
              ) : (
                <Text type="body" size="sm" color="secondary">
                  {dispatchPrompt}
                </Text>
              )}
            </Stack>
            <Divider />
          </>
        )}
        {showStreamPlan && (
          <>
            <Stack gap={2}>
              <Stack direction="horizontal" gap={2} justify="between" vAlign="center" wrap="wrap">
                <Heading level={3} color="inherit">
                  Agent Plan
                </Heading>
                <Token
                  label={`${done}/${plan.length}`}
                  size="sm"
                  color={done === plan.length && plan.length > 0 ? "green" : "orange"}
                />
              </Stack>
              {plan.length === 0 ? (
                <Text type="supporting" size="xsm" color="secondary">
                  No plan chunks streamed yet.
                </Text>
              ) : (
                <Stack as="ul" gap={1} data-plan-checklist="">
                  {plan.map((item, index) => {
                    const status = item.done
                      ? "done"
                      : index === firstPending
                        ? "in progress"
                        : "pending";
                    return (
                      <Stack
                        as="li"
                        key={item.label}
                        direction="horizontal"
                        gap={1.5}
                        vAlign="center"
                        wrap="wrap"
                        data-plan-done={String(item.done)}
                        data-plan-status={status}
                      >
                        <Text type="body" size="sm" color="inherit">
                          {item.done ? "✓" : "○"} {item.label}
                        </Text>
                        <Token
                          label={status}
                          size="sm"
                          color={item.done ? "green" : status === "in progress" ? "orange" : "gray"}
                        />
                      </Stack>
                    );
                  })}
                </Stack>
              )}
            </Stack>

            <Divider />
          </>
        )}

        <Stack gap={2}>
          <Heading level={3} color="inherit">
            Worktree Changed Files
          </Heading>
          {files.length === 0 ? (
            <Text type="supporting" size="xsm" color="secondary">
              No file edits streamed yet.
            </Text>
          ) : (
            <Stack as="ul" gap={0.5}>
              {files.map((file) => (
                <Stack as="li" key={file.path} data-changed-file={file.path}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    label={file.path}
                    isDisabled={selectedFile === file.path}
                    data-file-jump={file.path}
                    onClick={() => onSelectFile(file.path)}
                  />
                </Stack>
              ))}
            </Stack>
          )}
        </Stack>

        <Divider />

        <Stack gap={2}>
          <Heading level={3} color="inherit">
            Child Workers
          </Heading>
          {childWorkers.length === 0 ? (
            <Text type="supporting" size="xsm" color="secondary">
              No child workers started.
            </Text>
          ) : (
            <Stack as="ul" gap={0.5}>
              {childWorkers.map((child) => (
                <Stack
                  as="li"
                  key={child.id}
                  direction="horizontal"
                  gap={1.5}
                  vAlign="center"
                  wrap="wrap"
                  data-child-worker={child.id}
                >
                  <Text type="supporting" size="xsm" color="secondary">
                    {child.agentType ?? child.agentId ?? child.childRunId ?? "Child"}
                  </Text>
                  <Token
                    label={child.status}
                    size="sm"
                    color={child.status === "active" ? "green" : "gray"}
                  />
                </Stack>
              ))}
            </Stack>
          )}
        </Stack>

        <Divider />

        <Stack gap={1.5}>
          <Heading level={3} color="inherit">
            Host Health
          </Heading>
          <Text type="supporting" size="xsm" color="secondary">
            {host?.displayName ?? "Runner host"} · {host?.platform ?? "unknown platform"}
          </Text>
          <Text type="supporting" size="xsm" color="secondary">
            Last seen{" "}
            {host?.lastSeenAt === undefined || host.lastSeenAt === null
              ? "unknown"
              : relativeTime(host.lastSeenAt)}
          </Text>
          {runner?.lastSeenAt !== undefined && (
            <Text type="supporting" size="xsm" color="secondary">
              Runner heartbeat {formatDateTime(runner.lastSeenAt)}
            </Text>
          )}
        </Stack>
      </Stack>
    </Card>
  );
}
