import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { Divider } from "@astryxdesign/core/Divider";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { StatusDot, type StatusDotVariant } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";
import type { Notification, NotificationKind } from "@orrery/contract";
import type { ReactNode } from "react";
import { useRef } from "react";
import { ApiProblemError } from "../../lib/api.ts";
import { EmptyState } from "../../lib/EmptyState.tsx";
import { FeedbackBanner } from "../../lib/FeedbackBanner.tsx";
import { LoadingRows } from "../../lib/LoadingRows.tsx";
import { Link } from "../../lib/Link.tsx";
import { formatFullDateTime, relativeTime } from "../../lib/time.ts";

export { relativeTime };

const kindMeta: Record<
  NotificationKind,
  { label: string; color: "blue" | "orange" | "red"; dot: StatusDotVariant }
> = {
  handoff: { label: "Handoff", color: "blue", dot: "accent" },
  needs_input: { label: "Needs input", color: "orange", dot: "warning" },
  session_expired: { label: "Session expired", color: "red", dot: "error" },
  issue_mentioned: { label: "Mention", color: "blue", dot: "accent" },
  review_result: { label: "Review result", color: "blue", dot: "accent" },
};

function isSameLocalDay(iso: string, now: Date): boolean {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return false;
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  );
}

function groupByDay(notifications: readonly Notification[]): Array<{
  id: "today" | "earlier";
  title: string;
  items: Notification[];
}> {
  const now = new Date();
  const today: Notification[] = [];
  const earlier: Notification[] = [];
  for (const notification of notifications) {
    if (isSameLocalDay(notification.createdAt, now)) {
      today.push(notification);
    } else {
      earlier.push(notification);
    }
  }
  const groups: Array<{ id: "today" | "earlier"; title: string; items: Notification[] }> = [];
  if (today.length > 0) groups.push({ id: "today", title: "Today", items: today });
  if (earlier.length > 0) groups.push({ id: "earlier", title: "Earlier", items: earlier });
  return groups;
}

export function NotificationRow({
  notification,
  onRead,
  isReadPending,
}: {
  notification: Notification;
  onRead: (id: string) => void | Promise<void>;
  isReadPending: boolean;
}) {
  const linkRef = useRef<HTMLAnchorElement>(null);
  const unread = notification.readAt === null;
  const kind = kindMeta[notification.kind];
  const time = relativeTime(notification.createdAt);

  return (
    <Stack
      as="li"
      direction="horizontal"
      align="center"
      gap={3}
      paddingBlock={3}
      paddingInline={4}
      data-notification-row=""
      data-notification-id={notification.id}
      data-notification-kind={notification.kind}
      data-unread={unread ? "true" : "false"}
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("a, button")) return;
        linkRef.current?.click();
      }}
    >
      <StackItem size="static" data-notification-dot={unread ? notification.kind : "read"}>
        <StatusDot
          variant={unread ? kind.dot : "neutral"}
          label={unread ? `Unread ${kind.label}` : `Read ${kind.label}`}
        />
      </StackItem>

      <StackItem size="fill" data-notification-body="">
        <Link
          ref={linkRef}
          to="/issues/$issueId"
          params={{ issueId: notification.issue.id }}
          {...(notification.kind === "review_result" ? { hash: "review-history" } : {})}
          color={unread ? "primary" : "secondary"}
          onClick={() => {
            if (unread) void onRead(notification.id);
          }}
        >
          <Stack gap={0.5}>
            <Text
              as="span"
              type="body"
              size="sm"
              weight={unread ? "semibold" : "normal"}
              color={unread ? "primary" : "secondary"}
              data-notification-summary=""
            >
              {notification.summary}
            </Text>
            <Stack gap={1} align="start">
              <Token
                label={kind.label}
                color={kind.color}
                size="sm"
                data-notification-kind-label=""
              />
              <Text as="span" type="supporting" size="xsm" color="secondary">
                <Text
                  as="span"
                  type="code"
                  size="xsm"
                  color={unread ? "primary" : "secondary"}
                  data-notification-identifier=""
                >
                  {notification.issue.identifier}
                </Text>
                {` · ${notification.issue.title} · ${notification.project.name}`}
              </Text>
            </Stack>
          </Stack>
        </Link>
      </StackItem>

      <StackItem size="static" data-notification-trailing="">
        <Stack direction="horizontal" gap={2} vAlign="center">
          <Text as="span" type="supporting" size="xsm" color="secondary" hasTabularNumbers>
            <time
              dateTime={notification.createdAt}
              title={formatFullDateTime(notification.createdAt)}
            >
              {time}
            </time>
          </Text>
          {unread && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              label="Mark read"
              isDisabled={isReadPending}
              onClick={() => void onRead(notification.id)}
            />
          )}
        </Stack>
      </StackItem>
    </Stack>
  );
}

export function NotificationsList({
  notifications,
  onRead,
  pendingReadIds,
}: {
  notifications: Notification[];
  onRead: (id: string) => void | Promise<void>;
  pendingReadIds: ReadonlySet<string>;
}) {
  const groups = groupByDay(notifications);

  return (
    <Stack gap={4} aria-label="Notifications" data-notifications-groups="">
      {groups.map((group) => (
        <Card key={group.id} padding={0} data-notifications-group-card={group.id}>
          <Stack gap={0}>
            <Stack
              direction="horizontal"
              justify="between"
              vAlign="center"
              paddingBlock={3}
              paddingInline={4}
              data-notifications-group-header=""
            >
              <Text as="span" type="supporting" size="xsm" weight="semibold" color="secondary">
                {`${group.title} · ${group.items.length}`}
              </Text>
            </Stack>
            <Divider />
            <Stack as="ul" gap={0} data-notifications-list="">
              {group.items.map((notification) => (
                <NotificationRow
                  key={notification.id}
                  notification={notification}
                  onRead={onRead}
                  isReadPending={pendingReadIds.has(notification.id)}
                />
              ))}
            </Stack>
          </Stack>
        </Card>
      ))}
    </Stack>
  );
}

export function NotificationsLoadingState() {
  return <LoadingRows label="Loading notifications" hasLeading />;
}

export function NotificationsEmptyState({
  unreadOnly,
  action,
}: {
  unreadOnly: boolean;
  action?: ReactNode;
}) {
  return (
    <EmptyState
      heading={unreadOnly ? "You're all caught up" : "No notifications yet"}
      description={
        unreadOnly
          ? "There are no unread notifications. Switch to All to review earlier updates."
          : "Handoffs, questions that need input, mentions, and expired work sessions appear here."
      }
      {...(action === undefined ? {} : { action })}
      headingLevel={2}
    />
  );
}

export function NotificationsErrorState({
  error,
  onRetry,
  isCompact = false,
}: {
  error: unknown;
  onRetry?: () => void;
  isCompact?: boolean;
}) {
  const detail =
    error instanceof ApiProblemError
      ? (error.problem.errors?.[0]?.detail ?? error.problem.detail ?? error.problem.title)
      : "Check your connection and try again.";
  return (
    <FeedbackBanner
      container={isCompact ? "card" : "section"}
      status="error"
      title="Could not load notifications"
      description={detail}
      endContent={
        onRetry === undefined ? undefined : (
          <Button label="Retry" variant="secondary" size="sm" onClick={onRetry} />
        )
      }
    />
  );
}
