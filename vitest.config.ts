import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Core code must be deterministic; this guards against accidental
    // Date.now()/Math.random() leaks into test results.
    sequence: { shuffle: false },
  },
});
