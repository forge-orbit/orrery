import { Avatar } from "@astryxdesign/core/Avatar";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Heading } from "@astryxdesign/core/Heading";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Section } from "@astryxdesign/core/Section";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import type { InvitationSummary } from "@orrery/contract";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { Plus, UserPlus } from "lucide-react";
import type { FormEvent } from "react";
import { useState } from "react";
import { sessionQuery, setupStatusQuery } from "../features/accounts/index.ts";
import {
  installationInvitationsQuery,
  InvitationList,
  inviteInstallation,
  resendInstallationInvitation,
  revokeInstallationInvitation,
} from "../features/invitations/index.ts";
import {
  formatWorkspaceCounts,
  useActiveWorkspace,
  writeLastWorkspaceId,
} from "../features/shell/index.ts";
import { readinessQuery } from "../features/system/index.ts";
import { createWorkspace, workspaceQuery, workspacesQuery } from "../features/workspaces/index.ts";
import { TextField } from "../lib/fields.tsx";
import { OverlayDialog, OverlayDialogActions, PageFrame } from "../lib/index.ts";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";
import { StatusPill } from "../lib/StatusPill.tsx";

export const Route = createFileRoute("/")({
  loader: async ({ context }) => {
    const [, session, setup] = await Promise.all([
      context.queryClient.ensureQueryData(readinessQuery),
      context.queryClient.ensureQueryData(sessionQuery),
      context.queryClient.ensureQueryData(setupStatusQuery),
    ]);
    if (!session.signedIn) {
      throw redirect({ to: setup.setupComplete ? "/signin" : "/setup" });
    }
    await Promise.all([
      context.queryClient.ensureQueryData(workspacesQuery),
      context.queryClient.ensureQueryData(installationInvitationsQuery),
    ]);
  },
  component: Home,
  errorComponent: () => (
    <PageFrame width="detail">
      <Banner
        status="error"
        title="Server: unreachable"
        description="Could not reach the Orrery server. Check your connection and try reloading."
      />
    </PageFrame>
  ),
});

function Home() {
  useSuspenseQuery(readinessQuery);
  const { data: session } = useSuspenseQuery(sessionQuery);
  const { data: workspaces } = useSuspenseQuery(workspacesQuery);
  const activeWorkspace = useActiveWorkspace(workspaces);
  const navigate = useNavigate();
  const [createOpen, setCreateOpen] = useState(false);
  const isCompact = useMediaQuery("(max-width: 62rem)");

  if (!session.signedIn) return null;

  return (
    <PageFrame width="detail">
      <PageHeader
        title="Workspaces"
        subtitle={`Signed in as ${session.email}. Switch active workspace or create a new shared team space.`}
        hasCompactActions={isCompact}
        actions={
          isCompact ? (
            <IconButton
              label="New workspace"
              tooltip="New workspace"
              icon={<Icon icon={Plus} />}
              variant="primary"
              size="sm"
              data-compact-trigger=""
              onClick={() => setCreateOpen(true)}
            />
          ) : (
            <Button
              type="button"
              label="New workspace"
              icon={<Icon icon={Plus} />}
              variant="primary"
              size="sm"
              onClick={() => setCreateOpen(true)}
            />
          )
        }
      />

      <Section variant="transparent" padding={0}>
        <Stack gap={3}>
          <Stack direction="horizontal" gap={2} wrap="wrap" justify="between" align="center">
            <Heading level={2} color="inherit">
              Your workspaces
            </Heading>
            <Text type="supporting" color="secondary">
              {workspaces.length} {workspaces.length === 1 ? "workspace" : "workspaces"}
            </Text>
          </Stack>
          <Stack as="ul" gap={0} aria-label="Your workspaces" data-workspace-grid="">
            {workspaces.map((workspace) => {
              const isActive = workspace.id === activeWorkspace?.id;
              return (
                <Stack
                  as="li"
                  key={workspace.id}
                  data-workspace-id={workspace.id}
                  data-workspace-active={isActive ? "true" : "false"}
                  data-workspace-card=""
                  padding={4}
                  gap={3}
                  justify="between"
                >
                  <Stack direction="horizontal" align="center" justify="between" gap={2}>
                    <StackItem size="fill">
                      <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
                        <Avatar name={workspace.name} shape="rounded" size="sm" tooltip={false} />
                        <Link
                          to="/workspaces/$workspaceId"
                          params={{ workspaceId: workspace.id }}
                          weight="semibold"
                          color="primary"
                          onClick={() => writeLastWorkspaceId(workspace.id)}
                        >
                          {workspace.name}
                        </Link>
                      </Stack>
                    </StackItem>
                    <StackItem size="static">
                      {isActive ? (
                        <StatusPill
                          status="active_agent"
                          label="Active"
                          size="sm"
                          hasIcon={false}
                        />
                      ) : (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          label="Switch"
                          onClick={() => {
                            writeLastWorkspaceId(workspace.id);
                            void navigate({
                              to: "/workspaces/$workspaceId",
                              params: { workspaceId: workspace.id },
                            });
                          }}
                        />
                      )}
                    </StackItem>
                  </Stack>

                  <Stack
                    direction="horizontal"
                    align="center"
                    justify="between"
                    gap={2}
                    wrap="wrap"
                  >
                    <Text as="span" type="supporting" color="secondary" data-workspace-counts="">
                      {`${workspace.kind === "personal" ? "Personal" : workspace.isOwner ? "Shared · Owner" : "Shared"} · ${formatWorkspaceCounts(workspace)}`}
                    </Text>
                  </Stack>
                </Stack>
              );
            })}
          </Stack>
        </Stack>
      </Section>

      <InstallationInvitations />

      <CreateWorkspaceDialog isOpen={createOpen} onOpenChange={setCreateOpen} />
    </PageFrame>
  );
}

function CreateWorkspaceDialog({
  isOpen,
  onOpenChange,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [name, setName] = useState("");
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  function handleOpenChange(open: boolean) {
    if (!open) {
      setName("");
      setError(undefined);
    }
    onOpenChange(open);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(undefined);
    try {
      const workspace = await createWorkspace({ name });
      writeLastWorkspaceId(workspace.id);
      await queryClient.ensureQueryData(workspaceQuery(workspace.id));
      await queryClient.invalidateQueries({ queryKey: workspacesQuery.queryKey });
      setName("");
      onOpenChange(false);
      toast({ body: `Created workspace "${workspace.name}".` });
      await navigate({
        to: "/workspaces/$workspaceId",
        params: { workspaceId: workspace.id },
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create the workspace.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <OverlayDialog
      isOpen={isOpen}
      onOpenChange={handleOpenChange}
      purpose="form"
      title="Create a shared workspace"
      subtitle="Group projects, members, and agents in one place."
      width="30rem"
      isDirty={name.trim().length > 0}
      contentLabel="Create workspace form"
      footer={
        <OverlayDialogActions
          confirmLabel="Create workspace"
          confirmType="submit"
          confirmForm="create-workspace-form"
          isConfirmLoading={submitting}
          isConfirmDisabled={submitting}
        />
      }
    >
      <form id="create-workspace-form" onSubmit={(event) => void onSubmit(event)}>
        <FormLayout>
          <TextField
            label="Workspace name"
            id="workspace-name"
            htmlName="name"
            value={name}
            onChange={setName}
            required
            maxLength={120}
            placeholder="e.g. Core Engineering"
            width="100%"
          />
          {error !== undefined && <Banner status="error" role="alert" title={error} />}
        </FormLayout>
      </form>
    </OverlayDialog>
  );
}

function InstallationInvitations() {
  const { data: invitations } = useSuspenseQuery(installationInvitationsQuery);
  const queryClient = useQueryClient();
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string>();
  const [inviteError, setInviteError] = useState<string>();
  const [busyId, setBusyId] = useState<string>();
  const [inviting, setInviting] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);

  const toast = useToast();
  if (invitations === null) return null;

  const reload = () =>
    queryClient.invalidateQueries({ queryKey: installationInvitationsQuery.queryKey });

  async function onInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inviting) return;
    setInviting(true);
    setInviteError(undefined);
    try {
      await inviteInstallation({ email });
      setEmail("");
      setInviteOpen(false);
      toast({ body: `Invitation sent to ${email}.` });
    } catch (cause) {
      setInviteError(cause instanceof Error ? cause.message : "Could not send the invitation.");
    } finally {
      setInviting(false);
      await reload();
    }
  }

  async function run(invitation: InvitationSummary, action: () => Promise<unknown>) {
    setBusyId(invitation.id);
    setError(undefined);
    try {
      await action();
      toast({ body: "Invitation updated." });
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : "Could not change the invitation.";
      setError(msg);
      toast({ body: msg, type: "error" });
    } finally {
      setBusyId(undefined);
      await reload();
    }
  }

  return (
    <Section variant="transparent" dividers={["top"]} padding={0} paddingBlockStart={5}>
      <Stack gap={3}>
        <Stack direction="horizontal" gap={2} wrap="wrap" justify="between" align="center">
          <Stack gap={0.5}>
            <Heading level={2} color="inherit">
              Installation administration
            </Heading>
            <Text type="supporting" color="secondary">
              Invite people to create accounts on this installation.
            </Text>
          </Stack>
          <Stack direction="horizontal" gap={2} wrap="wrap" align="center">
            <Button
              type="button"
              label="Invite person"
              icon={<Icon icon={UserPlus} />}
              variant="secondary"
              size="sm"
              onClick={() => setInviteOpen(true)}
            />
          </Stack>
        </Stack>
        <InvitationList
          embedded
          invitations={invitations}
          emptyMessage="No installation invitations yet."
          emptyDescription="Pending and past invitations to join this installation will appear here."
          {...(busyId === undefined ? {} : { busyId })}
          {...(error === undefined ? {} : { error })}
          onResend={(invitation) =>
            run(invitation, () => resendInstallationInvitation(invitation.id))
          }
          onRevoke={(invitation) =>
            run(invitation, () => revokeInstallationInvitation(invitation.id))
          }
        />
      </Stack>

      <OverlayDialog
        isOpen={inviteOpen}
        onOpenChange={(open) => {
          if (!open) {
            setEmail("");
            setInviteError(undefined);
          }
          setInviteOpen(open);
        }}
        purpose="form"
        title="Invite someone to Orrery"
        subtitle="Send an account invitation for this installation."
        width="30rem"
        isDirty={email.trim().length > 0}
        contentLabel="Installation invitation form"
        footer={
          <OverlayDialogActions
            confirmLabel="Send installation invitation"
            confirmType="submit"
            confirmForm="installation-invite-form"
            isConfirmLoading={inviting}
            isConfirmDisabled={inviting}
          />
        }
      >
        <form id="installation-invite-form" onSubmit={(event) => void onInvite(event)}>
          <Stack gap={3}>
            <TextField
              label="Email"
              id="installation-invite-email"
              htmlName="email"
              type="email"
              value={email}
              onChange={setEmail}
              required
              autoComplete="off"
              placeholder="teammate@example.com"
              width="100%"
            />
            {inviteError !== undefined && (
              <Banner status="error" role="alert" title={inviteError} />
            )}
          </Stack>
        </form>
      </OverlayDialog>
    </Section>
  );
}
