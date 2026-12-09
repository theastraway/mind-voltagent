import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The live smoke test calls the real MIND API; graph queries can take several seconds.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
