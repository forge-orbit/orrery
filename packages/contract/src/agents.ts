import { z } from "zod";
import { ProjectAccessLevel } from "./projects.ts";
import { Timestamp } from "./common.ts";
import { DispatchScope } from "./runners.ts";
import { DispatchCredentialRole, WorkSessionPurpose } from "./sessions.ts";








export const AgentKeyValidity = z
  .enum(["7", "14", "30", "60", "90", "never"])
  .meta({ id: "AgentKeyValidity" });
export type AgentKeyValidity = z.infer<typeof AgentKeyValidity>;




export const AgentKeyEventType = z
  .enum(["agent_key_created", "agent_key_revoked", "agent_key_rotated"])
  .meta({ id: "AgentKeyEventType" });
export type AgentKeyEventType = z.infer<typeof AgentKeyEventType>;

export const Agent = z
  .object({
    id: z.string(),
    humanId: z.string(),
    name: z.string(),
    createdAt: Timestamp,
  })
  .meta({ id: "Agent" });
export type Agent = z.infer<typeof Agent>;

export const AgentsResponse = z.object({ agents: z.array(Agent) }).meta({ id: "AgentsResponse" });
export type AgentsResponse = z.infer<typeof AgentsResponse>;

export const CreateAgentRequest = z
  .object({ name: z.string().trim().min(1).max(120) })
  .meta({ id: "CreateAgentRequest" });
export type CreateAgentRequest = z.infer<typeof CreateAgentRequest>;

export const UpdateAgentRequest = z
  .object({ name: z.string().trim().min(1).max(120) })
  .meta({ id: "UpdateAgentRequest" });
export type UpdateAgentRequest = z.infer<typeof UpdateAgentRequest>;



export const AgentKeyProject = z
  .object({ projectId: z.string(), projectName: z.string(), level: ProjectAccessLevel })
  .meta({ id: "AgentKeyProject" });
export type AgentKeyProject = z.infer<typeof AgentKeyProject>;

export const AgentKey = z
  .object({
    id: z.string(),
    agentId: z.string(),
    agentName: z.string(),
    agentDeleted: z.boolean().optional(),
    workspaceId: z.string(),
    createdByHumanId: z.string(),
    validity: AgentKeyValidity,
    keyHint: z.string().nullable(),
    createdAt: Timestamp,
    expiresAt: Timestamp.nullable(),
    revokedAt: Timestamp.nullable(),
    revokedByHumanId: z.string().nullable(),
    
    
    replacesKeyId: z.string().nullable(),
    projects: z.array(AgentKeyProject),
  })
  .meta({ id: "AgentKey" });
export type AgentKey = z.infer<typeof AgentKey>;

export const AgentKeysResponse = z
  .object({ keys: z.array(AgentKey) })
  .meta({ id: "AgentKeysResponse" });
export type AgentKeysResponse = z.infer<typeof AgentKeysResponse>;

export const AgentKeyRequestTransport = z
  .enum(["mcp", "rest"])
  .meta({ id: "AgentKeyRequestTransport" });
export type AgentKeyRequestTransport = z.infer<typeof AgentKeyRequestTransport>;

export const AgentKeyRequestKind = z
  .enum(["read", "write"])
  .meta({ id: "AgentKeyRequestKind" });
export type AgentKeyRequestKind = z.infer<typeof AgentKeyRequestKind>;

export const AgentKeyRequestFilter = z
  .enum(["all", "errors", "writes"])
  .meta({ id: "AgentKeyRequestFilter" });
export type AgentKeyRequestFilter = z.infer<typeof AgentKeyRequestFilter>;

export const AgentKeyRequest = z
  .object({
    id: z.string(),
    keyId: z.string(),
    agentId: z.string(),
    workspaceId: z.string(),
    transport: AgentKeyRequestTransport,
    operation: z.string(),
    kind: AgentKeyRequestKind,
    statusCode: z.int().min(100).max(599),
    errorCode: z.string().nullable(),
    durationMs: z.int().nonnegative(),
    createdAt: Timestamp,
  })
  .meta({ id: "AgentKeyRequest" });
export type AgentKeyRequest = z.infer<typeof AgentKeyRequest>;

export const LaneQuota = z
  .object({
    limit: z.int().positive(),
    remaining: z.int().nonnegative(),
    /** Unix epoch seconds when the current 60-second window resets. */
    resetAt: z.int().nonnegative(),
    throttledLastHour: z.boolean(),
  })
  .meta({ id: "LaneQuota" });
export type LaneQuota = z.infer<typeof LaneQuota>;

export const AgentKeyQuota = z
  .object({ general: LaneQuota, sessionSafety: LaneQuota })
  .meta({ id: "AgentKeyQuota" });
export type AgentKeyQuota = z.infer<typeof AgentKeyQuota>;

export const AgentKeyRequestsResponse = z
  .object({
    quota: AgentKeyQuota,
    requests: z.array(AgentKeyRequest),
    nextCursor: z.string().nullable(),
  })
  .meta({ id: "AgentKeyRequestsResponse" });
export type AgentKeyRequestsResponse = z.infer<typeof AgentKeyRequestsResponse>;

export const ListAgentKeyRequestsQuery = z
  .object({
    filter: AgentKeyRequestFilter.default("all"),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    before: z.string().max(500).optional(),
  })
  .meta({ id: "ListAgentKeyRequestsQuery" });
export type ListAgentKeyRequestsQuery = z.infer<typeof ListAgentKeyRequestsQuery>;



export const AgentKeyGrant = z
  .object({ projectId: z.string(), level: ProjectAccessLevel })
  .meta({ id: "AgentKeyGrant" });
export type AgentKeyGrant = z.infer<typeof AgentKeyGrant>;

export const AgentKeyGrants = z
  .array(AgentKeyGrant)
  .refine(
    (grants) => new Set(grants.map((grant) => grant.projectId)).size === grants.length,
    "Grant each project at most once.",
  );
export type AgentKeyGrants = z.infer<typeof AgentKeyGrants>;

export const CreateAgentKeyRequest = z
  .object({
    agentId: z.string().min(1),
    workspaceId: z.string().min(1),
    
    
    validity: AgentKeyValidity.default("90"),
    projects: AgentKeyGrants,
  })
  .meta({ id: "CreateAgentKeyRequest" });
export type CreateAgentKeyRequest = z.infer<typeof CreateAgentKeyRequest>;





export const RotateAgentKeyRequest = z
  .object({
    validity: AgentKeyValidity.optional(),
    projects: AgentKeyGrants.optional(),
  })
  .meta({ id: "RotateAgentKeyRequest" });
export type RotateAgentKeyRequest = z.infer<typeof RotateAgentKeyRequest>;




export const CreateAgentKeyResponse = z
  .object({ key: AgentKey, secret: z.string() })
  .meta({ id: "CreateAgentKeyResponse" });
export type CreateAgentKeyResponse = z.infer<typeof CreateAgentKeyResponse>;





export const AgentIdentity = z
  .object({
    agentId: z.string(),
    name: z.string(),
    humanId: z.string(),
    keyId: z.string(),
    workspaceId: z.string(),
    validity: AgentKeyValidity,
    projects: z.array(AgentKeyProject),
    /** Present only for `orr_dt_...` credentials; absent for API keys. */
    dispatchScope: DispatchScope.optional(),
    /**
     * The purpose of the Dispatch a credential is bound to. Absent on API
     * keys and older servers, where implementation is the only behavior.
     */
    dispatchPurpose: WorkSessionPurpose.optional(),
    /** Which half of a Dispatch's authority this credential carries (#408). */
    dispatchRole: DispatchCredentialRole.optional(),
  })
  .meta({ id: "AgentIdentity" });
export type AgentIdentity = z.infer<typeof AgentIdentity>;

export const AgentIdentityQuery = z
  .object({
    workspaceId: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
  })
  .meta({ id: "AgentIdentityQuery" });
export type AgentIdentityQuery = z.infer<typeof AgentIdentityQuery>;
