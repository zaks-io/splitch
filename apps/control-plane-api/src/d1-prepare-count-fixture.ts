/** Wraps a D1 binding so a test can count the statements a code path prepares. */
export function countD1Prepares(d1: D1Database) {
  let prepared = 0;
  return {
    d1: new Proxy(d1, {
      get(target, property) {
        if (property === "prepare") {
          return (query: string) => {
            prepared += 1;
            return target.prepare(query);
          };
        }
        // workerd's D1 methods read private fields, so they must run against the real binding.
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
    count: () => prepared,
    reset: () => {
      prepared = 0;
    },
  };
}
