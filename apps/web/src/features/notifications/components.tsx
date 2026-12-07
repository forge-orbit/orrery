import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Heading } from "@astryxdesign/core/Heading";
import { List, ListItem } from "@astryxdesign/core/List";
import { Stack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import type { Notification, NotificationKind } from "@orrery/contract";
import type { ReactNode } from "react";
import { useRef, useState } from "react";
import { ApiProblemError } from "../../lib/api.ts";
import { Link } from "../../lib/Link.tsx";
import { LoadingRows } from "../../lib/LoadingRows.tsx";
import { formatFullDateTime, relativeTime } from "../../lib/time.ts";

export { relativeTime };

const kinds: Record<NotificationKind, { label: string; dot: "accent" | "warning" | "error" }> = {
  handoff: { label: "Handoff", dot: "accent" },
  needs_input: { label: "Needs input", dot: "warning" },
  session_expired: { label: "Session expired", dot: "error" },
  issue_mentioned: { label: "Mention", dot: "accent" },
};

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
  const kind = kinds[notification.kind];

  return (
    <ListItem
      data-notification-id={notification.id}
      data-notification-kind={notification.kind}
      data-unread={unread ? "true" : "false"}
      itemKey={notification.id}
      interactiveRef={linkRef}
      startContent={
        <StatusDot
          variant={unread ? kind.dot : "neutral"}
          label={unread ? "Unread notification" : "Read notification"}
        />
      }
      label={
        <Link
          ref={linkRef}
          to="/issues/$issueId"
          params={{ issueId: notification.issue.id }}
          color="primary"
          onClick={() => {
            if (unread) void onRead(notification.id);
          }}
        >
          <Text
            as="span"
            type="body"
            {...(unread ? { weight: "semibold" as const } : {})}
            color="primary"
            data-notification-summary
          >
            {notification.summary}
          </Text>
        </Link>
      }
      description={
        <Text as="span" type="supporting" color="secondary">
          <Text as="span" type="supporting" color="secondary" data-notification-identifier="">
            {notification.issue.identifier}
          </Text>{" "}
          ·{" "}
          <Text as="span" type="supporting" color="secondary" data-notification-kind-label="">
            {kind.label}
          </Text>{" "}
          · {notification.issue.title} · {notification.project.name}
        </Text>
      }
      endContent={
        <Stack
          direction="horizontal"
          gap={2}
          vAlign="center"
          onClick={(event) => {
            event.stopPropagation();
          }}
        >
          <Text type="supporting" color="secondary">
            <time
              dateTime={notification.createdAt}
              title={formatFullDateTime(notification.createdAt)}
            >
              {relativeTime(notification.createdAt)}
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
      }
    />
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
  // Fixed on mount so the grouping stays stable between renders.
  const [today] = useState(() => new Date().toDateString());
  const groups = [
    {
      title: "Today",
      items: notifications.filter((item) => new Date(item.createdAt).toDateString() === today),
    },
    {
      title: "Earlier",
      items: notifications.filter((item) => new Date(item.createdAt).toDateString() !== today),
    },
  ].filter((group) => group.items.length > 0);

  return (
    <Stack gap={6}>
      {groups.map((group) => (
        <Stack key={group.title} gap={3}>
          <Stack direction="horizontal" gap={2} vAlign="center">
            <Heading level={2} color="inherit">
              {group.title}
            </Heading>
            <Text type="supporting" color="secondary">
              {group.items.length}
            </Text>
          </Stack>
          <List aria-label={`${group.title} notifications`} hasDividers>
            {group.items.map((notification) => (
              <NotificationRow
                key={notification.id}
                notification={notification}
                onRead={onRead}
                isReadPending={pendingReadIds.has(notification.id)}
              />
            ))}
          </List>
        </Stack>
      ))}
    </Stack>
  );
}

export function NotificationsLoadingState() {
  return (
    <Stack gap={4}>
      <Text as="p" display="block" type="supporting" role="status">
        Loading notifications…
      </Text>
      <LoadingRows />
    </Stack>
  );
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
      title={unreadOnly ? "You're all caught up" : "No notifications yet"}
      description={
        unreadOnly
          ? "There are no unread notifications. Switch to All to review earlier updates."
          : "Handoffs, questions that need input, and expired work sessions will appear here."
      }
      actions={action}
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
    <Banner
      container={isCompact ? "card" : "section"}
      status="error"
      title="Could not load notifications"
      description={detail}
      collapsible={false}
      endContent={
        onRetry === undefined ? undefined : (
          <Button label="Try again" variant="secondary" size="sm" onClick={onRetry} />
        )
      }
    />
  );
}
