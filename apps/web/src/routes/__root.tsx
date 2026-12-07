import { AppShell } from "@astryxdesign/core/AppShell";
import { Button } from "@astryxdesign/core/Button";
import { Card } from "@astryxdesign/core/Card";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Item } from "@astryxdesign/core/Item";
import { Layout } from "@astryxdesign/core/Layout";
import { Popover } from "@astryxdesign/core/Popover";
import { Link as AstryxLink, LinkProvider } from "@astryxdesign/core/Link";
import { SideNav, SideNavItem, SideNavSection } from "@astryxdesign/core/SideNav";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Outlet,
  createRootRouteWithContext,
  redirect,
  useLocation,
  useMatches,
  useNavigate,
} from "@tanstack/react-router";
import { Bell, CircleCheck, House, Inbox, LogOut, SlidersHorizontal } from "lucide-react";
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
import {
  ProjectNav,
  SearchPalette,
  useAllProjects,
  WorkspaceSwitcher,
} from "../features/shell/index.ts";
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
          <SideNav data-app-sidebar="" header={<SidebarHeader />} footer={<SidebarFooter />}>
            <SidebarLinks />
          </SideNav>
        }
      >
        {fullHeightLayout ? (
          <Outlet />
        ) : (
          <Layout contentWidth="120rem">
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

function useIsAdmin() {
  const { data: session } = useQuery(sessionQuery);
  const { data } = useQuery({
    ...installationInvitationsQuery,
    enabled: session?.signedIn === true,
  });
  return data !== undefined && data !== null;
}

function SidebarHeader() {
  const { workspaces } = useAllProjects();
  const isAdmin = useIsAdmin();
  return <WorkspaceSwitcher workspaces={workspaces} isAdmin={isAdmin} />;
}

function NavCount({ value }: { value: number }) {
  if (value === 0) return undefined;
  return (
    <Text type="supporting" weight="semibold" color="inherit" data-nav-count="">
      {value > 99 && value < 1000 ? value : value > 999 ? "999+" : value}
    </Text>
  );
}

function SidebarLinks({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const { data: session } = useQuery(sessionQuery);
  const { data: unreadNotifications = 0 } = useQuery({
    ...notificationUnreadCountQuery,
    enabled: session?.signedIn === true,
  });
  const { data: work } = useQuery({
    ...myWorkQuery,
    enabled: session?.signedIn === true,
    refetchInterval: 15_000,
  });
  const { workspaces, projects, issues } = useAllProjects();
  const waiting = work?.needsInputQuestions.length ?? 0;
  const inReview = issues.filter(({ issue }) => issue.status === "review").length;
  const agentSessions = work?.activeAgentSessions ?? [];
  const clickProp = onNavigate === undefined ? {} : { onClick: onNavigate };
  const pages = [
    { href: "/my-work", label: "My work", icon: House, count: 0 },
    { href: "/inbox", label: "Inbox", icon: Inbox, count: waiting },
    { href: "/review", label: "Review queue", icon: CircleCheck, count: inReview },
    { href: "/notifications", label: "Notifications", icon: Bell, count: unreadNotifications },
  ];

  return (
    <Stack gap={4}>
      <SearchPalette issues={issues} />
      <SideNavSection title="Main navigation" isHeaderHidden>
        {pages.map((page) => (
          <SideNavItem
            key={page.href}
            label={page.label}
            href={page.href}
            icon={page.icon}
            isSelected={pathname.startsWith(page.href)}
            size="sm"
            endContent={<NavCount value={page.count} />}
            {...(page.href === "/notifications" ? { "data-notifications-link": "" } : {})}
            {...clickProp}
          />
        ))}
      </SideNavSection>

      {agentSessions.length > 0 && (
        <SideNavSection title={`Agents  ·  ${agentSessions.length} active`}>
          {agentSessions.map((agent) => {
            const stopping = agent.stopRequestedAt !== null;
            return (
              <SideNavItem
                key={agent.sessionId}
                label={agent.agentName}
                href={`/issues/${agent.issueId}`}
                icon={<AgentAvatar name={agent.agentName} harness={agent.harness} size={16} />}
                size="sm"
                endContent={
                  <Stack direction="horizontal" gap={1.5} vAlign="center">
                    <StatusDot
                      variant={stopping ? "warning" : "success"}
                      label={stopping ? "stopping" : "working"}
                    />
                    <Text type="supporting" color="secondary">
                      {stopping ? "stopping" : "working"}
                    </Text>
                  </Stack>
                }
                {...clickProp}
              />
            );
          })}
        </SideNavSection>
      )}

      {projects.length > 0 && (
        <SideNavSection title="Projects">
          {projects.map((project) => (
            <ProjectNav
              key={project.id}
              project={project}
              canSeeSettings={
                project.accessLevel === "manage" ||
                workspaces.some((w) => w.id === project.workspaceId && w.isOwner)
              }
              {...(onNavigate === undefined ? {} : { onNavigate })}
            />
          ))}
        </SideNavSection>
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
      <Stack direction="horizontal" justify="between" vAlign="center" gap={1.5}>
        <StackItem size="fill">
          {session?.signedIn && (
            <Item
              href="/account"
              density="compact"
              labelLines={1}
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
                  color="inherit"
                  maxLines={1}
                  data-sidebar-account-name=""
                >
                  {session.displayName ?? session.email}
                </Text>
              }
            />
          )}
        </StackItem>
        <StackItem size="static">
          <Popover
            label="Preferences"
            placement="above"
            alignment="end"
            padding={3}
            content={
              <Stack gap={3} hAlign="start">
                {showAppearance && <AppearancePicker />}
                {session?.signedIn && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    label="Sign out"
                    icon={<Icon icon={LogOut} />}
                    isDisabled={logout.isPending}
                    onClick={() => logout.mutate()}
                  />
                )}
              </Stack>
            }
          >
            <IconButton
              type="button"
              variant="ghost"
              size="sm"
              label="Preferences"
              icon={<Icon icon={SlidersHorizontal} />}
            />
          </Popover>
        </StackItem>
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
