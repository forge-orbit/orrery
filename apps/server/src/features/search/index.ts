import type { Feature } from "../../platform/feature.ts";
import type { SessionReader } from "../accounts/index.ts";
import { createSearchRest, routes } from "./rest.ts";
import { createSearchService, type SearchDeps, type SearchService } from "./service.ts";

export { routes as searchRoutes };
export { SearchError } from "./service.ts";
export type { SearchErrorKind, SearchService } from "./service.ts";

export type SearchFeatureDeps = SearchDeps & { sessionReader: SessionReader };

export interface SearchFeature extends Feature {
  service: SearchService;
}

export function createSearchFeature(deps: SearchFeatureDeps): SearchFeature {
  const service = createSearchService({
    db: deps.db,
    projectAccessCeiling: deps.projectAccessCeiling,
    projectAccessAtLeast: deps.projectAccessAtLeast,
  });
  return {
    name: "search",
    rest: createSearchRest(service, deps.sessionReader),
    service,
  };
}
