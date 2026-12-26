import { defineConfig } from 'vitest/config';

// PGlite (dev/tests) is one shared session; test files running in parallel would interleave their transactions.
export default defineConfig({ test: { fileParallelism: false, coverage: { include: ['src/**/*.ts'], reporter: ['text'], thresholds: { lines: 90 } } } });
