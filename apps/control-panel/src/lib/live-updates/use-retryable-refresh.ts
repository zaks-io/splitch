import { useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";

const RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000] as const;

export function useRetryableRefresh(scope: string, retryable: boolean): () => void {
  const router = useRouter();
  const [manualRefresh, setManualRefresh] = useState<{ scope: string; finished: Promise<void> }>();

  useEffect(() => {
    const pending = manualRefresh?.scope === scope ? manualRefresh.finished : undefined;
    return scheduleRetryableRefresh(retryable, () => router.invalidate({ sync: true }), pending);
  }, [scope, retryable, router, manualRefresh]);

  return () => setManualRefresh({ scope, finished: router.invalidate({ sync: true }) });
}

export function scheduleRetryableRefresh(
  retryable: boolean,
  refresh: () => Promise<void>,
  pending?: Promise<void>,
): (() => void) | undefined {
  if (!retryable) return;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let refreshing = pending !== undefined;
  let stopped = false;

  function schedule() {
    const delay = RETRY_DELAYS_MS[attempt];
    if (stopped || refreshing || delay === undefined || document.visibilityState === "hidden") {
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (document.visibilityState === "hidden") return;
      attempt += 1;
      refreshing = true;
      void refresh().then(afterRefresh, afterRefresh);
    }, delay);
  }

  function afterRefresh() {
    refreshing = false;
    schedule();
  }

  function onVisibilityChange() {
    clearTimeout(timer);
    timer = undefined;
    schedule();
  }

  document.addEventListener("visibilitychange", onVisibilityChange);
  if (pending) void pending.then(afterRefresh, afterRefresh);
  schedule();

  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
