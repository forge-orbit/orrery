import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { FeedbackBanner } from "./lib/FeedbackBanner.tsx";
import { PageFrame } from "./lib/PageFrame.tsx";
import { routeTree } from "./routeTree.gen.ts";

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 10_000 } },
});

export const router = createRouter({
  routeTree,
  context: { queryClient },

  defaultPreload: "intent",

  defaultPreloadStaleTime: 0,

  defaultErrorComponent: () => (
    <PageFrame width="detail">
      <FeedbackBanner
        status="error"
        title="Could not load this page"
        description="Check your connection and try reloading."
      />
    </PageFrame>
  ),
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
