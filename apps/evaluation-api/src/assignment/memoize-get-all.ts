import type { AssignmentStore } from "./assignment-store";

/**
 * One Assignment Store getAll per evaluate-all request. evaluatePath calls
 * getAll once per experiment-backed Flag; memoizing by identity collapses that
 * to the single read the evaluate-all spec requires.
 */
export function memoizeGetAll(
  store: AssignmentStore,
  experimentIds: readonly string[],
): AssignmentStore {
  let cached: {
    key: string;
    value: ReturnType<AssignmentStore["getAll"]>;
  } | null = null;
  // Bulk resolves one Entity. Reuse the authoritative read across its Flags as well.
  const readWinners = store.getWinners?.bind(store);
  const winners = new Map<boolean, ReturnType<NonNullable<AssignmentStore["getWinners"]>>>();
  return {
    getWinners:
      readWinners &&
      ((input) => {
        const retainedOnly = input.retainedEpochsOnly === true;
        let pending = winners.get(retainedOnly);
        if (!pending) {
          pending = readWinners({ ...input, experimentIds });
          winners.set(retainedOnly, pending);
        }
        return pending;
      }),
    getAll(input) {
      const key = `${input.appId}\0${input.idType}\0${input.targetingKey}\0${input.identityVersion ?? ""}`;
      if (cached?.key === key) return cached.value;
      const value = store.getAll(input);
      cached = { key, value };
      return value;
    },
    put(input) {
      return store.put(input);
    },
    putHashed(input) {
      return store.putHashed(input);
    },
  };
}
