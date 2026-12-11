import { defineConfig } from "vitest/config";

// The end-to-end run builds mameko's Rust device programs on first use, so CI's `pnpm test` leaves it out (its files
// are `*.e2e.ts`, not `*.test.ts`) and `pnpm --filter @fractalboxdev/flare-dispatch-local-ci test:e2e` runs it.
export default defineConfig({
  test: {
    name: "local-ci-e2e",
    include: ["src/**/*.e2e.ts"],
    environment: "node",
    testTimeout: 1_800_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
