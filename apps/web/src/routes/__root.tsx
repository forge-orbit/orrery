import { AppShell, useAppShellMobile } from "@astryxdesign/core/AppShell";
import { Badge } from "@astryxdesign/core/Badge";
import { Card } from "@astryxdesign/core/Card";
import { Divider } from "@astryxdesign/core/Divider";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Item } from "@astryxdesign/core/Item";
import { Layout } from "@astryxdesign/core/Layout";
import { Link as AstryxLink, LinkProvider } from "@astryxdesign/core/Link";
import {
  SideNav,
  SideNavItem,
  SideNavSection,
  useSideNavRenderMode,
} from "@astryxdesign/core/SideNav";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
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
import {
  Bell,
  CircleCheck,
  Clock,
  Inbox,
  Keyboard,
  ListChecks,
  LogOut,
  Mail,
  Pause,
  Play,
  Settings,
} from "lucide-react";
import { createElement, useState, useSyncExternalStore } from "react";
import wordmarkDark from "../../../../assets/orrery-wordmark-dark.png";
import wordmarkLight from "../../../../assets/orrery-wordmark-light.png";
import {
  type Session,
  sessionQuery,
  setupStatusQuery,
  signOut,
} from "../features/accounts/index.ts";
import { AgentLogo } from "../features/agents/index.ts";
import { installationInvitationsQuery } from "../features/invitations/index.ts";
import { myWorkQuery } from "../features/my-work/index.ts";
import { notificationUnreadCountQuery } from "../features/notifications/index.ts";
import { projectsQuery } from "../features/projects/index.ts";
import {
  ProjectNav,
  SearchPalette,
  SearchPaletteTrigger,
  sidebarReviewQueueQuery,
  useActiveWorkspace,
  WorkspaceSwitcher,
} from "../features/shell/index.ts";
import { workspacesQuery } from "../features/workspaces/index.ts";
import { AppearancePicker, DarkThemeScope, useResolvedAppearance } from "../lib/appearance.tsx";
import { HumanAvatar } from "../lib/avatar.tsx";
import { KeyboardShortcutsDialog } from "../lib/KeyboardShortcutsDialog.tsx";
import { Link, RouterAnchor } from "../lib/Link.tsx";
import { timeSince } from "../lib/time.ts";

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
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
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
        <KeyboardShortcutsDialog isOpen={shortcutsOpen} onOpenChange={setShortcutsOpen} />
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
            header={<SidebarHeader />}
            footer={<SidebarFooter onOpenShortcuts={() => setShortcutsOpen(true)} />}
          >
            <SidebarLinks onOpenSearch={() => setSearchOpen(true)} />
          </SideNav>
        }
      >
        {fullHeightLayout ? (
          <Outlet />
        ) : (
          <Layout contentWidth="120rem">
            <Stack id="content" data-app-content="">
              <Outlet />
            </Stack>
          </Layout>
        )}
      </AppShell>
      <RootSearchPalette isOpen={searchOpen} onOpenChange={setSearchOpen} />
      <KeyboardShortcutsDialog isOpen={shortcutsOpen} onOpenChange={setShortcutsOpen} />
    </LinkProvider>
  );
}

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const media = window.matchMedia(REDUCED_MOTION_QUERY);
  media.addEventListener("change", onStoreChange);
  return () => {
    media.removeEventListener("change", onStoreChange);
  };
}

function getReducedMotionSnapshot(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

function getReducedMotionServerSnapshot(): boolean {
  return true;
}

function OrbitDiagram() {
  const reducedMotion = useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    getReducedMotionServerSnapshot,
  );
  const [paused, setPaused] = useState(false);
  const animate = !reducedMotion && !paused;
  return (
    <>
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
              { transform: !animate ? "translate(374 200)" : undefined },
              createElement("circle", {
                r: 11,
                fill: "color-mix(in srgb, var(--orrery-orange) 22%, transparent)",
              }),
              createElement("circle", { r: 5, fill: "var(--orrery-orange)" }),
              animate &&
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
              { transform: !animate ? "translate(54 200)" : undefined },
              createElement("circle", {
                r: 7.5,
                fill: "color-mix(in srgb, var(--orrery-cream) 12%, transparent)",
              }),
              createElement("circle", {
                r: 3.2,
                fill: "color-mix(in srgb, var(--orrery-cream) 82%, transparent)",
              }),
              animate &&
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
                cx: !animate ? 314 : undefined,
                cy: !animate ? 200 : undefined,
                fill: "color-mix(in srgb, var(--orrery-orange) 72%, var(--orrery-cream))",
              },
              animate &&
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
            fill: "color-mix(in srgb, var(--orrery-orange) 20%, transparent)",
          }),
          createElement("circle", { cx: 200, cy: 200, r: 5, fill: "var(--orrery-orange)" }),
        )}
      </Stack>
      {!reducedMotion && (
        <DarkThemeScope>
          <Stack data-orbit-motion-toggle="">
            <IconButton
              type="button"
              variant="ghost"
              size="sm"
              label={
                paused ? "Play background orbit animation" : "Pause background orbit animation"
              }
              aria-pressed={paused}
              icon={<Icon icon={paused ? Play : Pause} />}
              onClick={() => setPaused((prev) => !prev)}
            />
          </Stack>
        </DarkThemeScope>
      )}
    </>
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

function SidebarHeader() {
  const { closeMobileNav } = useAppShellMobile();
  const renderMode = useSideNavRenderMode();
  const { data: session } = useQuery(sessionQuery);
  const { data: workspaces = [] } = useQuery({
    ...workspacesQuery,
    enabled: session?.signedIn === true,
  });
  const activeWorkspace = useActiveWorkspace(workspaces);

  if (renderMode === "topbar") {
    return (
      <Stack direction="horizontal" align="center" gap={2} data-mobile-header-brand="">
        <BrandHome />
        {session?.signedIn === true && activeWorkspace !== null && (
          <>
            <Text
              as="span"
              type="supporting"
              color="secondary"
              aria-hidden="true"
              data-mobile-header-sep=""
            >
              /
            </Text>
            <Text as="span" type="body" size="sm" weight="medium" color="secondary" maxLines={1}>
              {activeWorkspace.name}
            </Text>
          </>
        )}
      </Stack>
    );
  }

  if (session?.signedIn !== true) {
    return (
      <Stack paddingInline={0}>
        <BrandHome />
      </Stack>
    );
  }

  return (
    <Stack gap={2} paddingInline={0} width="100%">
      <WorkspaceSwitcher
        workspaces={workspaces}
        activeWorkspace={activeWorkspace}
        onNavigate={closeMobileNav}
      />
    </Stack>
  );
}

function RootSearchPalette({
  isOpen,
  onOpenChange,
}: {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}) {
  const { data: session } = useQuery(sessionQuery);
  const signedIn = session?.signedIn === true;
  const { data: workspaces = [] } = useQuery({
    ...workspacesQuery,
    enabled: signedIn,
  });
  const activeWorkspace = useActiveWorkspace(workspaces);
  const activeWorkspaceId = activeWorkspace?.id ?? "";
  const { data: projects = [] } = useQuery({
    ...projectsQuery(activeWorkspaceId),
    enabled: signedIn && activeWorkspaceId.length > 0,
  });
  const { data: myWork } = useQuery({
    ...myWorkQuery,
    enabled: signedIn,
  });
  const { data: reviewQueue } = useQuery({
    ...sidebarReviewQueueQuery(activeWorkspaceId),
    enabled: signedIn && activeWorkspaceId.length > 0,
  });
  const { data: unreadNotifications } = useQuery({
    ...notificationUnreadCountQuery,
    enabled: signedIn,
  });

  if (!signedIn) return null;

  return (
    <SearchPalette
      workspaces={workspaces}
      activeWorkspace={activeWorkspace}
      projects={projects}
      counts={{
        inboxCount: myWork?.needsInputQuestions.length ?? 0,
        reviewCount: reviewQueue?.totalCount ?? 0,
        unreadNotifications: unreadNotifications ?? 0,
      }}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      hideTrigger
    />
  );
}

function SidebarLinks({
  onNavigate,
  onOpenSearch,
}: {
  onNavigate?: () => void;
  onOpenSearch?: () => void;
}) {
  const { closeMobileNav } = useAppShellMobile();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const tab = useLocation({ select: (loc) => loc.search.tab });
  const { data: session } = useQuery(sessionQuery);
  const signedIn = session?.signedIn === true;
  const { data: workspaces = [] } = useQuery({
    ...workspacesQuery,
    enabled: signedIn,
  });
  const activeWorkspace = useActiveWorkspace(workspaces);
  const activeWorkspaceId = activeWorkspace?.id ?? "";
  const { data: projects = [] } = useQuery({
    ...projectsQuery(activeWorkspaceId),
    enabled: signedIn && activeWorkspaceId.length > 0,
  });
  const { data: myWork } = useQuery({
    ...myWorkQuery,
    enabled: signedIn,
  });
  const { data: reviewQueue } = useQuery({
    ...sidebarReviewQueueQuery(activeWorkspaceId),
    enabled: signedIn && activeWorkspaceId.length > 0,
  });
  const { data: adminInvitations } = useQuery({
    ...installationInvitationsQuery,
    enabled: signedIn,
  });
  const { data: unreadNotifications } = useQuery({
    ...notificationUnreadCountQuery,
    enabled: signedIn,
  });

  const isAdmin = adminInvitations !== undefined && adminInvitations !== null;
  const clickProp = onNavigate === undefined ? {} : { onClick: onNavigate };
  const inboxCount = myWork?.needsInputQuestions.length ?? 0;
  const reviewCount = reviewQueue?.totalCount ?? 0;
  const activeSessions = myWork?.activeAgentSessions ?? [];
  const workspaceSessions =
    activeWorkspace !== null
      ? activeSessions.filter((s) => s.workspaceId === activeWorkspace.id)
      : activeSessions;
  const reviewHref =
    activeWorkspace !== null ? `/workspaces/${activeWorkspace.id}/review` : "/review";
  const isReviewSelected =
    pathname === "/review" ||
    (activeWorkspace !== null && pathname.startsWith(`/workspaces/${activeWorkspace.id}/review`));

  return (
    <Stack gap={2} data-sidebar-scopes="">
      {signedIn && (
        <Stack paddingInline={0}>
          <SearchPaletteTrigger
            onClick={() => {
              closeMobileNav();
              onOpenSearch?.();
            }}
          />
        </Stack>
      )}

      {/* Scope 1: Human-global */}
      <SideNavSection title="Personal navigation" isHeaderHidden>
        <SideNavItem
          label="My work"
          href="/my-work"
          icon={CircleCheck}
          isSelected={pathname.startsWith("/my-work")}
          size="sm"
          {...clickProp}
        />
        <SideNavItem
          label="Inbox"
          href="/inbox"
          icon={Inbox}
          isSelected={pathname.startsWith("/inbox")}
          size="sm"
          endContent={
            inboxCount > 0 ? (
              <Badge label={inboxCount > 99 ? "99+" : inboxCount} variant="neutral" />
            ) : undefined
          }
          {...clickProp}
        />
        <SideNavItem
          label="Review queue"
          href={reviewHref}
          icon={ListChecks}
          isSelected={isReviewSelected}
          size="sm"
          endContent={
            reviewCount > 0 ? (
              <Badge label={reviewCount > 99 ? "99+" : reviewCount} variant="neutral" />
            ) : undefined
          }
          {...clickProp}
        />
        <SideNavItem
          label="Notifications"
          href="/notifications"
          icon={Bell}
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

      {/* Scope 2: Active workspace */}
      {activeWorkspace !== null && (
        <>
          <Stack gap={0.5} data-sidebar-agents-section="">
            <Stack direction="horizontal" align="center" justify="between" paddingInline={2}>
              <Text as="span" type="supporting" weight="semibold" color="secondary">
                {workspaceSessions.length > 0
                  ? `Agents · ${workspaceSessions.length} active`
                  : "Agents"}
              </Text>
              <Link
                to="/workspaces/$workspaceId"
                params={{ workspaceId: activeWorkspace.id }}
                search={{ tab: "agents" }}
                color="inherit"
                {...clickProp}
              >
                <Text as="span" type="supporting" weight="medium" data-sidebar-hub-link="">
                  Hub
                </Text>
              </Link>
            </Stack>
            {workspaceSessions.length > 0 && (
              <Stack gap={0}>
                {workspaceSessions.slice(0, 5).map((agentSession) => {
                  const href =
                    agentSession.runnerId !== null && agentSession.dispatchId !== null
                      ? `/live/${agentSession.runnerId}/${agentSession.dispatchId}`
                      : `/issues/${agentSession.issueId}`;
                  const isDisconnected = agentSession.disconnectedAt !== null;
                  const isStopping = agentSession.stopRequestedAt !== null;
                  const statusLabel = isDisconnected
                    ? `stuck ${timeSince(agentSession.disconnectedAt!)}`
                    : isStopping
                      ? "stopping"
                      : "working";
                  return (
                    <Item
                      key={agentSession.sessionId}
                      density="compact"
                      labelLines={1}
                      href={href}
                      isSelected={pathname === href}
                      data-sidebar-agent-row=""
                      startContent={
                        <AgentLogo
                          harness={agentSession.harness}
                          name={agentSession.agentName}
                          size="sm"
                          alt=""
                        />
                      }
                      label={
                        <Text
                          as="span"
                          type="body"
                          size="sm"
                          weight="medium"
                          color="primary"
                          maxLines={1}
                        >
                          {agentSession.agentName}
                        </Text>
                      }
                      endContent={
                        <Text
                          as="span"
                          type="supporting"
                          weight="medium"
                          data-sidebar-agent-pill={
                            isDisconnected || isStopping ? "attention" : "agent"
                          }
                        >
                          {statusLabel}
                        </Text>
                      }
                      {...clickProp}
                    />
                  );
                })}
              </Stack>
            )}
          </Stack>

          <Stack gap={0.5} data-sidebar-projects-section="">
            <Stack direction="horizontal" align="center" justify="between" paddingInline={2}>
              <Text as="span" type="supporting" weight="semibold" color="secondary">
                Projects
              </Text>
              <Link
                to="/workspaces/$workspaceId"
                params={{ workspaceId: activeWorkspace.id }}
                search={{ tab: "projects" }}
                color="inherit"
                aria-label="Manage projects"
                {...clickProp}
              >
                <Text
                  as="span"
                  type="supporting"
                  weight="medium"
                  color="secondary"
                  data-sidebar-projects-link=""
                >
                  All
                </Text>
              </Link>
            </Stack>
            {projects.length > 0 && (
              <Stack gap={0}>
                {projects.map((project, index) => (
                  <ProjectNav
                    key={project.id}
                    project={project}
                    canSeeSettings={project.accessLevel === "manage" || activeWorkspace.isOwner}
                    defaultOpen={
                      index === 0 &&
                      (pathname === "/" || pathname === `/workspaces/${activeWorkspace.id}`)
                    }
                    {...(onNavigate === undefined ? {} : { onNavigate })}
                  />
                ))}
              </Stack>
            )}
          </Stack>

          <SideNavSection title="Workspace" isHeaderHidden>
            <SideNavItem
              label={
                activeWorkspace.kind === "shared" && activeWorkspace.isOwner
                  ? "Workspace settings"
                  : "Workspace overview"
              }
              href={
                activeWorkspace.kind === "shared" && activeWorkspace.isOwner
                  ? `/workspaces/${activeWorkspace.id}?tab=settings`
                  : `/workspaces/${activeWorkspace.id}`
              }
              icon={Settings}
              isSelected={
                pathname === `/workspaces/${activeWorkspace.id}` &&
                (activeWorkspace.kind === "shared" && activeWorkspace.isOwner
                  ? tab === "settings"
                  : tab === undefined || tab === "projects")
              }
              size="sm"
              {...clickProp}
            />
          </SideNavSection>
        </>
      )}

      {/* Scope 3: Installation admin */}
      {isAdmin && (
        <Stack gap={0.5} data-sidebar-admin-section="">
          <Stack paddingInline={2}>
            <Text as="span" type="supporting" weight="semibold" color="secondary">
              Admin
            </Text>
          </Stack>
          <SideNavSection title="Admin" isHeaderHidden>
            <SideNavItem
              label="SMTP settings"
              href="/settings/smtp"
              icon={Mail}
              isSelected={pathname.startsWith("/settings/smtp")}
              size="sm"
              {...clickProp}
            />
            <SideNavItem
              label="Installation history"
              href="/history/installation"
              icon={Clock}
              isSelected={pathname.startsWith("/history/installation")}
              size="sm"
              {...clickProp}
            />
          </SideNavSection>
        </Stack>
      )}
    </Stack>
  );
}

function SidebarFooter({
  onNavigate,
  onOpenShortcuts,
  showAppearance = true,
}: {
  onNavigate?: () => void;
  onOpenShortcuts?: () => void;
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
      <Stack gap={2} paddingBlockStart={2}>
        {showAppearance && (
          <Stack direction="horizontal" justify="between" vAlign="center" gap={2}>
            <AppearancePicker />
            {onOpenShortcuts !== undefined && (
              <IconButton
                type="button"
                variant="ghost"
                size="sm"
                label="Keyboard shortcuts"
                icon={<Icon icon={Keyboard} />}
                data-shortcuts-trigger=""
                onClick={onOpenShortcuts}
              />
            )}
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
                    size="sm"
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
                icon={<Icon icon={LogOut} />}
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
