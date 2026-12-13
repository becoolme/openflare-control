import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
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
      // vitest 4's v8 coverage counts unloaded files and maps branches through
      // the AST, so the same suite measures about 4 points lower on branches
      // than under vitest 3 (81.7 -> 77.95). Raising it back to 80 is tracked
      // separately.
      thresholds: { statements: 80, branches: 76, functions: 80, lines: 80 },
    },
  },
})
