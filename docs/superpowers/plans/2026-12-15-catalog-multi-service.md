# App Catalog Multi-Service Templates Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an app catalog template declare several services that one create request deploys and wires together, and ship plausible as a three-service template.

**Architecture:** The bundle gains an optional `stack` (mutually exclusive with `recipe`). The plane expands each service with the existing single-recipe kernel, sharing template-level tokens and a new `serviceHost` token, then deploys the bodies through a helper extracted from compose deploy (dependency order, all bodies validated first, reverse-order compensation). The single-service path keeps its exact request, response and expansion output.

**Tech Stack:** TypeScript, Hono, zod, vitest (plane); Nuxt 4 / Vue (console); contract JSON + generated OpenAPI.

**Spec:** `docs/superpowers/specs/2026-12-15-catalog-multi-service-design.zh-CN.md` (read it; section numbers below refer to it).

## Global Constraints

- `schemaVersion` stays `1`; a compatible template carries exactly one of `recipe` or `stack`; incompatible templates carry neither.
- Existing single-service bundles and `OPENFLARE_APP_CATALOG_FILE` files load and expand unchanged; `expandCatalogTemplate` output for a single-service template is byte-identical to today.
- Container names: primary = `input.name`; others = `${name}-${key}`; must be a valid container name (DNS label ≤ 63) or 400 naming the service.
- Every service body carries explicit `project` and `environment` (default project = `input.name`, environment = `production`).
- Entries whose value contains a template-level `stack.tokens` token or a `serviceHost` token are not overridable (400), are `editable: false` in detail, read-only in console.
- Sensitive tokens may only appear in `secrets` entries (new loader rule, applies to single-service templates too).
- Error codes: `OF_TEMPLATE_NAME_CONFLICT` (409), `OF_TEMPLATE_DEPLOY_PARTIAL` (500).
- `template_id`: primary `catalog:<id>`, others `catalog:<id>:<key>`; `template_major` = catalog source revision.
- Console copy goes through `locales/en.ts` + `zh-CN.ts`; `scripts/check-no-cjk.py` must pass.
- Commits: no Co-Authored-By / generated-with trailers.

## Review Focus

1. A shared password referenced by db `POSTGRES_PASSWORD` and web `DATABASE_URL` must be the same value in both bodies, and `generatedSecrets` must not leak it into errors/logs → Task 2 test `shares one generated value across services`.
2. Third service fails to create → first two deleted, same request retried succeeds → Task 3 e2e `compensates earlier services when a later one fails`.
3. Long name (e.g. 60 chars) makes `${name}-events-db` exceed 63 → 400 before anything is created → Task 2 test `rejects a name that overflows a service container name`.
4. An existing container named `myplausible-db` → 409 `OF_TEMPLATE_NAME_CONFLICT`, nothing created → Task 3 e2e.
5. Old console/client posting a multi-service template with top-level `templateInput.values` → clear 400, not silent ignore → Task 2 test `rejects top-level values for a stack template`.

---

### Task 1: Bundle schema and loader validation

**Files:**

- Modify: `apps/plane/src/appCatalog.ts` (schemas ~93-215, loader checks ~260-275)
- Create: `apps/plane/test-fixtures/app-catalog-stack.v1.json` (a small 2-service stack: `db` + primary `web`, one shared password token, one `serviceHost` token)
- Test: `apps/plane/src/appCatalog.stack.unit.test.ts`

**Interfaces:**

- Produces: template field `stack: { tokens: CatalogToken[]; services: { key: string; primary?: boolean; dependsOn: string[]; recipe: Recipe }[] }`; token helper `'serviceHost'` with field `service: string`; `export type CatalogStackService`; `export function catalogStackOf(template: CatalogTemplate): CatalogStack | null`.

- [ ] **Step 1: Write failing tests** (load via `OPENFLARE_APP_CATALOG_FILE` + `resetCatalogCacheForTests()`, mutating a copy of the fixture per case):
  - `loads a stack template` → `catalogStackOf(t)!.services.map(s => s.key)` equals `['db','web']`.
  - `rejects recipe and stack together`, `rejects zero or two primaries`, `rejects an unknown dependsOn key`, `rejects a dependsOn cycle`, `rejects duplicate service keys`, `rejects a token name used at both stack and service level`, `rejects serviceHost naming an unknown service`, `rejects features.multiService/serviceCount mismatch` → each makes `listCatalogTemplates()` throw.
  - `rejects a sensitive token outside secrets` (both stack and single-service recipe) → throws.
  - `still loads the bundled catalog` → bundled default loads with 14 templates (fix any bundled/fixture entry that violates the sensitive-token rule).
- [ ] **Step 2: Run** `pnpm --filter openflare-plane exec vitest run src/appCatalog.stack.unit.test.ts` → FAIL.
- [ ] **Step 3: Implement** schemas and loader checks in `appCatalog.ts`. Service keys use the container-name DNS label regex; cycle check is a DFS over `dependsOn`.
- [ ] **Step 4: Run** the new test file plus `src/appCatalog.unit.test.ts src/appCatalog.bundled.unit.test.ts` → PASS.
- [ ] **Step 5: Commit** `feat(plane): accept multi-service stacks in the app catalog bundle`.

### Task 2: Stack expansion

**Files:**

- Modify: `apps/plane/src/appCatalog.ts` (`createFromCatalogTemplateInput` ~36-91, `expandCatalogTemplate` ~594-811)
- Test: `apps/plane/src/appCatalog.stack.unit.test.ts`

**Interfaces:**

- Consumes: Task 1 schema.
- Produces:
  - Input: `templateInput.services?: Record<serviceKey, { values?: templateValues; volumes?: volumeSizes }>`; `domains[].service?: string` (defaults to primary).
  - `generatedSecrets` items gain optional `service?: string` (only set for stacks).
  - `export interface ExpandedCatalogService { key: string; primary: boolean; dependsOn: readonly string[]; expanded: ExpandedCatalogTemplate }`
  - `export interface ExpandedCatalogStack { templateId: string; major: string; services: readonly ExpandedCatalogService[] /* dependency order, stable by key */; generatedSecrets: readonly { service: string; name: string; value: string }[] }`
  - `export function isCatalogStack(id: string): boolean`
  - `export function catalogServiceContainerName(name: string, key: string, primary: boolean): string`
  - `export function expandCatalogStack(input: CreateFromCatalogTemplateInput, options: { managedHostnameFor?: (containerName: string, portName: string, index: number, total: number) => string | null; canonicalHostname?: (h: string) => string }): ExpandedCatalogStack`
  - `expandCatalogTemplate` signature unchanged; throws 400 when called with a stack id.

- [ ] **Step 1: Write failing tests:**
  - `single-service expansion is unchanged` → snapshot of `expandCatalogTemplate` for two bundled templates with randomness stubbed (`vi.mock('node:crypto')` or inject) equals the pre-change snapshot captured in this step before editing.
  - `names services` → bodies named `myapp-db`, `myapp`; `template_id`s `catalog:demo:db`, `catalog:demo`.
  - `orders services by dependsOn` → `services.map(s=>s.key)` = `['db','web']`.
  - `shares one generated value across services` → the password in db `POSTGRES_PASSWORD` secret equals the one embedded in web `DATABASE_URL`.
  - `substitutes serviceHost` → web env contains `myapp-db.internal`.
  - `sets project and environment on every body` → all bodies `project === 'myapp'`, `environment === 'production'`; explicit input values propagate.
  - `rejects a name that overflows a service container name` → 60-char name → 400 mentioning `db`.
  - `rejects top-level values for a stack template`, `rejects services for a single-service template`, `rejects an unknown service key in services`.
  - `refuses to override a shared-token entry` → `services.web.values.DATABASE_URL` → 400; same for db `POSTGRES_PASSWORD`.
  - `routes domains to the named service` → `domains: [{hostname:'stats.example.com', portName:'http'}]` lands on web; `service:'db'` with no domainRequests → 400.
  - `labels generated secrets with their service` → every item has `service`.
- [ ] **Step 2: Run** the test file → FAIL.
- [ ] **Step 3: Implement.** Extract the per-recipe body of `expandCatalogTemplate` into an internal `expandRecipe(recipe, ctx)` where `ctx` carries name, project/environment, per-service overrides, a pre-seeded `replacements` map (stack tokens + serviceHost values) and locked keys. Generate stack tokens once (reusing `generateTokenValue`, `assertJwtSecretIsGenerated`) before the per-service loop. The single-service path calls `expandRecipe` with an empty seed and must keep its output identical.
- [ ] **Step 4: Run** test file + existing catalog unit tests → PASS.
- [ ] **Step 5: Commit** `feat(plane): expand multi-service catalog stacks`.

### Task 3: Shared deploy helper and stack create route

**Files:**

- Create: `apps/plane/src/dependencyOrder.ts`, `apps/plane/src/dependencyOrder.unit.test.ts`
- Modify: `apps/plane/src/composeImport.ts` (`orderServices` ~1921 delegates to the new helper), `apps/plane/src/admin/standaloneContainers.ts` (catalog branch ~2637-2665, compose deploy ~2809-2900, `createStandaloneContainer` ~2085 so `template_id` comes from the per-service expansion)
- Test: `apps/plane/src/standaloneContainers.e2e.test.ts` (catalog section ~2804), fixture from Task 1

**Interfaces:**

- Consumes: Task 2 `expandCatalogStack`, `isCatalogStack`.
- Produces:
  - `export function orderByDependencies<T>(items: readonly T[], keyOf: (t: T) => string, depsOf: (t: T) => readonly string[]): T[]` (stable: ties by input order).
  - Inside `registerStandaloneContainers`: `async function deployContainerSet(c, cell, team, planned: { name: string; body: CreateContainerInput; template: ExpandedCatalogTemplate | null }[], label: string, partialCode: string): Promise<{ name: string; result: Awaited<ReturnType<typeof createStandaloneContainer>> }[]>` — creates in order, compensates in reverse with `deleteStandaloneContainer(c, {cell, team, name}, true)`, throws 500 `partialCode` if compensation fails.
  - Stack create response: primary's single-service fields at top level, plus `services: { key, name, container, deployment, revision }[]`; `generatedSecrets` = stack-level list with `service`.

- [ ] **Step 1: Write failing tests:**
  - unit `orderByDependencies orders and stays stable`.
  - e2e `creates every service of a stack template` → 201, three containers in one project/environment, `services.length` matches, top-level `container.name === name`.
  - e2e `compensates earlier services when a later one fails` → force the last service to fail (e.g. fixture image that `resolveImage` rejects), expect error, zero containers left, then a corrected retry with the same name → 201.
  - e2e `rejects a stack whose service name already exists` → pre-create `myapp-db`; expect 409 `OF_TEMPLATE_NAME_CONFLICT`, no new containers.
  - e2e existing compose deploy tests still pass (regression).
- [ ] **Step 2: Run** `pnpm --filter openflare-plane exec vitest run src/dependencyOrder.unit.test.ts src/standaloneContainers.e2e.test.ts` → new tests FAIL.
- [ ] **Step 3: Implement.** Conflict check reuses `existingComposeTargets` + `workerNamesInUse` across all names before any create; every body goes through `parse(createContainerInput, ...)` before the first create; managed hostnames via `catalogManagedHostname(deps, containerName, ...)`. Compose deploy switches to `deployContainerSet` with `OF_COMPOSE_DEPLOY_PARTIAL`.
- [ ] **Step 4: Run** the same command → PASS.
- [ ] **Step 5: Commit** `feat(plane): deploy multi-service catalog stacks with compensation`.

### Task 4: Catalog list/detail API and contract

**Files:**

- Modify: `apps/plane/src/appCatalog.ts` (`catalogTemplateSummary` ~330, `catalogTemplateDetail` ~384), `apps/plane/src/openapi/registry.ts` (~3939-4030), `contract/definitions/app-catalog.v1.json`
- Regenerate: `docs/openapi.json`, `apps/console/app/types/generated/plane-openapi*.v1.ts`, contract generated files
- Test: `apps/plane/src/appCatalog.stack.unit.test.ts`, `apps/plane/src/standaloneContainers.e2e.test.ts`

**Interfaces:**

- Produces: summary `available` = every service deployable (tcp check over all services' ports); detail for stacks: `stack: { services: { key, primary, dependsOn, recipe: <same shape as today's detail recipe> }[] }`, no top-level `recipe`; setting `editable` is false for domain-backed **or** shared-token/serviceHost-backed values.

- [ ] **Step 1: Write failing tests:** `summary marks a stack unavailable when any service needs tcp` (capabilities `containerTcpPorts:false`, one service with a tcp port → `available:false`, `unavailableReason:'container_tcp_ports_unsupported'`); `detail lists services and locks shared settings` (web `DATABASE_URL` `editable:false`, `defaultValue` shows `<generated password>` not a value); e2e GET detail for the stack fixture returns `stack.services.length === 2`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement**, update registry schemas and `app-catalog.v1.json` (input `templateInput.services`, `domains[].service`, response `services`, `generatedSecrets[].service`, detail `stack`).
- [ ] **Step 4: Regenerate and check:** `pnpm --filter openflare-plane openapi:generate && pnpm contract:matrix:generate && pnpm contract:console-types`, then `pnpm check:openapi && pnpm check:contract-matrix && pnpm check:openapi-breaking` → all pass (additive changes only).
- [ ] **Step 5: Commit** `feat(plane): expose catalog stacks in list, detail and contract`.

### Task 5: Console

**Files:**

- Modify: `apps/console/app/pages/apps/new.vue` (catalog grid ~811-850, detail ~340-420 + template, success section ~680-695), `apps/console/app/utils/standaloneContainers.ts` (~1078 catalog types, `catalogDraftFor`, `catalogDraftErrors`, request builder), `apps/console/app/locales/en.ts`, `apps/console/app/locales/zh-CN.ts`
- Test: `apps/console/test/standalone-container-pages.test.ts`

**Interfaces:**

- Consumes: Task 4 generated types.
- Produces: `CatalogDraft` gains `services: Record<string, { values: Record<string,string>; volumes: Record<string,number> }>`; request builder emits `templateInput.services` for stacks and the old shape otherwise.

- [ ] **Step 1: Write failing tests:** card shows `3 services` badge for a stack; detail renders one settings group per service with locked settings `readonly`; name hint lists `myplausible`, `myplausible-db`, `myplausible-events-db`; submit body has `templateInput.services.db.volumes.data`; success view lists all created apps and shows each generated secret once, grouped by service; single-service catalog test unchanged.
- [ ] **Step 2: Run** `pnpm --filter openflare-console exec vitest run test/standalone-container-pages.test.ts` → FAIL.
- [ ] **Step 3: Implement** within the existing page structure; all new copy via i18n keys under `apps.catalog.stack.*`.
- [ ] **Step 4: Run** the test + `python3 scripts/check-no-cjk.py` → PASS.
- [ ] **Step 5: Commit** `feat(console): create multi-service catalog apps`.

### Task 6: Plausible stack in the bundled catalog

**Files:**

- Modify: `apps/plane/src/appCatalog.default.v1.json` (replace `plausible`), `apps/plane/src/appCatalog.bundled.unit.test.ts`

**Interfaces:**

- Consumes: Tasks 1-5 deployed on colo001 (see memory `colo001-test-env`).

- [ ] **Step 1: Write failing test** `bundled plausible is a three-service stack` → keys `['db','events-db','web']`, primary `web`, `features.multiService === true`, no settings requiring pasted connection strings, `expandCatalogStack` produces `DATABASE_URL` pointing at `<name>-db.internal:5432/plausible_db` and `CLICKHOUSE_DATABASE_URL` at `http://<name>-events-db.internal:8123/plausible_events_db`.
- [ ] **Step 2: Run** `pnpm --filter openflare-plane exec vitest run src/appCatalog.bundled.unit.test.ts` → FAIL.
- [ ] **Step 3: Author the entry** per spec §5.10 (images `postgres:16-alpine`, `clickhouse/clickhouse-server:24.12-alpine`, `ghcr.io/plausible/community-edition:v3.2.2`; db/events-db without declared ports; web start command creates DB, migrates, runs). Update description to drop the "deploy databases first" text.
- [ ] **Step 4: Run** the test → PASS.
- [ ] **Step 5: Boot-verify on colo001** through the plane from a build of this branch: create the stack, confirm web probes healthy, restart web, re-probe, register the first account. Record whether undeclared db ports were reachable; if blocked, declare tcp ports on db/events-db, re-run, and note the TCP-cell requirement in the PR. Write per-service `verification.evidence` (`service`, `image`, `probe`) into the bundle. Delete the test stack afterwards.
- [ ] **Step 6: Commit** `feat(catalog): ship plausible as a multi-service stack`.

### Task 7: Full verification

- [ ] **Step 1:** `pnpm --filter openflare-plane test && pnpm --filter openflare-console test` → PASS.
- [ ] **Step 2:** `pnpm check:openapi && pnpm check:contract-matrix && pnpm check:console-contract && pnpm check:openapi-breaking && pnpm check:catch-audit` → PASS.
- [ ] **Step 3:** Open the PR (or the split PRs: Tasks 1-4, Task 5, Task 6) and enqueue per the repo's merge-queue flow.
