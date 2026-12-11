import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["kg-source"] },
  ssr: { resolve: { conditions: ["kg-source"], externalConditions: ["kg-source"] } },
  test: {
    include: ["packages/*/test/**/*.test.ts", "eval/test/**/*.test.ts", "eval/test/**/*.test.ts"],
    exclude: ["**/node_modules/**"],
    testTimeout: 20_000,
  },
});
