import { ErrorCodeSchema } from "@splitch/contracts";
import { QueryClient } from "@tanstack/react-query";
import { createRouter, createSerializationAdapter } from "@tanstack/react-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { initControlPanelClientSentry } from "#lib/observability/panel-sentry-client";
import { SectionLoaderError } from "#lib/shared/loader-context";
import { routeTree } from "./routeTree.gen";

const QUERY_STALE_TIME_MS = 60_000;
const PRELOAD_STALE_TIME_MS = 30_000;

// TanStack's default Error plugin retains only the message. Send the public
// classification instead, never the Worker message, details or stack.
const sectionErrorAdapter = createSerializationAdapter({
  key: "SectionLoaderError",
  test: (value): value is SectionLoaderError => value instanceof SectionLoaderError,
  toSerializable: ({ code, status }) => ({
    code: ErrorCodeSchema.safeParse(code).data ?? "UNKNOWN",
    status,
  }),
  fromSerializable: ({ code, status }) =>
    new SectionLoaderError({ error: { code, message: "Section read failed" }, status }),
});

export async function getRouter() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: QUERY_STALE_TIME_MS,
      },
    },
  });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: "intent",
    defaultPreloadStaleTime: PRELOAD_STALE_TIME_MS,
    scrollRestoration: true,
  });

  router.options.serializationAdapters = [sectionErrorAdapter];
  setupRouterSsrQueryIntegration({ router, queryClient });
  await initControlPanelClientSentry(router);
  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: Awaited<ReturnType<typeof getRouter>>;
  }
}
