# Contract-driven test matrix execution

统一资源关系与新增遗漏检查见 [统一资源目录](resource-catalog.md)。字段仍由现有 Schema 定义。

第三批新增 10 类 binding 与全部统计字段验证义务，见 [完整实测覆盖](contract-test-matrix-complete.md)。本页保留对应阶段的结果。

This repository contains the control-plane half of the matrix. The runtime half lives in
the runtime worktree/repository. The two halves are intentionally separate: control-plane
schema/state evidence and runtime binding/conformance evidence are reported with their own
revisions and are never merged into one unqualified “green”.

## Control-plane gate

```sh
pnpm contract:matrix:generate -- --check
node scripts/check-contract-matrix.mjs
node --test scripts/test/contract-matrix.test.mjs
```

`pnpm check:contract-matrix` runs the compile-time gate and structural replay together.
The gate verifies:

- deterministic generation of `contract/generated/*` (including `surface.json`);
- exact field boundary/type/omit/null expansions and pairwise coverage, independently
  recalculated rather than trusting the generator;
- live discovery of the Hono `/api/v1` route table, the production Zod binding union, and
  typed OpenAPI input/output schemas;
- the shrink-only legacy baseline in `contract/legacy-baseline.v1.json` — every current
  legacy route/variant/schema field must either be in pilot contract coverage or be named
  there, and newly added surface items cannot be added to that baseline;
- the public metric inventory in `contract/metrics.v1.json`, including exact runtime gaps;
- the error code registry in `contract/error-codes.v1.json`: every `OF_*` literal in
  `apps/**` and `packages/**` must be registered, new entries need a non-empty meaning,
  and `*_UNKNOWN` / `*_NOT_FOUND` stem collisions warn;
- regression-anchor registrations and pinned-runtime revision consistency evidence.

The legacy baseline is not an allow-list for future drift. Removing or migrating an item is
fine; adding a new baseline item is rejected once the baseline is tracked in git. Runtime
surface discovery uses the actual imported Zod objects and route registrations rather than
only matching source strings.

The committed generated plan is designed for line-oriented three-way merges:
`matrix.stable.json` uses sorted keys, writes each generated case on its own canonical line,
and keeps smaller supporting structures indented so unrelated edits inside them can merge.
Committed artifacts omit whole-run volatile values such as the plan digest, definitions
digest, generated-case totals, and scoped-route totals.
Consumers recompute the logical plan digest from the parsed plan when they need provenance.
Do not reintroduce those summary fields to committed generated files; they make every
unrelated contract change conflict on the same line.

### Cross-repository limits and capability bits

`pnpm check:openflare-contract` also compares the numeric bounds and ACK capability names
that both repositories enforce. `packages/control/test/fixtures/limits.json` lists every
mirrored runtime limit and `capabilities.json` lists every `AckCapabilities` wire name. CI
derives both from the pinned runtime source, and `runtimeContract.test.ts` maps every
control-side constant and capability onto them. Changing a limit or adding/removing a bit on
only one side therefore fails with the concrete name. Pending runtime capabilities are
listed explicitly with their runtime issue so the gap stays visible until it closes.

## HTTP/state replay against Postgres

The HTTP cases require a scratch Postgres database and `DATABASE_URL`, for example:

```sh
export DATABASE_URL=postgresql://of:of@127.0.0.1:5432/openflare_plane_test
pnpm --filter openflare-plane exec vitest run src/contractMatrix/planeHttp.e2e.test.ts
```

These cases exercise create/patch validation ordering, duplicate creation, concurrent same-name
creation, persistence, and independent SQL readback. `scripts/contract-matrix-missing-write-control.mjs`
plants a success-without-write mutation in a temporary copy and requires the independent readback
path to catch it.

The plane test suite starts a disposable local database and runs against it with one command:

```sh
pnpm --filter openflare-plane test:db
# forward vitest arguments to one file or filter:
pnpm --filter openflare-plane test:db -- src/authz.e2e.test.ts
```

The helper uses the same digest-pinned Postgres 16 image as the CI `plane` job, waits for it to
accept connections, runs the suite with `DATABASE_URL` pointing at the container, and removes
the container when the run finishes.

Without `DATABASE_URL`, vitest prints a trailing warning counting the skipped e2e files,
including the authorization negative matrix (`src/authz.e2e.test.ts`) when it was skipped.
Set `REQUIRE_DATABASE_URL=1` to turn that skip into a failed run instead.

These cases exercise create/patch validation ordering, duplicate creation, concurrent same-name
creation, persistence, and independent SQL readback. `scripts/contract-matrix-missing-write-control.mjs`
plants a success-without-write mutation in a temporary copy and requires the independent readback
path to catch it.

## Real integrated R2 and worker-usage scenarios

Prerequisites:

1. an isolated all-in-one stack built from the pinned runtime source revision;
2. plane reachable at `PLANE_URL`;
3. ingress reachable at `INGRESS_URL`;
4. `PLANE_ADMIN_TOKEN` for the scratch plane;
5. the correct cell id in `OF_CELL_ID` (`local` for the all-in-one default).

Run with:

```sh
set -a; . ./.env; set +a   # or export PLANE_ADMIN_TOKEN another way
PLANE_URL=http://127.0.0.1:8787 \
INGRESS_URL=http://127.0.0.1:8080 \
OF_CELL_ID=local \
node scripts/contract-matrix-integrated.mjs --require
```

The R2 scenario uses two fresh buckets. It requires fresh zero scans, a real worker binding
PUT of `abc` (three bytes), exact GET text, a post-action fresh scan showing bucket A at
`{objects:1,sizeBytes:3}` while bucket B remains zero, DELETE followed by GET miss, and fresh
zero scans in both buckets. It then exercises real management `R2_PUT`/`R2_GET`/`R2_DELETE`/`R2_GET`
operations and reconciles the control-plane op ledger. DELETE is counted in total ops but, under
the independently checked Cloudflare class model, is free and therefore in neither billable class;
the expected split is one class-A PUT and two class-B GETs. `refresh=1&waitMs=15000` is used, and a sample counts only
when `sampledAt` is after the completed action plus skew and `stale/pending/truncated/error`
are clean. `contract/lib/freshness.mjs` is the shared predicate; its unit tests include the
missed-write, missed-collection, and wrong-bucket-attribution negative controls.

The usage scenario sends a fixed number of real ingress requests and reconciles the same
worker-level delta in cell usage and team usage. It also waits for a positive periodic CPU sample
rather than treating CPU telemetry as request-synchronous. Both scenarios write
`contract/reports/integrated-report.json`; skipped or absent integrated evidence is not a pass
when `--require` is used.

## Derived parser, sentinel, fixture-replay, and state-model checks

Control-plane derived parser cases are generated from the approved Zod surface snapshot:

```sh
node scripts/contract-matrix-generate.mjs
pnpm --filter openflare-plane exec vitest run src/contractMatrix/structure.test.ts
```

The runtime serde snapshot/corpus gates run in the explicitly selected runtime checkout:

```sh
export OPENFLARE_RUNTIME_DIR=/path/to/openflare-runtime
cd "$OPENFLARE_RUNTIME_DIR"
node contract/gen-serde-derived.mjs --check
node contract/gen-serde-parser-cases.mjs --check
cargo test -p snapshot-protocol --test derived_parser_cases --offline
```

The sentinel end-product reachability pilot and controlled-time state-model pilot are:

```sh
cargo test -p vrt-config --test render sentinel_registry_values_reach_final_workerd_artifacts --offline
cargo test -p vrt-sql --test queue_model_clock --offline
```

The bidirectional wire-fixture replay gate runs from the control worktree. Point
`OPENFLARE_RUNTIME_DIR` at a full runtime checkout; the replay extracts the pinned, main and
release runtime revisions from that checkout explicitly:

```sh
OPENFLARE_RUNTIME_DIR=/path/to/openflare-runtime pnpm check:contract-wire-replay
```

It compares canonical fixture bytes, replays Rust producer fixtures, replays the control-plane
consumer fixtures, and verifies the TS-produced signed `compute.desired` fixture in Rust. The
machine-readable report is `contract/reports/cross-repo-fixture-replay.json`.

Declarative actual-use metric scenarios are defined in `contract/metric-scenarios.v1.json` and
executed against an isolated all-in-one stack with:

```sh
PLANE_URL=http://127.0.0.1:8787 OF_CELL_ID=local OPENFLARE_INGRESS_URL=http://127.0.0.1:8080 node scripts/contract-matrix-metrics.mjs
```

A scenario only passes if the live endpoint readback satisfies the declared assertions; no
metric field is passed from inventory text alone.

## Runtime matrix and real-workerd conformance

In the runtime worktree:

```sh
npm run test:contract-matrix
node conformance/run.mjs --validate
```

For the all-in-one control-plane-backed stack, the runtime worktree also provides
`conformance/deploy-plane.sh`, a fail-closed deploy hook for the reusable pilot families
(KV, R2, D1, queues, vars). A real-workerd conformance run looks like:

```sh
PLANE_URL=http://127.0.0.1:8787 OF_CELL_ID=local \
node conformance/run.mjs \
  --url http://127.0.0.1:8080 \
  --deploy-cmd ./conformance/deploy-plane.sh \
  --only '^(queues-binding-delay|kv-basic|r2-basic|d1-basic|vars-basic)$' \
  --fail-on-skip --record --target openflare-plane \
  --results conformance/results/openflare-plane
```

`--fail-on-skip` is the release posture: a skipped mandatory workerd case exits nonzero.
The runtime inventory keeps covered, blocked, unverified, and unsupported capabilities in
the denominator explicitly; unsupported capabilities must not accidentally acquire passing
evidence.

## Revision evidence policy

Reports carry control revision, runtime revision, and `OPENFLARE_CONTRACT_REV` separately.
If the pinned runtime revision is not an ancestor of the runtime worktree HEAD, the checker
warns and executed runtime evidence must not be represented as evidence for that pinned
revision pair. A source-built image can still be tested exactly at the pinned runtime object;
in that case record the runtime image/probe revisions explicitly instead of silently changing
production pins.

## CI policy

The full binding/metric/R2 matrix, all-in-one regression and D1 failover live in
`.github/workflows/release-matrix.yml`. The shared release gate calls it before
image/npm publication; daily PR/main/merge-queue CI retains the fast catalog and
structural checks. Independent full tests can also be run with `workflow_dispatch`
on a selected branch/tag, without publication. See
[manual runs and scheduling](resource-catalog.md).

- The control gate must run on every control change touching plane schemas/routes, matrix
  definitions, generated artifacts, or matrix tooling.
- The runtime matrix job must run on every runtime change.
- Real integrated and real-workerd conformance runs are release/isolated-stack gates because
  they need Docker, Postgres, ingress, object storage, and workerd. Their reports must be
  attached with the exact compose/image/revision environment.
- Skips, missing reports, stale generated files, new surface items without definitions, and
  unsupported-capability passes are failures in the strict gates.

## Runtime convergence regression verification

The pinned Runtime source isolates tenant render-input fingerprints and refreshes
render inputs before desired-state reconciliation. The host regression suite
checks that another tenant's vars/secrets do not rekey an unchanged tenant.
A planted cross-tenant fingerprint mutation must fail that regression.

For a source-built integration stack, archive the exact OPENFLARE_CONTRACT_REV
into a fresh build directory and supply the pinned workerd binary as required
by the existing dev compose overlay. Do not apply local Runtime source patches:
the pinned revision already contains the render-input isolation fix. Keep the
source checkout and the extracted build context distinct.

Leave OPENFLARE_RUNTIME_PATCH_SHA256 unset for pinned-revision verification and
set OPENFLARE_IMAGE_PROVENANCE to the inspected image identities when running
the binding/integrated probes. Both reports record these alongside the SUT
revision and harness digest; the patch provenance must be null for an unmodified
pinned Runtime. A source-only regression pass does not establish a rebuilt-image
result.

## First-batch acceptance and decisions

The accepted delivery scope is the design's **首批实施及验收**, plus the current
render-input isolation, PostgreSQL TLS and backup-path fixes. Later B/E–I/K
mechanisms and migration of all legacy bindings/metrics remain separate work.
The current evidence and exact uncovered denominators are in
`docs/contract-test-matrix-audit.md`; earlier trial reports are not cumulative
coverage. A later failed or skipped case supersedes an older pass for the same
target. Acceptance rejects stale harness hashes and mixed Runtime source patches.

Three Queue policy decisions remain assigned to the Queue owner. Tests preserve
the observed behavior until an explicit policy decision updates `basis` and
`status`:

| Decision                                                 | Observed behavior                                                                                           | Status                 |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------- |
| PATCH clearing delay with null                           | Rejected by the production schema                                                                           | Pending owner decision |
| CLI handling invalid delay values                        | Existing normalization may omit invalid values                                                              | Pending owner decision |
| Deployment inheritance from queue-row delay into binding | The explicit binding-delay end-to-end case is covered; implicit row inheritance is not an approved contract | Pending owner decision |

The wire-replay CI step is blocking as part of the required `control` job and
uploads its reports even on failure. Its negative controls deliberately mutate
wire input and must be rejected, so a wire-incompatible fixture change fails the
check rather than only being reported. Post-release incompatibilities in the
versioned replay are enumerated as exact rejection issues, so a new incompatibility
cannot hide inside a broadly expected failure. Existing repository quality checks
retain their own policies. GitHub branch protection settings are documented
separately; this change does not claim those external settings were applied.

R2/usage and metric runners register a team only after a successful new-team
creation, remove its workers and resources after both passing and failing
scenarios, and report cleanup failures with a failing exit code. They never
adopt or delete a pre-existing team. Browser Run creates a platform-managed
`sys-` worker which the normal worker DELETE API intentionally rejects; run
binding/conformance probes in a disposable Compose project and remove that
project and its volumes after collecting reports. An interrupted process also
requires project teardown. Do not run these probes against a production stack.

The R2 missed-write, stale-collection and wrong-bucket negative controls inject
bad observations into the shared freshness/isolation checker. They establish
checker sensitivity, separately from the real worker's PUT/GET/DELETE evidence.
They do not claim to have changed a deployed runtime's metering implementation.

## Second-batch coverage

See [第二批扩展与实测结果](contract-test-matrix-expanded.md) for the additional binding recipes,
error/byte metrics, conformance cases, SERVICE props fix, and current coverage denominators.
Use `pnpm test:contract-bindings` and `pnpm test:contract-metrics` with an isolated stack.
The binding suite finishes all business assertions before cleanup; metrics and integrated
runners clean up their scenario resources. Browser system workers still require project teardown.
Append `.github/docker-compose.contract-matrix.yml` to the all-in-one Compose files for
the explicit ephemeral Vectorize fixture.
