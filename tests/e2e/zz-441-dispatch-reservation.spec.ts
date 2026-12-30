import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, request, test, type APIRequestContext } from "@playwright/test";
import { ADMIN_EMAIL, ADMIN_PASSWORD, recordSecret } from "./admin.ts";

const rawBaseUrl = process.env.ORRERY_URL;
if (!rawBaseUrl) throw new Error("Set ORRERY_URL to a running Orrery");
const baseUrl: string = rawBaseUrl;

const bootstrapSecret = process.env.BOOTSTRAP_SECRET;

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
const requiredText = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value === "") throw new Error(`missing ${what}`);
  return value;
};
const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

let admin: APIRequestContext;

test.beforeAll(async () => {
  admin = await request.newContext({ baseURL: baseUrl });
  const statusRes = await admin.get("/api/setup/status");
  expect(statusRes.status()).toBe(200);
  const setupComplete = field(await statusRes.json(), "setupComplete");
  if (setupComplete === false && bootstrapSecret) {
    const setupRes = await admin.post("/api/setup/admin", {
      data: {
        secret: bootstrapSecret,
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
      },
    });
    expect(setupRes.status()).toBe(201);
  }
  const login = await admin.post("/api/auth/login", {
    data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  expect(login.status()).toBe(200);
});

test.afterAll(async () => {
  await admin?.dispose();
});

async function connectMcp(secret: string): Promise<Client> {
  const client = new Client({ name: `orrery-441-e2e-${randomUUID()}`, version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseUrl), {
      authProvider: { token: async () => secret },
    }),
  );
  return client;
}

async function callMcp(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return {
    isError: result.isError === true,
    raw: JSON.stringify(result),
    data: asRecord(result.structuredContent),
  };
}

async function newRun(client: Client): Promise<string> {
  const result = await callMcp(client, "orrery_run_checkin", {
    event: "run_started",
    runKey: { harness: "codex", nativeSessionId: randomUUID() },
  });
  expect(result.isError).toBe(false);
  return requiredText(field(result.data, "runId"), "run id");
}

async function workspaceAndProject(): Promise<{
  workspaceId: string;
  projectId: string;
  humanId: string;
}> {
  const ws = await admin.post("/api/workspaces", {
    data: { name: `Reserve 441 ${randomUUID().slice(0, 6)}` },
  });
  expect(ws.status()).toBe(201);
  const workspaceId = requiredText(field(await ws.json(), "id"), "workspace id");
  const proj = await admin.post(`/api/workspaces/${workspaceId}/projects`, {
    data: { name: "Reserve repo" },
  });
  expect(proj.status()).toBe(201);
  const projBody = await proj.json();
  const projectId = requiredText(field(projBody, "id"), "project id");
  const humanId = requiredText(field(field(projBody, "createdBy"), "humanId"), "human id");
  const intake = await admin.patch(`/api/projects/${projectId}/agent-intake-status`, {
    data: { agentIntakeStatus: "todo" },
  });
  expect(intake.status()).toBe(200);
  return { workspaceId, projectId, humanId };
}

async function createAgentAndKey(
  workspaceId: string,
  projectId: string,
  name: string,
): Promise<{ agentId: string; secret: string }> {
  const agentRes = await admin.post("/api/agents", { data: { name } });
  expect(agentRes.status()).toBe(201);
  const agentId = requiredText(field(await agentRes.json(), "id"), "agent id");
  const keyRes = await admin.post("/api/agents/keys", {
    data: {
      agentId,
      workspaceId,
      validity: "90",
      projects: [{ projectId, level: "contribute" }],
    },
  });
  expect(keyRes.status()).toBe(201);
  const secret = requiredText(field(await keyRes.json(), "secret"), "api key secret");
  await recordSecret(secret);
  return { agentId, secret };
}

async function enrollHost(): Promise<{ hostId: string; credential: string }> {
  const verifier = randomBytes(32).toString("hex");
  const deviceRes = await admin.post("/api/runners/device-codes", {
    data: {
      hostDisplayName: `e2e-441-host-${randomUUID().slice(0, 6)}`,
      platform: "linux-x64",
      verifierHash: sha256(verifier),
    },
  });
  expect(deviceRes.status()).toBe(201);
  const deviceBody = await deviceRes.json();
  const approveRes = await admin.post(
    `/api/runners/device-codes/${requiredText(field(deviceBody, "userCode"), "user code")}/approve`,
    { data: {} },
  );
  expect(approveRes.status()).toBe(200);
  const tokenRes = await admin.post("/api/runners/device-codes/token", {
    data: {
      deviceCode: requiredText(field(deviceBody, "deviceCode"), "device code"),
      verifier,
    },
  });
  expect(tokenRes.status()).toBe(200);
  const tokenBody = await tokenRes.json();
  const credential = requiredText(field(tokenBody, "credential"), "host credential");
  const hostId = requiredText(field(tokenBody, "hostId"), "host id");
  await recordSecret(credential);
  return { hostId, credential };
}

async function registerRunner(
  credential: string,
  target: { workspaceId: string; projectId: string; agentId: string },
): Promise<string> {
  const runnerApi = await request.newContext({
    baseURL: baseUrl,
    extraHTTPHeaders: { authorization: `Bearer ${credential}` },
  });
  try {
    const res = await runnerApi.post("/api/runners/register", {
      data: {
        workspaceId: target.workspaceId,
        projectId: target.projectId,
        agentId: target.agentId,
        displayName: `e2e-441-runner-${randomUUID().slice(0, 6)}`,
        repoFingerprint: sha256(`/private/local/441-${randomUUID()}`),
        capabilities: ["opencode"],
      },
    });
    expect(res.status()).toBe(201);
    return requiredText(field(await res.json(), "id"), "runner id");
  } finally {
    await runnerApi.dispose();
  }
}

test("reserves pending and uncertain dispatches across public REST and HTTP /mcp (#441)", async () => {
  const { workspaceId, projectId, humanId } = await workspaceAndProject();
  const runnerAgent = await createAgentAndKey(
    workspaceId,
    projectId,
    `runner-441-${randomUUID().slice(0, 6)}`,
  );
  const competitor = await createAgentAndKey(
    workspaceId,
    projectId,
    `comp-441-${randomUUID().slice(0, 6)}`,
  );

  const host = await enrollHost();
  const runnerId = await registerRunner(host.credential, {
    workspaceId,
    projectId,
    agentId: runnerAgent.agentId,
  });
  const otherRunnerId = await registerRunner(host.credential, {
    workspaceId,
    projectId,
    agentId: competitor.agentId,
  });

  const issueRes = await admin.post(`/api/projects/${projectId}/issues`, {
    data: { title: "Reserved through REST and MCP", assigneeHumanId: humanId },
  });
  expect(issueRes.status()).toBe(201);
  const issueId = requiredText(field(await issueRes.json(), "id"), "issue id");

  const compMcp = await connectMcp(competitor.secret);
  const runnerApi = await request.newContext({
    baseURL: baseUrl,
    extraHTTPHeaders: { authorization: `Bearer ${host.credential}` },
  });
  const compRest = await request.newContext({
    baseURL: baseUrl,
    extraHTTPHeaders: { authorization: `Bearer ${competitor.secret}` },
  });
  const runnerRest = await request.newContext({
    baseURL: baseUrl,
    extraHTTPHeaders: { authorization: `Bearer ${runnerAgent.secret}` },
  });

  try {
    const compRunId = await newRun(compMcp);

    // 1. Create pending ordinary dispatch; verify status & assignee remain intact.
    const dispatchRes = await admin.post(`/api/issues/${issueId}/dispatches`, {
      data: { runnerId },
    });
    expect(dispatchRes.status()).toBe(201);
    const dispatchId = requiredText(field(await dispatchRes.json(), "id"), "dispatch id");

    const issueBefore = await (await admin.get(`/api/issues/${issueId}`)).json();
    expect(field(issueBefore, "status")).toBe("todo");
    expect(field(field(issueBefore, "assignee"), "humanId")).toBe(humanId);

    // 2. Conflicting manual dispatch is rejected.
    const conflictDispatch = await admin.post(`/api/issues/${issueId}/dispatches`, {
      data: { runnerId: otherRunnerId },
    });
    expect(conflictDispatch.status()).toBe(409);
    expect(field(await conflictDispatch.json(), "code")).toBe("issue_not_claimable");

    // 3. Competitor cannot see or claim/reacquire via REST or HTTP /mcp.
    const restReady = await compRest.get(`/api/projects/${projectId}/ready-work`);
    expect(restReady.status()).toBe(200);
    expect(asArray(await restReady.json()).map((i) => field(i, "id"))).not.toContain(issueId);

    const mcpReady = await callMcp(compMcp, "ready_work", { projectId });
    expect(mcpReady.isError).toBe(false);
    expect(asArray(field(mcpReady.data, "issues")).map((i) => field(i, "id"))).not.toContain(
      issueId,
    );

    const restClaim = await compRest.post(`/api/issues/${issueId}/work-sessions`, {
      data: { runId: compRunId },
    });
    expect(restClaim.status()).toBe(409);
    expect(field(await restClaim.json(), "code")).toBe("issue_claimed");

    const restReacquire = await compRest.post(`/api/issues/${issueId}/work-sessions/reacquire`, {
      data: { runId: compRunId },
    });
    expect(restReacquire.status()).toBe(409);
    expect(field(await restReacquire.json(), "code")).toBe("issue_claimed");

    const mcpClaim = await callMcp(compMcp, "claim_issue", { issueId, runId: compRunId });
    expect(mcpClaim.isError).toBe(true);
    expect(mcpClaim.raw).toContain("issue_claimed");

    const mcpReacquire = await callMcp(compMcp, "reacquire_issue", { issueId, runId: compRunId });
    expect(mcpReacquire.isError).toBe(true);
    expect(mcpReacquire.raw).toContain("issue_claimed");

    // 4. Matching Runner accepts; issue enters in_progress.
    const acceptRes = await runnerApi.post(
      `/api/runners/${runnerId}/dispatches/${dispatchId}/accept`,
    );
    expect(acceptRes.status()).toBe(200);
    const accepted = await acceptRes.json();
    const acceptedRunId = requiredText(field(field(accepted, "run"), "id"), "accepted run id");
    const acceptedSessionId = requiredText(
      field(field(accepted, "session"), "id"),
      "accepted session id",
    );
    const dispatchToken = requiredText(field(accepted, "dispatchToken"), "dispatch token");
    await recordSecret(dispatchToken);

    const issueInProgress = await (await admin.get(`/api/issues/${issueId}`)).json();
    expect(field(issueInProgress, "status")).toBe("in_progress");

    // 5. Repeated claim_issue and reacquire_issue by the same live run over HTTP /mcp
    // (using the agent's API key) return the exact same active session.
    const liveMcp = await connectMcp(runnerAgent.secret);
    try {
      const repeatClaim = await callMcp(liveMcp, "claim_issue", {
        issueId,
        runId: acceptedRunId,
      });
      expect(repeatClaim.isError, repeatClaim.raw).toBe(false);
      expect(field(field(repeatClaim.data, "session"), "id")).toBe(acceptedSessionId);

      const repeatReacquire = await callMcp(liveMcp, "reacquire_issue", {
        issueId,
        runId: acceptedRunId,
      });
      expect(repeatReacquire.isError, repeatReacquire.raw).toBe(false);
      expect(field(field(repeatReacquire.data, "session"), "id")).toBe(acceptedSessionId);
    } finally {
      await liveMcp.close();
    }

    // 6. Reconnect without activeAttempts marks the dispatch uncertain; competing
    // REST and HTTP /mcp claims stay refused until explicit human resolution.
    const reconnectRes = await runnerApi.post(`/api/runners/${runnerId}/reconnect`, {
      data: { activeAttempts: [] },
    });
    expect(reconnectRes.status()).toBe(200);
    const resolutions = asArray(field(await reconnectRes.json(), "resolutions"));
    expect(resolutions.find((r) => field(r, "dispatchId") === dispatchId)).toMatchObject({
      state: "uncertain",
    });

    const uncertainMcpClaim = await callMcp(compMcp, "claim_issue", { issueId, runId: compRunId });
    expect(uncertainMcpClaim.isError).toBe(true);
    expect(uncertainMcpClaim.raw).toContain("issue_claimed");

    const resolvedRes = await admin.post(`/api/runners/dispatches/${dispatchId}/resolve`, {
      data: { outcome: "released" },
    });
    expect(resolvedRes.status()).toBe(200);

    // After explicit resolution, the issue returns to ready_work and can be claimed over /mcp.
    const readyAfterResolve = await callMcp(compMcp, "ready_work", { projectId });
    expect(readyAfterResolve.isError).toBe(false);
    expect(asArray(field(readyAfterResolve.data, "issues")).map((i) => field(i, "id"))).toContain(
      issueId,
    );

    const claimAfterResolve = await callMcp(compMcp, "claim_issue", { issueId, runId: compRunId });
    expect(claimAfterResolve.isError).toBe(false);

    // 7. Host revocation cancels a pending dispatch and releases that issue; a
    // separate Needs input issue stays hidden from ready work.
    const revHost = await enrollHost();
    const revRunnerId = await registerRunner(revHost.credential, {
      workspaceId,
      projectId,
      agentId: runnerAgent.agentId,
    });
    const needsIssueRes = await admin.post(`/api/projects/${projectId}/issues`, {
      data: { title: "Cancelled reservation" },
    });
    expect(needsIssueRes.status()).toBe(201);
    const needsIssueId = requiredText(field(await needsIssueRes.json(), "id"), "needs issue id");
    const revDispatchRes = await admin.post(`/api/issues/${needsIssueId}/dispatches`, {
      data: { runnerId: revRunnerId },
    });
    expect(revDispatchRes.status()).toBe(201);
    const revDispatchId = requiredText(field(await revDispatchRes.json(), "id"), "rev dispatch id");

    const askMcp = await connectMcp(competitor.secret);
    try {
      const qIssueRes = await admin.post(`/api/projects/${projectId}/issues`, {
        data: { title: "Needs input via question" },
      });
      expect(qIssueRes.status()).toBe(201);
      const qIssueId = requiredText(field(await qIssueRes.json(), "id"), "q issue id");
      const qRunId = await newRun(askMcp);
      const qClaim = await callMcp(askMcp, "claim_issue", { issueId: qIssueId, runId: qRunId });
      expect(qClaim.isError).toBe(false);
      const askRes = await compRest.post("/api/questions", {
        data: {
          issueId: qIssueId,
          runId: qRunId,
          question: "Need confirmation?",
          proposedFallback: "keep waiting",
        },
      });
      expect(askRes.status()).toBe(201);

      const pendingReady = await callMcp(compMcp, "ready_work", { projectId });
      const pendingReadyIds = asArray(field(pendingReady.data, "issues")).map((i) =>
        field(i, "id"),
      );
      expect(pendingReadyIds).not.toContain(needsIssueId);
      expect(pendingReadyIds).not.toContain(qIssueId);

      const revokeRes = await admin.post(`/api/runner-hosts/${revHost.hostId}/revoke`);
      expect(revokeRes.status()).toBe(200);
      const revDispatchAfter = await (
        await admin.get(`/api/runners/dispatches/${revDispatchId}`)
      ).json();
      expect(field(revDispatchAfter, "state")).toBe("ended");

      // Cancellation releases the reserved issue, while Needs input keeps the
      // other issue out of ready work.
      const qReady = await callMcp(compMcp, "ready_work", { projectId });
      const readyIds = asArray(field(qReady.data, "issues")).map((i) => field(i, "id"));
      expect(readyIds).not.toContain(qIssueId);
      expect(readyIds).toContain(needsIssueId);
    } finally {
      await askMcp.close();
    }
  } finally {
    await compMcp.close();
    await runnerApi.dispose();
    await compRest.dispose();
    await runnerRest.dispose();
  }
});
