import { defineConfig } from 'vitest/config'
import { DatabaseSkipSummaryReporter } from './src/testing/databaseSkipReporter.js'

export default defineConfig({
  test: {
    environment: 'node',
    reporters: ['default', new DatabaseSkipSummaryReporter()],
    // Only the sources. CI builds dist/ (with compiled *.test.js) before this
    // runs, and vitest 4 no longer excludes dist/ by default; collecting both
    // would run every e2e file twice against the same database.
    include: ['src/**/*.test.ts'],
    // These tests share one Postgres database; keep them serial.
    fileParallelism: false,
    pool: 'forks',
    singleFork: true,
    testTimeout: 30_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/main.ts',
        'src/migrate.ts',
        'src/migrateHostnames.ts',
        'src/mfaBreakGlass.ts',
        'src/seed.ts',
        'src/maintain.ts',
        'src/openapi/cli.ts',
        'src/hello.ts',
        'src/hostChangeBackup.ts',
        'src/importAcmeJson.ts',
        'src/contractMatrix/discoverSurface.ts',
        'src/contractMatrix/replay.ts',
        'src/scale/seed.ts',
      ],
      reporter: ['text'],
      thresholds: { statements: 80, branches: 80, functions: 80, lines: 80 },
    },
  },
})
