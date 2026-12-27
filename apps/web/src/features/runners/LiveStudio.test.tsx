import { Link as AstryxLink } from "@astryxdesign/core/Link";
import type * as ReactQuery from "@tanstack/react-query";
import type * as ReactRouter from "@tanstack/react-router";
import type { Dispatch, Runner, StreamResponse } from "@orrery/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LiveStudio } from "./LiveStudio.tsx";

const state: { dispatchPurpose: "review" | "implementation" } = {
  dispatchPurpose: "review",
};

const makeDispatch = (purpose: "review" | "implementation"): Dispatch => ({
  id: "dispatch-1",
  runnerId: "runner-1",
  hostId: "host-1",
  workspaceId: "ws-1",
  projectId: "proj-1",
  issueId: "issue-1",
  requestedByHumanId: "human-1",
  agentId: "agent-1",
  dispatchAttemptId: "attempt-1",
  state: "uncertain",
  purpose,
  prompt: null,
  harness: "opencode",
  model: "gpt-5",
  effort: null,
  runId: "run-1",
  workSessionId: "session-1",
  lastUpSeq: 0,
  lastDownSeq: 0,
  branchName: null,
  dirtyWorktree: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  acceptedAt: "2026-01-01T00:00:00.000Z",
  endedAt: null,
});

const emptyStream: StreamResponse = {
  chunks: [],
  nextAfterSeq: 0,
  rolledUp: false,
};

const runner: Runner = {
  id: "runner-1",
  hostId: "host-1",
  workspaceId: "ws-1",
  projectId: "proj-1",
  agentId: "agent-1",
  displayName: "Runner",
  repoFingerprint: "0".repeat(64),
  capabilities: ["acp"],
  maxConcurrency: 1,
  activeSlotCount: 1,
  lastSeenAt: "2026-01-01T00:00:00.000Z",
  disconnectedAt: null,
  revokedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  presence: "online",
  harnessCatalog: { probedAt: "2026-01-01T00:00:00.000Z", harnesses: [] },
};

const sessionsPayload: { sessions: never[] } = { sessions: [] };

vi.mock("@astryxdesign/core/Toast", () => ({
  useToast: () => ({ addToast: vi.fn<() => void>() }),
}));

vi.mock("@astryxdesign/core/hooks", () => ({
  useMediaQuery: () => false,
}));

vi.mock("../../lib/Link.tsx", () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: React.ReactNode;
    [key: string]: unknown;
  }) => {
    const href = to.replace(/\$([a-zA-Z]+)/g, (_, key: string) => params?.[key] ?? `$${key}`);
    const dataAttrs = Object.fromEntries(
      Object.entries(rest).filter(([key]) => key.startsWith("data-")),
    );
    return (
      <AstryxLink as="a" href={href} {...dataAttrs}>
        {children}
      </AstryxLink>
    );
  },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactRouter>();
  return {
    ...actual,
    useNavigate: () => vi.fn<() => void>(),
  };
});

vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQueryClient: () => ({ invalidateQueries: vi.fn<() => void>() }),
    useMutation: () => ({
      mutate: vi.fn<() => void>(),
      isPending: false,
      isError: false,
      error: null,
    }),
    useQuery: (options: { queryKey: readonly unknown[] }) => {
      const first = options.queryKey[0];
      const key = typeof first === "string" ? first : "";
      if (key === "issue-dispatches" || options.queryKey.includes("dispatches")) {
        return {
          data: { dispatches: [makeDispatch(state.dispatchPurpose)] },
          isSuccess: true,
          isLoading: false,
          isError: false,
          error: null,
        };
      }
      if (options.queryKey.includes("meta")) {
        return {
          data: {
            dispatch: makeDispatch(state.dispatchPurpose),
            runner,
            canResolve: true,
          },
          isSuccess: true,
          isLoading: false,
          isError: false,
          error: null,
        };
      }
      if (options.queryKey.includes("sessions")) {
        return {
          data: sessionsPayload,
          isSuccess: true,
          isLoading: false,
          isError: false,
          error: null,
        };
      }
      if (options.queryKey.includes("stream")) {
        return {
          data: emptyStream,
          isSuccess: true,
          isLoading: false,
          isError: false,
          error: null,
        };
      }
      if (key === "projects" || key === "project" || options.queryKey.includes("project")) {
        return {
          data: { id: "proj-1", workspaceId: "ws-1", accessLevel: "manage" },
          isSuccess: true,
          isLoading: false,
          isError: false,
          error: null,
        };
      }
      return {
        data: undefined,
        isSuccess: true,
        isLoading: false,
        isError: false,
        error: null,
      };
    },
  };
});

describe("LiveStudio uncertain dispatch actions", () => {
  beforeEach(() => {
    state.dispatchPurpose = "review";
  });

  it("hides Resolve as completed for uncertain review dispatches", () => {
    state.dispatchPurpose = "review";
    const html = renderToStaticMarkup(
      <LiveStudio issueId="issue-1" runnerId="runner-1" dispatchId="dispatch-1" />,
    );
    expect(html).toContain("data-uncertain-dispatch");
    expect(html).toContain('data-resolve-dispatch="released"');
    expect(html).not.toContain('data-resolve-dispatch="completed"');
    expect(html).not.toContain("Resolve as completed");
  });

  it("shows both resolution buttons for uncertain implementation dispatches", () => {
    state.dispatchPurpose = "implementation";
    const html = renderToStaticMarkup(
      <LiveStudio issueId="issue-1" runnerId="runner-1" dispatchId="dispatch-1" />,
    );
    expect(html).toContain("data-uncertain-dispatch");
    expect(html).toContain('data-resolve-dispatch="completed"');
    expect(html).toContain('data-resolve-dispatch="released"');
    expect(html).toContain("Resolve as completed");
  });
});
