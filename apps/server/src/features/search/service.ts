import {
  ProjectAccessLevel,
  WorkspaceKind,
  type WorkspaceSearchAgent,
  type WorkspaceSearchIssue,
  type WorkspaceSearchKnowledgeEntry,
  type WorkspaceSearchProject,
  type WorkspaceSearchQuery,
  type WorkspaceSearchResponse,
} from "@orrery/contract";
import { and, asc, desc, eq, exists, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { DbTransaction } from "../../platform/db.ts";
import {
  agentApiKeys,
  agents,
  humans,
  issues,
  knowledgeEntries,
  projects,
  workspaceMemberships,
  workspaces,
} from "../../db/schema.ts";
import type { SessionAccount } from "../accounts/index.ts";

export type SearchErrorKind = "not_signed_in" | "workspace_not_found";

const messages: Record<SearchErrorKind, string> = {
  not_signed_in: "Not signed in.",
  workspace_not_found: "This workspace does not exist.",
};

export class SearchError extends Error {
  readonly kind: SearchErrorKind;

  constructor(kind: SearchErrorKind) {
    super(messages[kind]);
    this.name = "SearchError";
    this.kind = kind;
  }
}

export type SearchProjectAccessCeiling = (
  tx: DbTransaction,
  workspaceId: string,
  humanId: string,
  projectIds: readonly string[],
) => Promise<Map<string, ProjectAccessLevel | null>>;

export type SearchProjectAccessAtLeast = (
  actual: ProjectAccessLevel,
  required: ProjectAccessLevel,
) => boolean;

export interface SearchDeps {
  db: PostgresJsDatabase;
  projectAccessCeiling: SearchProjectAccessCeiling;
  projectAccessAtLeast: SearchProjectAccessAtLeast;
}

export interface SearchService {
  search(
    actor: SessionAccount | null,
    workspaceId: string,
    query: WorkspaceSearchQuery,
  ): Promise<WorkspaceSearchResponse>;
}

type WorkspaceFacts = {
  kind: WorkspaceKind;
  personalOwnerHumanId: string | null;
};

async function requireWorkspace(
  tx: DbTransaction,
  workspaceId: string,
  humanId: string,
): Promise<WorkspaceFacts> {
  const [row] = await tx
    .select({
      kind: workspaces.kind,
      personalOwnerHumanId: workspaces.personalOwnerHumanId,
      membershipId: workspaceMemberships.id,
    })
    .from(workspaces)
    .leftJoin(
      workspaceMemberships,
      and(
        eq(workspaceMemberships.workspaceId, workspaces.id),
        eq(workspaceMemberships.humanId, humanId),
        isNull(workspaceMemberships.suspendedAt),
      ),
    )
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (row === undefined) throw new SearchError("workspace_not_found");

  const allowed =
    row.kind === WorkspaceKind.enum.personal
      ? row.personalOwnerHumanId === humanId
      : row.membershipId !== null;
  if (!allowed) throw new SearchError("workspace_not_found");

  return { kind: row.kind, personalOwnerHumanId: row.personalOwnerHumanId };
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");
const containsPattern = (value: string) => `%${escapeLike(value)}%`;
const prefixPattern = (value: string) => `${escapeLike(value)}%`;

export function createSearchService(deps: SearchDeps): SearchService {
  return {
    async search(actor, workspaceId, query) {
      if (actor === null) throw new SearchError("not_signed_in");
      const humanId = actor.humanId;
      const q = query.q.trim();
      const limit = query.limit;

      return deps.db.transaction(
        async (tx) => {
          const workspace = await requireWorkspace(tx, workspaceId, humanId);

          const candidateProjects = await tx
            .select({ id: projects.id })
            .from(projects)
            .where(and(eq(projects.workspaceId, workspaceId), isNull(projects.deletedAt)));

          const readableProjects = new Map<string, ProjectAccessLevel>();
          if (candidateProjects.length > 0) {
            const ceiling = await deps.projectAccessCeiling(
              tx,
              workspaceId,
              humanId,
              candidateProjects.map((project) => project.id),
            );
            for (const project of candidateProjects) {
              const level = ceiling.get(project.id) ?? null;
              if (
                level !== null &&
                deps.projectAccessAtLeast(level, ProjectAccessLevel.enum.read)
              ) {
                readableProjects.set(project.id, level);
              }
            }
          }

          const readableIds = [...readableProjects.keys()];
          const contains = containsPattern(q);
          const prefix = prefixPattern(q);

          const projectResults: WorkspaceSearchProject[] = [];
          let issueResults: WorkspaceSearchIssue[] = [];
          let knowledgeResults: WorkspaceSearchKnowledgeEntry[] = [];

          if (readableIds.length > 0) {
            const projectRank = sql`case
            when lower(${projects.name}) = lower(${q}) or upper(${projects.key}) = upper(${q}) then 0
            when ${projects.name} ilike ${prefix} escape '\\' or ${projects.key} ilike ${prefix} escape '\\' then 1
            else 2
          end`;
            const projectRows = await tx
              .select({
                id: projects.id,
                workspaceId: projects.workspaceId,
                name: projects.name,
                key: projects.key,
                description: projects.description,
              })
              .from(projects)
              .where(
                and(
                  inArray(projects.id, readableIds),
                  eq(projects.workspaceId, workspaceId),
                  isNull(projects.deletedAt),
                  or(
                    sql`${projects.name} ilike ${contains} escape '\\'`,
                    sql`${projects.key} ilike ${contains} escape '\\'`,
                    sql`${projects.description} ilike ${contains} escape '\\'`,
                  ),
                ),
              )
              .orderBy(projectRank, asc(projects.name), asc(projects.id))
              .limit(limit);

            for (const row of projectRows) {
              const accessLevel = readableProjects.get(row.id);
              if (accessLevel === undefined) continue;
              projectResults.push({
                id: row.id,
                workspaceId: row.workspaceId,
                name: row.name,
                key: row.key,
                description: row.description,
                accessLevel,
              });
            }

            const identifier = sql`(${projects.key} || '-' || ${issues.number}::text)`;
            const issueRank = sql`case
            when lower(${identifier}) = lower(${q}) then 0
            when ${identifier} ilike ${prefix} escape '\\' then 1
            when ${issues.title} ilike ${prefix} escape '\\' then 2
            else 3
          end`;
            const issueRows = await tx
              .select({
                id: issues.id,
                projectId: issues.projectId,
                projectKey: projects.key,
                projectName: projects.name,
                number: issues.number,
                title: issues.title,
                status: issues.status,
                priority: issues.priority,
                updatedAt: issues.updatedAt,
              })
              .from(issues)
              .innerJoin(projects, eq(projects.id, issues.projectId))
              .where(
                and(
                  inArray(issues.projectId, readableIds),
                  eq(projects.workspaceId, workspaceId),
                  isNull(projects.deletedAt),
                  isNull(issues.deletedAt),
                  or(
                    sql`${identifier} ilike ${contains} escape '\\'`,
                    sql`${issues.title} ilike ${contains} escape '\\'`,
                  ),
                ),
              )
              .orderBy(issueRank, desc(issues.updatedAt), asc(issues.id))
              .limit(limit);
            issueResults = issueRows.map((row) => ({
              id: row.id,
              projectId: row.projectId,
              projectKey: row.projectKey,
              projectName: row.projectName,
              number: row.number,
              identifier: `${row.projectKey}-${row.number}`,
              title: row.title,
              status: row.status,
              priority: row.priority,
              updatedAt: row.updatedAt.toISOString(),
            }));

            const tsQuery = sql`websearch_to_tsquery('english', ${q})`;
            const knowledgeScore = sql`(
            case
              when lower(${knowledgeEntries.title}) = lower(${q}) then 1000
              when ${knowledgeEntries.title} ilike ${prefix} escape '\\' then 100
              when ${knowledgeEntries.title} ilike ${contains} escape '\\' then 10
              else 0
            end
          ) + ts_rank(${knowledgeEntries.searchVector}, ${tsQuery})`;
            const knowledgeRows = await tx
              .select({
                id: knowledgeEntries.id,
                projectId: knowledgeEntries.projectId,
                projectKey: projects.key,
                projectName: projects.name,
                title: knowledgeEntries.title,
                body: knowledgeEntries.body,
                tags: knowledgeEntries.tags,
                createdAt: knowledgeEntries.createdAt,
                updatedAt: knowledgeEntries.updatedAt,
              })
              .from(knowledgeEntries)
              .innerJoin(projects, eq(projects.id, knowledgeEntries.projectId))
              .where(
                and(
                  inArray(knowledgeEntries.projectId, readableIds),
                  eq(projects.workspaceId, workspaceId),
                  isNull(projects.deletedAt),
                  isNull(knowledgeEntries.deletedAt),
                  or(
                    sql`${knowledgeEntries.title} ilike ${contains} escape '\\'`,
                    sql`${knowledgeEntries.searchVector} @@ ${tsQuery}`,
                  ),
                ),
              )
              .orderBy(
                desc(knowledgeScore),
                desc(knowledgeEntries.updatedAt),
                asc(knowledgeEntries.id),
              )
              .limit(limit);
            knowledgeResults = knowledgeRows.map((row) => ({
              id: row.id,
              projectId: row.projectId,
              projectKey: row.projectKey,
              projectName: row.projectName,
              title: row.title,
              body: row.body,
              tags: row.tags,
              createdAt: row.createdAt.toISOString(),
              updatedAt: row.updatedAt.toISOString(),
            }));
          }

          const ownerHasWorkspaceAccess =
            workspace.kind === WorkspaceKind.enum.personal
              ? eq(agents.humanId, humanId)
              : exists(
                  tx
                    .select({ id: workspaceMemberships.id })
                    .from(workspaceMemberships)
                    .where(
                      and(
                        eq(workspaceMemberships.workspaceId, workspaceId),
                        eq(workspaceMemberships.humanId, agents.humanId),
                        isNull(workspaceMemberships.suspendedAt),
                      ),
                    ),
                );
          const liveWorkspaceKey = exists(
            tx
              .select({ id: agentApiKeys.id })
              .from(agentApiKeys)
              .where(
                and(
                  eq(agentApiKeys.agentId, agents.id),
                  eq(agentApiKeys.workspaceId, workspaceId),
                  isNull(agentApiKeys.revokedAt),
                  or(
                    isNull(agentApiKeys.expiresAt),
                    gt(agentApiKeys.expiresAt, sql`statement_timestamp()`),
                  ),
                ),
              ),
          );
          const agentRank = sql`case
            when lower(${agents.name}) = lower(${q}) then 0
            when ${agents.name} ilike ${prefix} escape '\\' then 1
            else 2
          end`;
          const agentRows = await tx
            .select({ id: agents.id, humanId: agents.humanId, name: agents.name })
            .from(agents)
            .innerJoin(humans, eq(humans.id, agents.humanId))
            .where(
              and(
                isNull(agents.deletedAt),
                isNull(humans.deactivatedAt),
                ownerHasWorkspaceAccess,
                liveWorkspaceKey,
                sql`${agents.name} ilike ${contains} escape '\\'`,
              ),
            )
            .orderBy(agentRank, asc(agents.name), asc(agents.id))
            .limit(limit);
          const agentResults: WorkspaceSearchAgent[] = agentRows.map((row) => ({
            id: row.id,
            humanId: row.humanId,
            name: row.name,
          }));

          return {
            projects: projectResults,
            issues: issueResults,
            knowledge: knowledgeResults,
            agents: agentResults,
          };
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },
  };
}
