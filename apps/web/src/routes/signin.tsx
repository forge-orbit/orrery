import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Heading } from "@astryxdesign/core/Heading";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import type { FormEvent } from "react";
import { useState } from "react";
import { sessionQuery, signIn } from "../features/accounts/index.ts";
import { TextField } from "../lib/fields.tsx";
import { Link } from "../lib/Link.tsx";

const INVITATION_NEXT = /^\/workspace-invitation\?token=([A-Za-z0-9_-]+)$/;
const DISALLOWED_NEXT_PATHS = new Set([
  "/",
  "/setup",
  "/signin",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/workspace-invitation",
]);

function invitationTokenFrom(next: string | undefined): string | undefined {
  if (next === undefined) return undefined;
  return INVITATION_NEXT.exec(next)?.[1];
}

function safeNextPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (INVITATION_NEXT.test(value)) return value;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return undefined;
  try {
    const parsed = new URL(value, "http://orrery.local");
    if (parsed.origin !== "http://orrery.local") return undefined;
    const normalizedPath = parsed.pathname.replace(/\/+$/, "") || "/";
    if (DISALLOWED_NEXT_PATHS.has(normalizedPath)) return undefined;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return undefined;
  }
}

export const Route = createFileRoute("/signin")({
  staticData: {
    accessPage: true,
    accessCoverHeading: "Track issues, share knowledge, and guide your agents.",
    accessCoverBody: "One calm workspace for human decisions and autonomous agent sessions.",
  },
  validateSearch: (search: Record<string, unknown>): { next?: string | undefined } => ({
    next: safeNextPath(search.next),
  }),
  beforeLoad: async ({ context }) => {
    const session = await context.queryClient.fetchQuery(sessionQuery);
    if (session.signedIn) throw redirect({ to: "/" });
  },
  component: SignInPage,
});

function SignInPage() {
  const { next } = Route.useSearch();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(undefined);
    try {
      await signIn({ email, password });

      queryClient.clear();
      await queryClient.fetchQuery(sessionQuery);
      const safeNext = safeNextPath(next);
      const token = invitationTokenFrom(safeNext);
      if (token !== undefined) {
        await navigate({ to: "/workspace-invitation", search: { token } });
      } else if (safeNext !== undefined) {
        await navigate({ href: safeNext, replace: true });
      } else {
        await navigate({ to: "/" });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Sign-in failed.");
      setPassword("");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Stack as="main" gap={5}>
      <Stack gap={1.5}>
        <Heading level={1} color="inherit">
          Sign in
        </Heading>
        <Text as="p" display="block" type="supporting" color="secondary">
          Sign in to your Orrery account to access your workspaces and projects.
        </Text>
      </Stack>
      <form onSubmit={(event) => void onSubmit(event)}>
        <FormLayout>
          <TextField
            label="Email"
            id="signin-email"
            htmlName="email"
            type="email"
            value={email}
            onChange={setEmail}
            required
            autoComplete="username"
            width="100%"
          />

          <TextField
            label="Password"
            id="signin-password"
            htmlName="password"
            type="password"
            value={password}
            onChange={setPassword}
            required
            autoComplete="current-password"
            width="100%"
          />
          {error !== undefined && <Banner status="error" role="alert" title={error} />}
          <Button
            type="submit"
            variant="primary"
            size="lg"
            width="100%"
            isDisabled={submitting}
            isLoading={submitting}
            label="Sign in"
          />
        </FormLayout>
      </form>
      <Stack gap={3}>
        <Text as="p" display="block" type="supporting">
          <Link to="/forgot-password" hasUnderline isStandalone>
            Forgot your password?
          </Link>
        </Text>
        <Divider />
        <Text as="p" display="block" type="supporting" color="secondary">
          Have an invite link? Open it directly to join a workspace.
        </Text>
      </Stack>
    </Stack>
  );
}
