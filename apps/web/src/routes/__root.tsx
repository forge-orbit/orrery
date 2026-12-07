import { AppShell } from "@astryxdesign/core/AppShell";
import { Badge } from "@astryxdesign/core/Badge";
import { Card } from "@astryxdesign/core/Card";
import { Collapsible } from "@astryxdesign/core/Collapsible";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Item } from "@astryxdesign/core/Item";
import { Layout } from "@astryxdesign/core/Layout";
import { Link as AstryxLink, LinkProvider } from "@astryxdesign/core/Link";
import { SideNav, SideNavItem, SideNavSection } from "@astryxdesign/core/SideNav";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import {
  type QueryClient,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Outlet,
  createRootRouteWithContext,
  redirect,
  useLocation,
  useMatches,
  useNavigate,
} from "@tanstack/react-router";
import { createElement } from "react";
import wordmarkDark from "../../../../assets/orrery-wordmark-dark.png";
import wordmarkLight from "../../../../assets/orrery-wordmark-light.png";
import {
  type Session,
  sessionQuery,
  setupStatusQuery,
  signOut,
} from "../features/accounts/index.ts";
import { installationInvitationsQuery } from "../features/invitations/index.ts";
import { myWorkQuery } from "../features/my-work/index.ts";
import { notificationUnreadCountQuery } from "../features/notifications/index.ts";
import { projectsQuery } from "../features/projects/index.ts";
import { workspacesQuery } from "../features/workspaces/index.ts";
import { AppearancePicker, DarkThemeScope, useResolvedAppearance } from "../lib/appearance.tsx";
import { HumanAvatar } from "../lib/avatar.tsx";
import { AgentAvatar } from "../lib/harness.tsx";
import { Link, RouterAnchor } from "../lib/Link.tsx";

export interface RouterContext {
  queryClient: QueryClient;
}

declare module "@tanstack/react-router" {
  interface StaticDataRouteOption {
    accessPage?: boolean;
    accessCoverHeading?: string;
    accessCoverBody?: string;
    fullHeightLayout?: boolean;
  }
}

const PUBLIC_ACCESS_PATHS = new Set([
  "/setup",
  "/signin",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/workspace-invitation",
]);

export const Route = createRootRouteWithContext<RouterContext>()({
  beforeLoad: async ({ context, location }) => {
    const pathname = location.pathname.replace(/\/+$/, "") || "/";
    if (pathname === "/setup") return;
    let status: { setupComplete: boolean };
    try {
      status = await context.queryClient.ensureQueryData(setupStatusQuery);
    } catch {
      return;
    }
    if (!status.setupComplete) {
      throw redirect({ to: "/setup", replace: true });
    }
    if (PUBLIC_ACCESS_PATHS.has(pathname)) return;
    let session: { signedIn: boolean };
    try {
      session = await context.queryClient.ensureQueryData(sessionQuery);
    } catch {
      return;
    }
    if (!session.signedIn) {
      throw redirect({
        to: "/signin",
        search: pathname === "/" ? {} : { next: location.href },
        replace: true,
      });
    }
  },
  component: RootLayout,
  notFoundComponent: () => (
    <Stack gap={5}>
      <Stack data-empty-panel="" padding={6}>
        <EmptyState
          title="Page not found"
          description="Check the address or return to your workspaces."
          headingLevel={1}
          actions={
            <Link to="/" color="accent" hasUnderline>
              Go to your workspaces
            </Link>
          }
        />
      </Stack>
    </Stack>
  ),
});

function NavWorkspacesIcon() {
  return createElement(
    "svg",
    { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true },
    createElement("rect", {
      x: 2,
      y: 2,
      width: 5,
      height: 5,
      rx: 1.2,
      stroke: "currentColor",
      strokeWidth: 1.35,
    }),
    createElement("rect", {
      x: 9,
      y: 2,
      width: 5,
      height: 5,
      rx: 1.2,
      stroke: "currentColor",
      strokeWidth: 1.35,
    }),
    createElement("rect", {
      x: 2,
      y: 9,
      width: 5,
      height: 5,
      rx: 1.2,
      stroke: "currentColor",
      strokeWidth: 1.35,
    }),
    createElement("rect", {
      x: 9,
      y: 9,
      width: 5,
      height: 5,
      rx: 1.2,
      stroke: "currentColor",
      strokeWidth: 1.35,
    }),
  );
}

function NavMyWorkIcon() {
  return createElement(
    "svg",
    { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true },
    createElement("circle", { cx: 8, cy: 8, r: 5.8, stroke: "currentColor", strokeWidth: 1.35 }),
    createElement("path", {
      d: "M5.6 8.2 7.2 9.8 10.6 6.4",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    }),
  );
}

function NavInboxIcon() {
  return createElement(
    "svg",
    { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true },
    createElement("path", {
      d: "M2.5 9.5 4 3.5h8l1.5 6v3.2a.8.8 0 0 1-.8.8H3.3a.8.8 0 0 1-.8-.8V9.5Z",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinejoin: "round",
    }),
    createElement("path", {
      d: "M2.5 9.5h3.2l1 1.7h2.6l1-1.7h3.2",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinejoin: "round",
    }),
  );
}

function NavNotificationsIcon() {
  return createElement(
    "svg",
    { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true },
    createElement("path", {
      d: "M4 6.6a4 4 0 0 1 8 0c0 2.4.7 3.4 1.2 4H2.8C3.3 10 4 9 4 6.6Z",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinejoin: "round",
    }),
    createElement("path", {
      d: "M6.4 12.4a1.7 1.7 0 0 0 3.2 0",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinecap: "round",
    }),
  );
}

function NavPersonalWorkspaceIcon() {
  return createElement(
    "svg",
    { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true },
    createElement("circle", { cx: 8, cy: 5.2, r: 2.5, stroke: "currentColor", strokeWidth: 1.35 }),
    createElement("path", {
      d: "M3.2 13.2a4.8 4.8 0 0 1 9.6 0",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinecap: "round",
    }),
  );
}

function NavSharedWorkspaceIcon() {
  return createElement(
    "svg",
    { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true },
    createElement("rect", {
      x: 2.5,
      y: 2.5,
      width: 11,
      height: 11,
      rx: 2,
      stroke: "currentColor",
      strokeWidth: 1.35,
    }),
    createElement("path", {
      d: "M5.5 6h5M5.5 8.5h5M5.5 11h3",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinecap: "round",
    }),
  );
}

function RootLayout() {
  const accessCover = useMatches({
    select: (matches) => {
      const match = matches.toReversed().find((item) => item.staticData.accessPage === true);
      if (match === undefined) return null;
      return {
        heading: match.staticData.accessCoverHeading ?? "Projects for humans and agents.",
        body:
          match.staticData.accessCoverBody ??
          "Track issues, share knowledge, and give agents direction when they need it.",
      };
    },
  });
  const fullHeightLayout = useMatches({
    select: (matches) => matches.some((match) => match.staticData.fullHeightLayout === true),
  });

  if (accessCover !== null) {
    return (
      <LinkProvider component={RouterAnchor}>
        <Stack data-access-layout="">
          <Stack as="aside" justify="between" data-access-cover="">
            <Stack as="header" direction="horizontal" justify="between" align="center" width="100%">
              <BrandHome forceDark />
              <AppearancePicker forceDark />
            </Stack>
            <OrbitDiagram />
            <DarkThemeScope>
              <Stack gap={2} maxWidth="25rem">
                <Text as="p" display="block" type="display-2" color="primary" textWrap="balance">
                  {accessCover.heading}
                </Text>
                <Text as="p" display="block" type="body" color="secondary">
                  {accessCover.body}
                </Text>
              </Stack>
            </DarkThemeScope>
          </Stack>
          <Stack data-access-content="">
            <Stack data-access-main="">
              <Card padding={6}>
                <Outlet />
              </Card>
            </Stack>
            <footer data-access-footer="">
              <ForgeOrbitAttribution />
            </footer>
          </Stack>
        </Stack>
      </LinkProvider>
    );
  }

  return (
    <LinkProvider component={RouterAnchor}>
      <AppShell
        height="fill"
        variant="elevated"
        contentPadding={0}
        data-app-layout=""
        mobileNav={{ breakpoint: "md" }}
        sideNav={
          <SideNav
            data-app-sidebar=""
            header={
              <Stack paddingInline={2}>
                <BrandHome />
              </Stack>
            }
            footer={<SidebarFooter />}
          >
            <SidebarLinks />
          </SideNav>
        }
      >
        {fullHeightLayout ? (
          <Outlet />
        ) : (
          <Layout contentWidth="78rem">
            <Stack as="main" id="content" data-app-content="" padding={6}>
              <Outlet />
            </Stack>
          </Layout>
        )}
      </AppShell>
    </LinkProvider>
  );
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function OrbitDiagram() {
  const reducedMotion = prefersReducedMotion();
  return (
    <Stack data-orbit-diagram="" aria-hidden="true">
      {createElement(
        "svg",
        { viewBox: "0 0 400 400", fill: "none" },
        createElement(
          "defs",
          null,
          createElement("path", {
            id: "orrery-orbit-1",
            d: "M 26 200 A 174 100 0 1 0 374 200 A 174 100 0 1 0 26 200",
          }),
          createElement("path", {
            id: "orrery-orbit-2",
            d: "M 54 200 A 146 86 0 1 1 346 200 A 146 86 0 1 1 54 200",
          }),
          createElement("path", {
            id: "orrery-orbit-3",
            d: "M 86 200 A 114 58 0 1 0 314 200 A 114 58 0 1 0 86 200",
          }),
        ),
        createElement("line", {
          x1: 200,
          y1: 0,
          x2: 200,
          y2: 400,
          stroke: "color-mix(in srgb, var(--orrery-cream) 15%, transparent)",
          strokeWidth: 1,
        }),
        createElement("line", {
          x1: 0,
          y1: 200,
          x2: 400,
          y2: 200,
          stroke: "color-mix(in srgb, var(--orrery-cream) 15%, transparent)",
          strokeWidth: 1,
        }),
        createElement(
          "g",
          { transform: "rotate(-32 200 200)" },
          createElement("use", {
            href: "#orrery-orbit-1",
            stroke: "color-mix(in srgb, var(--orrery-cream) 36%, transparent)",
            strokeWidth: 1,
          }),
          createElement(
            "g",
            { transform: reducedMotion ? "translate(374 200)" : undefined },
            createElement("circle", {
              r: 11,
              fill: "color-mix(in srgb, var(--orrery-orange) 22%, transparent)",
            }),
            createElement("circle", { r: 5, fill: "var(--orrery-orange)" }),
            !reducedMotion &&
              createElement(
                "animateMotion",
                { dur: "24s", repeatCount: "indefinite" },
                createElement("mpath", { href: "#orrery-orbit-1" }),
              ),
          ),
        ),
        createElement(
          "g",
          { transform: "rotate(26 200 200)" },
          createElement("use", {
            href: "#orrery-orbit-2",
            stroke: "color-mix(in srgb, var(--orrery-cream) 28%, transparent)",
            strokeWidth: 1,
          }),
          createElement(
            "g",
            { transform: reducedMotion ? "translate(54 200)" : undefined },
            createElement("circle", {
              r: 7.5,
              fill: "color-mix(in srgb, var(--orrery-cream) 12%, transparent)",
            }),
            createElement("circle", {
              r: 3.2,
              fill: "color-mix(in srgb, var(--orrery-cream) 82%, transparent)",
            }),
            !reducedMotion &&
              createElement(
                "animateMotion",
                { dur: "34s", begin: "-11s", repeatCount: "indefinite" },
                createElement("mpath", { href: "#orrery-orbit-2" }),
              ),
          ),
        ),
        createElement(
          "g",
          { transform: "rotate(-68 200 200)" },
          createElement("use", {
            href: "#orrery-orbit-3",
            stroke: "color-mix(in srgb, var(--orrery-cream) 22%, transparent)",
            strokeWidth: 1,
          }),
          createElement(
            "circle",
            {
              r: 2.4,
              cx: reducedMotion ? 314 : undefined,
              cy: reducedMotion ? 200 : undefined,
              fill: "color-mix(in srgb, var(--orrery-orange) 72%, var(--orrery-cream))",
            },
            !reducedMotion &&
              createElement(
                "animateMotion",
                { dur: "17s", begin: "-5s", repeatCount: "indefinite" },
                createElement("mpath", { href: "#orrery-orbit-3" }),
              ),
          ),
        ),
        createElement("circle", {
          cx: 200,
          cy: 200,
          r: 11,
          fill: "color-mix(in srgb, var(--orrery-cream) 15%, transparent)",
        }),
        createElement("circle", { cx: 200, cy: 200, r: 5, fill: "var(--orrery-cream)" }),
      )}
    </Stack>
  );
}

function BrandHome({ forceDark = false }: { forceDark?: boolean }) {
  const appearance = useResolvedAppearance();
  return (
    <Link to="/" color="inherit">
      <img
        src={forceDark || appearance === "dark" ? wordmarkDark : wordmarkLight}
        width={82}
        height={22}
        alt="Orrery"
      />
    </Link>
  );
}

function SignOutIcon() {
  return createElement(
    "svg",
    { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true },
    createElement("path", {
      d: "M6.5 2.75H3.8a1.05 1.05 0 0 0-1.05 1.05v8.4c0 .58.47 1.05 1.05 1.05h2.7M10.5 11.25 13.75 8 10.5 4.75M13.5 8H6.5",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    }),
  );
}

function NavMailIcon() {
  return createElement(
    "svg",
    { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", "aria-hidden": true },
    createElement("rect", {
      x: 2,
      y: 3.2,
      width: 12,
      height: 9.6,
      rx: 1.4,
      stroke: "currentColor",
      strokeWidth: 1.35,
    }),
    createElement("path", {
      d: "m2.6 4.4 5.4 4.1 5.4-4.1",
      stroke: "currentColor",
      strokeWidth: 1.35,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    }),
  );
}

function SidebarLinks({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const searchTab = useLocation({
    select: (loc): string => {
      const { tab } = loc.search as Record<string, unknown>;
      return typeof tab === "string" ? tab : "";
    },
  });
  const { data: session } = useQuery(sessionQuery);
  const { data: workspaces = [] } = useQuery({
    ...workspacesQuery,
    enabled: session?.signedIn === true,
  });
  const { data: adminInvitations } = useQuery({
    ...installationInvitationsQuery,
    enabled: session?.signedIn === true,
  });
  const { data: unreadNotifications } = useQuery({
    ...notificationUnreadCountQuery,
    enabled: session?.signedIn === true,
  });
  const { data: work } = useQuery({
    ...myWorkQuery,
    enabled: session?.signedIn === true,
    refetchInterval: 15_000,
  });
  const projects = useQueries({
    queries: workspaces.map((workspace) => projectsQuery(workspace.id)),
    combine: (results) => results.flatMap((result) => result.data ?? []),
  });
  const waiting = work?.needsInputQuestions.length ?? 0;
  const agentSessions = work?.activeAgentSessions ?? [];
  const isAdmin = adminInvitations !== undefined && adminInvitations !== null;
  const clickProp = onNavigate === undefined ? {} : { onClick: onNavigate };

  return (
    <Stack gap={3}>
      <SideNavSection title="Main navigation" isHeaderHidden>
        <SideNavItem
          label="Workspaces"
          href="/"
          icon={NavWorkspacesIcon}
          isSelected={pathname === "/"}
          size="sm"
          {...clickProp}
        />
        <SideNavItem
          label="My work"
          href="/my-work"
          icon={NavMyWorkIcon}
          isSelected={pathname.startsWith("/my-work")}
          size="sm"
          {...clickProp}
        />
        <SideNavItem
          label="Inbox"
          href="/inbox"
          icon={NavInboxIcon}
          isSelected={pathname.startsWith("/inbox")}
          size="sm"
          endContent={waiting > 0 ? <Badge label={waiting} variant="orange" /> : undefined}
          {...clickProp}
        />
        <SideNavItem
          label="Notifications"
          href="/notifications"
          icon={NavNotificationsIcon}
          isSelected={pathname.startsWith("/notifications")}
          size="sm"
          data-notifications-link=""
          endContent={
            unreadNotifications !== undefined && unreadNotifications > 0 ? (
              <Badge
                label={unreadNotifications > 99 ? "99+" : unreadNotifications}
                variant="orange"
              />
            ) : undefined
          }
          {...clickProp}
        />
      </SideNavSection>

      {agentSessions.length > 0 && (
        <SideNavSection title={`Agents · ${agentSessions.length} active`}>
          {agentSessions.map((agent) => (
            <SideNavItem
              key={agent.sessionId}
              label={agent.agentName}
              href={`/issues/${agent.issueId}`}
              icon={<AgentAvatar name={agent.agentName} harness={agent.harness} size={16} />}
              size="sm"
              endContent={
                <Text type="supporting" color="secondary">
                  {agent.stopRequestedAt === null ? "working" : "stopping"}
                </Text>
              }
              {...clickProp}
            />
          ))}
        </SideNavSection>
      )}

      {projects.length > 0 && (
        <SideNavSection title="Projects">
          {projects.map((project) => {
            const isOnBoard = pathname === `/board/${project.id}`;
            const isOnProject = pathname.startsWith(`/projects/${project.id}`);
            return (
              <SideNavItem
                key={`${project.id}-${String(isOnBoard || isOnProject)}`}
                label={project.name}
                icon="viewColumns"
                size="sm"
                collapsible={{ defaultIsCollapsed: !(isOnBoard || isOnProject) }}
              >
                <SideNavItem
                  label="Board"
                  href={`/board/${project.id}`}
                  isSelected={isOnBoard}
                  size="sm"
                  {...clickProp}
                />
                <SideNavItem
                  label="Issues"
                  href={`/projects/${project.id}`}
                  isSelected={isOnProject && searchTab !== "knowledge" && searchTab !== "settings"}
                  size="sm"
                  {...clickProp}
                />
                <SideNavItem
                  label="Knowledge"
                  href={`/projects/${project.id}?tab=knowledge`}
                  isSelected={isOnProject && searchTab === "knowledge"}
                  size="sm"
                  {...clickProp}
                />
                {(project.accessLevel === "manage" ||
                  workspaces.some((w) => w.id === project.workspaceId && w.isOwner)) && (
                  <SideNavItem
                    label="Settings"
                    href={`/projects/${project.id}?tab=settings`}
                    isSelected={isOnProject && searchTab === "settings"}
                    size="sm"
                    {...clickProp}
                  />
                )}
              </SideNavItem>
            );
          })}
        </SideNavSection>
      )}

      {workspaces.length > 0 && (
        <>
          <Divider />
          <Collapsible
            defaultIsOpen
            trigger={
              <Stack paddingInlineStart={2}>
                <Text type="supporting" weight="medium" color="secondary">
                  Your workspaces
                </Text>
              </Stack>
            }
          >
            <SideNavSection title="Your workspaces" isHeaderHidden>
              {workspaces.map((workspace) => (
                <SideNavItem
                  key={workspace.id}
                  label={workspace.name}
                  href={`/workspaces/${workspace.id}`}
                  icon={
                    workspace.kind === "personal"
                      ? NavPersonalWorkspaceIcon
                      : NavSharedWorkspaceIcon
                  }
                  isSelected={pathname === `/workspaces/${workspace.id}`}
                  size="sm"
                  {...clickProp}
                />
              ))}
            </SideNavSection>
          </Collapsible>
        </>
      )}

      {isAdmin && (
        <>
          <Divider />
          <Collapsible
            defaultIsOpen
            trigger={
              <Stack paddingInlineStart={2}>
                <Text type="supporting" weight="medium" color="secondary">
                  Admin
                </Text>
              </Stack>
            }
          >
            <SideNavSection title="Admin" isHeaderHidden>
              <SideNavItem
                label="SMTP settings"
                href="/settings/smtp"
                icon={NavMailIcon}
                isSelected={pathname.startsWith("/settings/smtp")}
                size="sm"
                {...clickProp}
              />
              <SideNavItem
                label="Installation history"
                href="/history/installation"
                icon="clock"
                isSelected={pathname.startsWith("/history/installation")}
                size="sm"
                {...clickProp}
              />
            </SideNavSection>
          </Collapsible>
        </>
      )}
    </Stack>
  );
}

function SidebarFooter({
  onNavigate,
  showAppearance = true,
}: {
  onNavigate?: () => void;
  showAppearance?: boolean;
}) {
  const { data: session } = useQuery(sessionQuery);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const logout = useMutation({
    mutationFn: signOut,
    onSuccess: async () => {
      // Mark the cached session signed out before navigating; clearing the cache
      // now would make the sidebar and current route refetch as the session ends.
      queryClient.setQueryData<Session>(sessionQuery.queryKey, { signedIn: false });
      onNavigate?.();
      toast({ body: "Signed out." });
      await navigate({ to: "/signin", replace: true });
      queryClient.clear();
    },
    onError: (error) => {
      toast({ body: error.message, type: "error" });
    },
  });
  const clickProp = onNavigate === undefined ? {} : { onClick: onNavigate };

  return (
    <footer data-sidebar-footer="">
      <Stack gap={3} paddingBlockStart={2}>
        {showAppearance && (
          <Stack direction="horizontal" hAlign="start">
            <AppearancePicker />
          </Stack>
        )}
        {showAppearance && session?.signedIn && <Divider />}
        {session?.signedIn && (
          <Stack direction="horizontal" justify="between" vAlign="center" gap={1.5}>
            <StackItem size="fill">
              <Item
                href="/account"
                density="compact"
                labelLines={1}
                descriptionLines={1}
                data-sidebar-account-link=""
                {...clickProp}
                startContent={
                  <HumanAvatar
                    name={session.displayName ?? session.email}
                    avatarUrl={session.avatarUrl}
                    size="sm"
                    tooltip={false}
                  />
                }
                label={
                  <Text
                    as="span"
                    type="body"
                    weight="semibold"
                    color="inherit"
                    maxLines={1}
                    data-sidebar-account-name=""
                  >
                    {session.displayName ?? session.email}
                  </Text>
                }
                description={session.displayName !== null ? session.email : undefined}
              />
            </StackItem>
            <StackItem size="static">
              <IconButton
                type="button"
                variant="ghost"
                size="sm"
                label="Sign out"
                icon={<SignOutIcon />}
                isDisabled={logout.isPending}
                onClick={() => logout.mutate()}
              />
            </StackItem>
          </Stack>
        )}
      </Stack>
    </footer>
  );
}

function ForgeOrbitAttribution() {
  return (
    <Text
      as="p"
      display="block"
      type="supporting"
      color="secondary"
      data-forge-orbit-attribution=""
    >
      Made by{" "}
      <AstryxLink
        href="https://github.com/forge-orbit"
        target="_blank"
        rel="noopener noreferrer"
        type="inherit"
        color="inherit"
        hasUnderline
      >
        Forge Orbit
      </AstryxLink>
    </Text>
  );
}
