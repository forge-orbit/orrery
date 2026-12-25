import { z } from "zod";
import { Timestamp } from "./common.ts";
import {
  IssuePriority,
  IssueStatus,
  KnowledgeTags,
  ProjectAccessLevel,
  ProjectKey,
} from "./projects.ts";

export const WorkspaceSearchQuery = z
  .object({
    q: z.string().trim().min(1, "Enter a search query.").max(500),
    limit: z.coerce.number().int().min(1).max(50).default(10),
  })
  .meta({ id: "WorkspaceSearchQuery" });
export type WorkspaceSearchQuery = z.infer<typeof WorkspaceSearchQuery>;

export const WorkspaceSearchProject = z
  .object({
    id: z.string(),
    workspaceId: z.string(),
    name: z.string(),
    key: ProjectKey,
    description: z.string(),
    accessLevel: ProjectAccessLevel,
  })
  .meta({ id: "WorkspaceSearchProject" });
export type WorkspaceSearchProject = z.infer<typeof WorkspaceSearchProject>;

export const WorkspaceSearchIssue = z
  .object({
    id: z.string(),
    projectId: z.string(),
    projectKey: ProjectKey,
    projectName: z.string(),
    number: z.int().positive(),
    identifier: z.string(),
    title: z.string(),
    status: IssueStatus,
    priority: IssuePriority,
    updatedAt: Timestamp,
  })
  .meta({ id: "WorkspaceSearchIssue" });
export type WorkspaceSearchIssue = z.infer<typeof WorkspaceSearchIssue>;

export const WorkspaceSearchKnowledgeEntry = z
  .object({
    id: z.string(),
    projectId: z.string(),
    projectKey: ProjectKey,
    projectName: z.string(),
    title: z.string(),
    body: z.string(),
    tags: KnowledgeTags,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: "WorkspaceSearchKnowledgeEntry" });
export type WorkspaceSearchKnowledgeEntry = z.infer<typeof WorkspaceSearchKnowledgeEntry>;

export const WorkspaceSearchAgent = z
  .object({
    id: z.string(),
    humanId: z.string(),
    name: z.string(),
  })
  .meta({ id: "WorkspaceSearchAgent" });
export type WorkspaceSearchAgent = z.infer<typeof WorkspaceSearchAgent>;

export const WorkspaceSearchResponse = z
  .object({
    projects: z.array(WorkspaceSearchProject),
    issues: z.array(WorkspaceSearchIssue),
    knowledge: z.array(WorkspaceSearchKnowledgeEntry),
    agents: z.array(WorkspaceSearchAgent),
  })
  .meta({ id: "WorkspaceSearchResponse" });
export type WorkspaceSearchResponse = z.infer<typeof WorkspaceSearchResponse>;
