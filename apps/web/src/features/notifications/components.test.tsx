import { Link as AstryxLink } from "@astryxdesign/core/Link";
import type { Notification } from "@orrery/contract";
import type { ReactNode, Ref } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { NotificationRow } from "./components.tsx";

vi.mock("../../lib/Link.tsx", () => ({
  Link: ({
    to,
    params,
    hash,
    children,
    ref,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    hash?: string;
    children: ReactNode;
    ref?: Ref<HTMLAnchorElement>;
    [key: `data-${string}`]: string | undefined;
  }) => {
    let href = Object.entries(params ?? {}).reduce(
      (path, [key, value]) => path.replace(`$${key}`, value),
      to,
    );
    if (hash !== undefined) href += `#${hash}`;
    return (
      <AstryxLink as="a" href={href} {...(ref === undefined ? {} : { ref })} {...rest}>
        {children}
      </AstryxLink>
    );
  },
}));

const baseNotification = (overrides: Partial<Notification> = {}): Notification => ({
  id: "notification-1",
  kind: "review_result",
  summary: "Reviewer requested changes.",
  readAt: null,
  createdAt: "2026-12-27T10:00:00.000Z",
  project: { id: "project-1", key: "OJ", name: "Orrery", workspaceId: "ws-1" },
  issue: {
    id: "issue-1",
    number: 414,
    identifier: "OJ-414",
    title: "Review queue evidence",
  },
  ...overrides,
});

describe("NotificationRow links", () => {
  it("links review_result notifications to the issue review history (#414)", () => {
    const html = renderToStaticMarkup(
      <NotificationRow notification={baseNotification()} onRead={() => {}} isReadPending={false} />,
    );
    expect(html).toContain('href="/issues/issue-1#review-history"');
    expect(html).toContain("Review result");
    expect(html).toContain("Reviewer requested changes.");
    expect(html).toContain("OJ-414");
  });

  it("keeps other notification kinds on the issue without a hash", () => {
    const html = renderToStaticMarkup(
      <NotificationRow
        notification={baseNotification({ kind: "needs_input", summary: "Answer needed." })}
        onRead={() => {}}
        isReadPending={false}
      />,
    );
    expect(html).toContain('href="/issues/issue-1"');
    expect(html).not.toContain("#review-history");
  });
});
