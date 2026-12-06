import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TINYBIRD_API_URL: "https://tinybird-attention.test",
          TINYBIRD_READ_TOKEN: "test-read-token",
          TINYBIRD_DELETE_TOKEN: "test-delete-token",
        },
      },
    }),
  ],
  test: {
    name: "workers",
    include: ["test/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
