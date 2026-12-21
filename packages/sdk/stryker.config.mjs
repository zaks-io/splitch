import { strykerBase } from "../../stryker.base.mjs";

export default {
  ...strykerBase,
  mutate: ["src/**/*.ts", "!src/**/*.test.ts"],
  vitest: { configFile: "vitest.mutation.config.ts" },
};
