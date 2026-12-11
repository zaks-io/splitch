import type { QueryClient } from "@tanstack/react-query";

export interface ControlPanelRouterContext {
  readonly queryClient: QueryClient;
}
