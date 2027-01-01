# Contributing

```sh
pnpm install
pnpm --filter openflare-control build
pnpm --filter openflare-control test        # pure unit tests, no database
pnpm --filter openflare-plane typecheck
DATABASE_URL=postgresql://.../openflare_plane_test pnpm --filter openflare-plane test
# without DATABASE_URL most of the plane suite silently skips (16+ files
# gate `describe` on it) — a green local run without it proves little.
pnpm lint && pnpm format:check
pnpm check:scripts-types                  # also part of pnpm typecheck
OPENFLARE_DIR=../openflare node scripts/of-k8s-check.mjs --template deploy/k8s/overlays/example
```

Requirements for a change:

- **Tests.** Pure logic gets a unit test under `packages/control/test/`. Store
  semantics get a case in `packages/control/src/storeConformance.ts` so both
  the Prisma and the Postgres implementations are held to the same contract.
  The reference plane's HTTP surface gets a route test in `apps/plane/src`.
  New console mutation surfaces ship with a real-backend browser test in
  `apps/console/test/e2e.*.browser.test.ts` that drives the primary mutation
  through the UI and asserts the user-visible effect; mock-only UI tests do
  not substitute for that coverage.
- **Formatting and lint.** `pnpm lint` and `pnpm format:check` must pass.
  `pnpm install` sets up a husky pre-commit hook that runs eslint `--fix` and
  Prettier on staged files (lint-staged), so most of this is fixed before CI.
  It then builds each workspace package with staged changes plus its
  dependents (`scripts/pre-commit-build.mjs`; typecheck where a package has no
  build), which catches template errors Prettier and typecheck miss. It checks
  the working tree, not just the staged content. Skip it once with
  `SKIP_BUILD_CHECK=1 git commit ...`.
- **Scripts type checking.** `scripts/**/*.{mjs,ts}` (excluding `scripts/test/`)
  are checked by `scripts/tsconfig.json` in `pnpm typecheck` and
  `pnpm check:scripts-types`. The first pass keeps `strict: true` but leaves
  `noImplicitAny`, `strictNullChecks` and `useUnknownInCatchVariables` off;
  tighten these flags incrementally as a follow-up instead of adding
  `@ts-nocheck` suppressions.
- **Portable boundary.** `packages/control/src` may import only `node:*`,
  `zod` and same-directory modules. `boundary.test.ts` enforces it; Prisma and
  platform path aliases belong outside.
- **Manifests.** Anything under `deploy/k8s` must render in template mode and
  must not contain real addresses, secrets or registry names:
  `pnpm run check:sanitized` fails on private host addresses, cell tokens,
  private keys or product-brand references in `deploy/`, and on internal
  verification host names or agent working notes anywhere in the public tree.

Security issues: see [SECURITY.md](SECURITY.md); do not open a public issue.
