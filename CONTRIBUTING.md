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

## Documentation site

`docs-site/` is the source of truth for <https://docs.openflare.app>. The
legacy `becoolme/openflare-docs` repository is retired: do not edit it for
documentation changes. Once the replacement deployment is live, its README
should point here and the repository should be archived as external cleanup.

For a documentation change, run the same strict build and content proof CI
uses. The `docs` CI job is a required merge check; it runs when `docs-site/`,
the checker, or the publishing workflow changes and is skipped for unrelated
pull requests.

```sh
pnpm --dir docs-site install --frozen-lockfile --ignore-workspace
DOCS_STRICT=1 pnpm --dir docs-site run build
node scripts/check-docs-site-deployment.mjs --root docs-site/dist
```

`.github/workflows/docs-site.yml` publishes the site after a push to `main`
that changes `docs-site/`, the content checker, or the workflow itself. The
`deploy` job needs the workflow's `build` job, downloads the exact artifact
that build produced, deploys it with the separately locked `wrangler` package in
`docs-site/deploy/`, and then reruns the content checker against the live site.
The deploy-only package exists so wrangler's `esbuild`/`workerd` dependency tree
cannot change the Astro build's peer resolution; update it deliberately with
`pnpm --dir docs-site/deploy add wrangler@<exact-version> --ignore-workspace`.
The deploy command intentionally omits wrangler's `--strict` mode because the
first automated deployment must replace remote state last written by the
retired repository or the dashboard. After cutover this workflow is the source
of truth and deliberately redeploys the reviewed configuration; do not edit the
Worker through the dashboard.

The Cloudflare credential boundary is external repository configuration:

1. In Cloudflare, disconnect the `openflare-docs` Worker from the legacy
   repository under **Settings → Builds**. Leaving the old Git integration
   connected lets a build of the retired repository overwrite the new
   deployment.
2. Create a GitHub environment named `docs-production`.
3. Restrict its deployment branches to the single branch `main`. Required
   reviewers are not needed for ordinary reviewed pushes; manual dispatch is
   already limited in the workflow to `admin`/`maintain` actors.
4. Store `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` as environment
   secrets, not repository secrets. Use an account API token scoped to the one
   Cloudflare account, with Workers Scripts Edit permission (shown as Write in
   Cloudflare's API permission lists and required both for script deployment
   and for attaching a Worker custom domain). Where Cloudflare offers
   resource-scoped Workers permissions, restrict that access to the existing
   `openflare-docs` Worker rather than every Worker in the account. Do not use
   the global API key.

Until those settings exist the deployment job fails closed without publishing.
This file describes the required external state; it is not evidence that the
settings have been applied.

Security issues: see [SECURITY.md](SECURITY.md); do not open a public issue.
