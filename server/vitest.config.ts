import { defineConfig } from 'vitest/config';

/**
 * Test suite for the junction system (added during the safety audit).
 * Vitest was chosen because the project had no test framework: it is a
 * lightweight TypeScript-native runner with deterministic fake timers and
 * module mocking, both of which the runtime tests need (controller ACK
 * races and Prisma failure injection) without adding a transpile step —
 * it reuses the project's existing TypeScript sources directly.
 */
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
  },
});
