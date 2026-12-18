import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // CLI tests spawn real tsx subprocesses (cold start ~2s on Windows), so
    // the default 5s per-test timeout flakes when several run in parallel.
    testTimeout: 30_000,
    // Core code must be deterministic; this guards against accidental
    // Date.now()/Math.random() leaks into test results.
    sequence: { shuffle: false },
  },
});
