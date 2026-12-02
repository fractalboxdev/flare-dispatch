import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "local-agentic",
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
