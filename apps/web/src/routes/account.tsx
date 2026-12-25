import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { FileInput } from "@astryxdesign/core/FileInput";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Heading } from "@astryxdesign/core/Heading";
import { Selector } from "@astryxdesign/core/Selector";
import { Stack, StackItem } from "@astryxdesign/core/Stack";
import { Switch } from "@astryxdesign/core/Switch";
import { Text } from "@astryxdesign/core/Text";
import { useToast } from "@astryxdesign/core/Toast";
import { Token } from "@astryxdesign/core/Token";
import type { NotificationPreferences } from "@orrery/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import {
  changePassword,
  removeAvatar,
  revokeOtherSessions,
  sessionQuery,
  signOut,
  updateProfile,
  uploadAvatar,
  type Session,
} from "../features/accounts/index.ts";
import {
  notificationPreferencesQuery,
  updateNotificationPreferences,
} from "../features/notifications/index.ts";
import { AppearancePicker } from "../lib/appearance.tsx";
import { HumanAvatar } from "../lib/avatar.tsx";
import { FeedbackBanner } from "../lib/FeedbackBanner.tsx";
import { CurrentPasswordField, TextField } from "../lib/fields.tsx";
import { OverlayDialog, PageFrame } from "../lib/index.ts";
import { Link } from "../lib/Link.tsx";
import { PageHeader } from "../lib/PageHeader.tsx";
import { formatFullDateTime, relativeTime } from "../lib/time.ts";

export const Route = createFileRoute("/account")({
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.fetchQuery(sessionQuery);
    if (!session.signedIn) throw redirect({ to: "/signin" });
  },
  component: AccountPage,
});

const DIGEST_HOUR_OPTIONS = Array.from({ length: 24 }, (_, hour) => ({
  value: String(hour),
  label: `${String(hour).padStart(2, "0")}:00 UTC`,
}));

function AccountPage() {
  const { data: session, isPending, isError, refetch } = useQuery(sessionQuery);

  if (isPending) {
    return (
      <PageFrame width="reading">
        <Text as="p" display="block" type="supporting" role="status">
          Loading account…
        </Text>
      </PageFrame>
    );
  }
  if (isError || !session.signedIn) {
    return (
      <PageFrame width="reading">
        <PageHeader title="Account settings" />
        <FeedbackBanner
          status="error"
          title="Could not check your session"
          description="Try reloading or retrying the connection."
          endContent={
            <Button
              type="button"
              size="sm"
              variant="secondary"
              label="Retry"
              onClick={() => void refetch()}
            />
          }
        />
      </PageFrame>
    );
  }

  return (
    <PageFrame width="reading">
      <PageHeader
        breadcrumbs={[
          <Link key="home" to="/" color="secondary" weight="medium">
            Workspaces
          </Link>,
          <Text key="account" as="span" type="inherit" color="inherit">
            Account
          </Text>,
        ]}
        title={session.displayName ?? "Account settings"}
        subtitle="Personal profile, password, appearance, and notification preferences."
        statusToken={
          <Token
            label={session.emailVerified ? "Email verified" : "Email unverified"}
            color={session.emailVerified ? "green" : "yellow"}
            size="sm"
          />
        }
      />
      <ProfileSection
        initialDisplayName={session.displayName}
        initialHandle={session.handle}
        email={session.email}
        avatarUrl={session.avatarUrl}
        displayName={session.displayName ?? session.email}
      />
      <NotificationsAndAppearanceSection />
      <PasswordAndSessionsSection />
    </PageFrame>
  );
}

function ProfileSection({
  initialDisplayName,
  initialHandle,
  email,
  avatarUrl,
  displayName,
}: {
  initialDisplayName: string | null;
  initialHandle: string;
  email: string;
  avatarUrl: string | null;
  displayName: string;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [draftDisplayName, setDraftDisplayName] = useState<string | null>(null);
  const [draftHandle, setDraftHandle] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const name = draftDisplayName ?? displayName;
  const currentDisplayName = draftDisplayName ?? initialDisplayName ?? "";
  const currentHandle = draftHandle ?? initialHandle;

  const mutation = useMutation({
    mutationFn: updateProfile,
    onSuccess: async (_updated, submitted) => {
      // Keep drafts typed while the request was in flight.
      setDraftDisplayName((current) =>
        current !== null && current.trim() === (submitted.displayName ?? "") ? null : current,
      );
      setDraftHandle((current) =>
        current !== null && current === submitted.handle ? null : current,
      );
      setSavedMessage("Profile saved.");
      toast({ body: "Profile saved." });
      await queryClient.invalidateQueries({ queryKey: sessionQuery.queryKey });
      await queryClient.invalidateQueries();
    },
  });

  function applyAvatar(nextAvatarUrl: string | null) {
    queryClient.setQueryData<Session>(sessionQuery.queryKey, (current) =>
      current?.signedIn ? { ...current, avatarUrl: nextAvatarUrl } : current,
    );
  }

  const avatarMutation = useMutation({
    mutationFn: uploadAvatar,
    onSuccess: async (updated) => {
      setSelectedFile(null);
      setUploadError(null);
      applyAvatar(updated.avatarUrl);
      toast({ body: "Profile photo updated." });
      await queryClient.invalidateQueries();
    },
  });

  const removeMutation = useMutation({
    mutationFn: removeAvatar,
    onSuccess: async (updated) => {
      setSelectedFile(null);
      setUploadError(null);
      applyAvatar(updated.avatarUrl);
      toast({ body: "Profile photo removed." });
      await queryClient.invalidateQueries();
    },
  });

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (mutation.isPending) return;
    setSavedMessage(null);
    const trimmed = currentDisplayName.trim();
    mutation.mutate({
      displayName: trimmed.length === 0 ? null : trimmed,
      handle: currentHandle,
    });
  }

  async function onPhotoChange(files: File | File[] | null) {
    if (removeMutation.isPending) return;
    const file = Array.isArray(files) ? (files[0] ?? null) : files;
    setSelectedFile(file);
    setUploadError(null);
    if (file === null) return;
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      setUploadError("Choose a JPEG, PNG or WebP image.");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setUploadError("The image must be 5 MB or smaller.");
      return;
    }
    try {
      await avatarMutation.mutateAsync(file);
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : "Could not upload the photo.");
    }
  }

  return (
    <Stack padding={4} gap={4} data-direction-panel="">
      <Stack gap={0.5}>
        <Heading level={2} weight="semibold" color="inherit">
          Profile
        </Heading>
        <Text as="p" display="block" type="supporting" color="secondary">
          {email} · Set the display name and @handle shown across workspaces.
        </Text>
      </Stack>

      <Stack direction="horizontal" gap={4} align="center" wrap="wrap">
        <HumanAvatar
          avatarUrl={avatarUrl}
          name={name}
          alt={`Profile photo for ${name}`}
          size={72}
          tooltip={false}
        />
        <Stack gap={2} data-row-body="">
          <FileInput
            label="Profile photo"
            value={selectedFile}
            onChange={(files) => {
              if (removeMutation.isPending) return;
              setSelectedFile(Array.isArray(files) ? (files[0] ?? null) : files);
              setUploadError(null);
            }}
            changeAction={(files) => onPhotoChange(files)}
            accept="image/jpeg,image/png,image/webp"
            maxSize={5 * 1024 * 1024}
            description="JPEG, PNG or WebP, up to 5 MB."
            isDisabled={removeMutation.isPending}
            disabledMessage="Wait for the current photo to be removed."
            isLoading={avatarMutation.isPending}
            width="min(100%, 24rem)"
            {...(uploadError === null
              ? {}
              : { status: { type: "error" as const, message: uploadError } })}
          />
          {avatarUrl !== null && (
            <Stack hAlign="start">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                label={removeMutation.isPending ? "Removing…" : "Remove photo"}
                isDisabled={removeMutation.isPending || avatarMutation.isPending}
                isLoading={removeMutation.isPending}
                onClick={() => removeMutation.mutate()}
              />
            </Stack>
          )}
          {removeMutation.isError && (
            <FeedbackBanner
              status="error"
              title="Could not remove photo"
              description={removeMutation.error.message}
            />
          )}
        </Stack>
      </Stack>

      <form onSubmit={onSubmit}>
        <Stack gap={3}>
          <Stack data-form-pair-grid="">
            <TextField
              id="account-display-name"
              label="Display name"
              description="Shown in your sidebar and header."
              placeholder="Your name"
              width="100%"
              maxLength={120}
              value={currentDisplayName}
              onChange={(value) => {
                setDraftDisplayName(value);
                setSavedMessage(null);
              }}
            />
            <TextField
              id="account-handle"
              label="Handle"
              description="2-39 lowercase letters, digits or hyphens."
              placeholder="your-handle"
              width="100%"
              maxLength={39}
              value={currentHandle}
              onChange={(value) => {
                setDraftHandle(value.toLowerCase());
                setSavedMessage(null);
              }}
            />
          </Stack>
          <Stack direction="horizontal" align="center" gap={3} wrap="wrap">
            <Button
              type="submit"
              variant="primary"
              label={mutation.isPending ? "Saving…" : "Save profile"}
              isLoading={mutation.isPending}
            />
            {savedMessage !== null && (
              <Text as="span" type="supporting" role="status">
                {savedMessage}
              </Text>
            )}
          </Stack>
          {mutation.isError && (
            <FeedbackBanner
              status="error"
              title="Could not save profile"
              description={mutation.error.message}
            />
          )}
        </Stack>
      </form>
    </Stack>
  );
}

function NotificationsAndAppearanceSection() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const { data: prefs, isPending, isError, refetch } = useQuery(notificationPreferencesQuery);
  const [saveError, setSaveError] = useState<string>();

  const mutation = useMutation({
    mutationFn: updateNotificationPreferences,
    onMutate: async (patch) => {
      setSaveError(undefined);
      await queryClient.cancelQueries({ queryKey: notificationPreferencesQuery.queryKey });
      const previous = queryClient.getQueryData<NotificationPreferences>(
        notificationPreferencesQuery.queryKey,
      );
      if (previous !== undefined) {
        queryClient.setQueryData<NotificationPreferences>(notificationPreferencesQuery.queryKey, {
          ...previous,
          notifyOnQuestion: patch.notifyOnQuestion ?? previous.notifyOnQuestion,
          notifyOnHandoff: patch.notifyOnHandoff ?? previous.notifyOnHandoff,
          dailyDigestEnabled: patch.dailyDigestEnabled ?? previous.dailyDigestEnabled,
          dailyDigestHourUtc: patch.dailyDigestHourUtc ?? previous.dailyDigestHourUtc,
        });
      }
      return { previous };
    },
    onSuccess: (updated) => {
      queryClient.setQueryData(notificationPreferencesQuery.queryKey, updated);
      toast({ body: "Notification preferences saved." });
    },
    onError: (error, _patch, context) => {
      if (context?.previous !== undefined) {
        queryClient.setQueryData(notificationPreferencesQuery.queryKey, context.previous);
      }
      const message =
        error instanceof Error ? error.message : "Could not save notification preferences.";
      setSaveError(message);
      toast({ body: message, type: "error" });
    },
  });

  return (
    <Stack padding={4} gap={4} data-direction-panel="">
      <Heading level={2} weight="semibold" color="inherit">
        Notifications &amp; Appearance
      </Heading>

      <Stack direction="horizontal" justify="between" align="center" gap={3} wrap="wrap">
        <Stack gap={0.5} data-row-body="">
          <Text type="label" color="primary">
            Theme
          </Text>
          <Text as="p" type="supporting" color="secondary">
            Choose Light, Dark, or follow system appearance on this browser.
          </Text>
        </Stack>
        <AppearancePicker />
      </Stack>

      <Divider />

      {isPending ? (
        <Text as="p" type="supporting" role="status">
          Loading notification preferences…
        </Text>
      ) : isError ? (
        <FeedbackBanner
          status="error"
          title="Could not load notification preferences"
          description="Check your connection and try again."
          endContent={
            <Button
              type="button"
              size="sm"
              variant="secondary"
              label="Retry"
              onClick={() => void refetch()}
            />
          }
        />
      ) : (
        <Stack gap={3} data-notification-preferences="">
          {saveError !== undefined && (
            <FeedbackBanner
              status="error"
              title="Could not update preferences"
              description={saveError}
            />
          )}

          <Stack direction="horizontal" justify="between" align="start" gap={3}>
            <StackItem size="fill">
              <Stack gap={0.5}>
                <Text as="span" type="body" size="sm" weight="medium" color="primary">
                  Tell me when an agent needs a call
                </Text>
                <Text as="p" display="block" type="supporting" color="secondary">
                  In-app and SMTP email alerts with the question and Plan B deadline.
                </Text>
              </Stack>
            </StackItem>
            <StackItem size="static">
              <Switch
                label="Tell me when an agent needs a call"
                isLabelHidden
                value={prefs.notifyOnQuestion}
                isDisabled={mutation.isPending}
                onChange={(checked) => mutation.mutate({ notifyOnQuestion: checked })}
              />
            </StackItem>
          </Stack>

          <Divider />

          <Stack direction="horizontal" justify="between" align="start" gap={3}>
            <StackItem size="fill">
              <Stack gap={0.5}>
                <Text as="span" type="body" size="sm" weight="medium" color="primary">
                  Tell me when work is ready to review
                </Text>
                <Text as="p" display="block" type="supporting" color="secondary">
                  In-app and SMTP email alerts when issues are handed off for review.
                </Text>
              </Stack>
            </StackItem>
            <StackItem size="static">
              <Switch
                label="Tell me when work is ready to review"
                isLabelHidden
                value={prefs.notifyOnHandoff}
                isDisabled={mutation.isPending}
                onChange={(checked) => mutation.mutate({ notifyOnHandoff: checked })}
              />
            </StackItem>
          </Stack>

          <Divider />

          <Stack gap={3}>
            <Stack direction="horizontal" justify="between" align="start" gap={3}>
              <StackItem size="fill">
                <Stack gap={0.5}>
                  <Text as="span" type="body" size="sm" weight="medium" color="primary">
                    Send a daily summary
                  </Text>
                  <Text as="p" display="block" type="supporting" color="secondary">
                    A short SMTP email digest once a day at your chosen UTC hour.
                  </Text>
                </Stack>
              </StackItem>
              <StackItem size="static">
                <Switch
                  label="Send a daily summary"
                  isLabelHidden
                  value={prefs.dailyDigestEnabled}
                  isDisabled={mutation.isPending}
                  onChange={(checked) => mutation.mutate({ dailyDigestEnabled: checked })}
                />
              </StackItem>
            </Stack>
            <Stack direction="horizontal" align="end" justify="between" gap={3} wrap="wrap">
              <Selector
                label="Digest delivery hour (UTC)"
                id="account-digest-hour"
                value={String(prefs.dailyDigestHourUtc)}
                isDisabled={!prefs.dailyDigestEnabled || mutation.isPending}
                onChange={(value) => {
                  const hour = Number(value);
                  if (Number.isInteger(hour) && hour >= 0 && hour <= 23) {
                    mutation.mutate({ dailyDigestHourUtc: hour });
                  }
                }}
                options={DIGEST_HOUR_OPTIONS}
                width="min(100%, 14rem)"
              />
              {prefs.lastDigestSentAt !== null && (
                <Text type="supporting" size="xsm" color="secondary">
                  Last digest sent{" "}
                  <time
                    dateTime={prefs.lastDigestSentAt}
                    title={formatFullDateTime(prefs.lastDigestSentAt)}
                  >
                    {relativeTime(prefs.lastDigestSentAt)}
                  </time>
                </Text>
              )}
            </Stack>
          </Stack>
        </Stack>
      )}
    </Stack>
  );
}

function PasswordAndSessionsSection() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [clientError, setClientError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const [confirmRevokeOpen, setConfirmRevokeOpen] = useState(false);

  const passwordMutation = useMutation({
    mutationFn: changePassword,
    onSuccess: () => {
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setClientError(null);
      const msg = "Password updated. Other browser sessions have been signed out.";
      setSavedMessage(msg);
      toast({ body: msg });
    },
  });

  const revokeOthersMutation = useMutation({
    mutationFn: revokeOtherSessions,
    onSuccess: (result) => {
      setConfirmRevokeOpen(false);
      toast({
        body:
          result.revokedCount === 0
            ? "No other active browser sessions to sign out."
            : `Signed out ${result.revokedCount} other ${result.revokedCount === 1 ? "session" : "sessions"}.`,
      });
    },
    onError: (error) => {
      setConfirmRevokeOpen(false);
      toast({
        body: error instanceof Error ? error.message : "Could not sign out other sessions.",
        type: "error",
      });
    },
  });

  const logout = useMutation({
    mutationFn: signOut,
    onSuccess: async () => {
      queryClient.setQueryData<Session>(sessionQuery.queryKey, { signedIn: false });
      toast({ body: "Signed out." });
      await navigate({ to: "/signin", replace: true });
      queryClient.clear();
    },
    onError: (error) => {
      toast({ body: error.message, type: "error" });
    },
  });

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (passwordMutation.isPending) return;
    setSavedMessage(null);
    if (newPassword !== confirmPassword) {
      setClientError("New passwords do not match.");
      return;
    }
    setClientError(null);
    passwordMutation.mutate({ currentPassword, newPassword });
  }

  const errorMessage =
    clientError ?? (passwordMutation.isError ? passwordMutation.error.message : null);

  return (
    <Stack padding={4} gap={4} data-direction-panel="">
      <Stack gap={0.5}>
        <Heading level={2} weight="semibold" color="inherit">
          Security &amp; Sessions
        </Heading>
        <Text as="p" display="block" type="supporting" color="secondary">
          Changing your password signs out all other browsers while keeping this session signed in.
        </Text>
      </Stack>

      <form onSubmit={onSubmit}>
        <FormLayout>
          <CurrentPasswordField
            id="account-current-password"
            label="Current password"
            width="min(100%, 28rem)"
            required
            value={currentPassword}
            onChange={setCurrentPassword}
          />
          <TextField
            id="account-new-password"
            type="password"
            label="New password"
            description="At least 8 characters."
            autoComplete="new-password"
            width="min(100%, 28rem)"
            required
            minLength={8}
            value={newPassword}
            onChange={setNewPassword}
          />
          <TextField
            id="account-confirm-password"
            type="password"
            label="Confirm new password"
            autoComplete="new-password"
            width="min(100%, 28rem)"
            required
            minLength={8}
            value={confirmPassword}
            onChange={setConfirmPassword}
          />
          <Stack direction="horizontal" align="center" gap={2} wrap="wrap">
            <Button
              type="submit"
              variant="primary"
              label={passwordMutation.isPending ? "Updating…" : "Update password"}
              isLoading={passwordMutation.isPending}
            />
          </Stack>
          {savedMessage !== null && (
            <Text as="p" display="block" type="supporting" role="status">
              {savedMessage}
            </Text>
          )}
          {errorMessage !== null && (
            <FeedbackBanner
              status="error"
              title="Could not update password"
              description={errorMessage}
            />
          )}
        </FormLayout>
      </form>

      <Divider />

      <Stack direction="horizontal" gap={2} wrap="wrap" align="center">
        <Button
          type="button"
          variant="destructive"
          label="Sign out other sessions"
          isDisabled={revokeOthersMutation.isPending}
          data-revoke-other-sessions=""
          onClick={() => setConfirmRevokeOpen(true)}
        />
        <Button
          type="button"
          variant="secondary"
          label={logout.isPending ? "Signing out…" : "Sign out"}
          isLoading={logout.isPending}
          onClick={() => logout.mutate()}
        />
      </Stack>

      {logout.isError && (
        <FeedbackBanner
          status="error"
          title="Could not sign out"
          description={logout.error.message}
        />
      )}

      <OverlayDialog
        isOpen={confirmRevokeOpen}
        onOpenChange={(open) => {
          if (!open && !revokeOthersMutation.isPending) setConfirmRevokeOpen(false);
        }}
        title="Sign out other browser sessions?"
        subtitle="Your current session stays signed in."
        purpose={revokeOthersMutation.isPending ? "required" : "form"}
        footer={
          <Stack direction="horizontal" justify="end" gap={2} wrap="wrap">
            <Button
              type="button"
              variant="secondary"
              label="Cancel"
              isDisabled={revokeOthersMutation.isPending}
              onClick={() => setConfirmRevokeOpen(false)}
            />
            <Button
              type="button"
              variant="destructive"
              label="Sign out other sessions"
              isLoading={revokeOthersMutation.isPending}
              isDisabled={revokeOthersMutation.isPending}
              onClick={() => revokeOthersMutation.mutate()}
            />
          </Stack>
        }
      >
        <Text as="p" color="secondary">
          Every other active browser session for this account will be revoked immediately and must
          sign in again.
        </Text>
      </OverlayDialog>
    </Stack>
  );
}
