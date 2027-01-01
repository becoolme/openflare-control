## Runtime configuration

Put operator-editable features and policies in the console, at the narrowest
useful scope (port, resource, team, or system). Persist changes through the
authorized API, audit them, and apply them without editing env files or
restarting services. Keep deployment wiring, bootstrap secrets, and hard
safety limits in deployment configuration. Document any unavoidable restart
and the reason. See [configuration inventory](docs/runtime-settings.md).

Register every new optional feature in the control feature registry with all
surfaces it owns (navigation, console routes, API routes, background jobs and
MCP tools). Keep deliberately shared or core API routes classified in the
plane core-route inventory. Team-scoped features must resolve resource ids
back to their owning team for admission, skip that team in feature-owned
jobs and filter rows in cell-wide aggregate reads; see
docs/runtime-settings.md.

## Upgrades outside the database

An upgrade must bring an existing install to the state a fresh install of the
target release would have, without operator action. A preflight failure is a
last resort for values that cannot be derived, not an upgrade path. When a
change adds an env key, secret, secret file, volume, rendered config or
host-level piece, give it an automatic path for existing installs: generate
it in the updater (`generatedSecrets` in
`apps/updater/release-requirements.json`), derive it in
`scripts/all-in-one-reconcile.mjs`, or make absence behave like the fresh
install. Record every installer-written env key in
`scripts/upgrade/env-sources.json`; `scripts/test/upgrade-env-sources.test.mjs`
fails until it is declared and consistent. Tracked in
becoolme/openflare-control#2283.

## Console loading states

Every console view that reads data shows `UiSkeleton`, `UiSkeletonRows` or
`UiButton :loading` until the first answer arrives. "Empty" and "select a …"
appear only once the answer is known; return `null`, not an empty list, from a
read that has nothing selected. A refresh keeps the current rows on screen.

Two unit tests in `apps/console/test` enforce this. `loading-sweep.test.ts` mounts
every page with unanswered requests; `loading-guard.test.ts` checks the source of
every component, and follows reads through helpers and composables in `.ts` files.
Both find new files by themselves. An exemption needs a reason.
Content behind a click is covered only by the source check, so test it yourself.

## Console UI

These rules come from layout bugs that kept coming back. The UI lint crawl
(`apps/console/test/e2e.ui-lint.browser.test.ts`, rules in
`test/ui-lint/checks.ts`) enforces most of them; run it after UI changes.
Lint passing is not enough. Run it with `UI_LINT_OUT=<dir> UI_LINT_SHOTS=all`,
which saves a full-page screenshot of every page and dialog, and look at the
pages you touched before calling a UI change done. When a layout bug gets
past the lint, add a rule that fails on it first, then fix it.

Each page, dialog, open form and popover menu is linted in light and dark,
with every text field focused in turn (rule `focus-ring`), in zh-CN (rule
`untranslated`) and at 768px wide. `UI_LINT_VARIANTS` picks the extra passes
(default `zh,narrow,focus,popover`). To review a change visually, save
screenshots on main first, then run the branch with
`UI_LINT_BASELINE=<main shots dir>`: `<out>/diff.txt` lists the pages that
changed, and `<out>/diff/` marks the changed pixels in red. Every change
there should be one you meant.

Page skeleton:

- A top-level page puts its content in `.wrap`. The layout adds no gutter, so a
  page without it touches the sidebar (lint rule `gutter`).
- Do not reuse a global class name for a different job. `.sub` is the tab strip
  (border-bottom), `.kind` is a bordered chip. Write `class="sub"` on a
  subtitle and it gets an underline. Use `.muted`, `.pnl-sub` or a scoped name.
- A page opens with `UiPageHeader` (eyebrow, title, subtitle, `actions`
  slot). Do not hand-write an `h1` with inline font styles.
- Panels are `.card.pnl` whose header is `UiPanelHeader` (`title`, `subtitle`,
  `level`, `actions` slot), which renders
  `header.pnl-h > .pnl-hd > h2.pnl-t + p.pnl-sub` and `.pnl-acts`. Do not
  write `.pnl-h` by hand (UX guard rule `hand-built-layout`). The compact
  title strip of a small `.card` is `UiCardHeader` (`title`, `hint`, `value`,
  default slot on the right), never a hand-written `.ch-h`. A `.card` with `padding: 0` gives every child its own
  side padding, including the empty state (lint rule `inset`). Use
  `.pnl-empty` for empty states.

Forms:

- Build fields with the shared components instead of hand-written labels and
  grids. `UiField` wraps one control with its caption, hint and error; it
  gives the control an id and wires `for`, `aria-describedby` and
  `aria-invalid`, so do not write those ids by hand. `hide-label` keeps the
  caption for screen readers only (compact inline forms).
- Create and edit forms (dialogs, inline panels) use stacked `UiField`s laid
  out in a `UiFormGrid` (`span` for a full-width field). Actions go last, in
  `UiDialogActions` in a dialog or `UiFormActions` elsewhere, right-aligned;
  a status or error goes in their `start` slot.
- Settings forms (one value per row, saved together) use
  `UiField layout="row"`: label and help text on the left, the control in a
  fixed column on the right, a divider between rows. Do not place a control at
  a percentage width next to its label.
- Sections of one settings page are tabs (`UiTabList`), not a select.
- Controls in one row share one height (32px; `UiButton size="sm"` with small
  fields). A checkbox label is centred on the field beside it.
- Text next to a control or box keeps a gap. A hint, note or row title is at
  least 4px (measured on the glyphs) from the control or box above or below it (lint rules `label-gap`,
  `text-gap`, `no-gap`). A `.pnl` already spaces its direct children, so put
  notes and boxes at that level instead of in a wrapper with no gap.
- Booleans in settings are `UiToggle`; checkboxes are for consent and for
  multi-select lists.
- A field's hint and error go in its `UiField` (`hint`, `error`), which
  renders the error with `role="alert"`. An error not tied to one field (a
  failed save) is a `p.ui-form-error`.
- Every field shows a focus ring that is not clipped by a scrolling or
  `overflow: hidden` parent. A field inside a wrapper (`.inp`, `.inp-grp`)
  draws the ring on the wrapper with `:focus-within`.
- Long names and ids wrap inside table cells. A desktop-wide table never
  pushes row actions behind a sideways scroll; only narrow screens scroll a
  table inside its card.

Text:

- Every visible string comes from the console locales (`en`, `zh-CN`, `zh-TW`).
  Labels the plane returns for display (setting fields, step-up categories) are
  mapped to locale keys by id in the console, with the server label as the
  fallback.
- No accent borders on one side of a box (`border-left: 3px solid …`) and no
  gradient or glow decoration. Separate things with spacing, `--b1` borders
  and `--s2` fills.

## CLI direction (decided 2026-11-28)

The `of` CLI stays in **Rust** — extend `of-local/src/bin/of.rs` in becool/openflare,
no TypeScript rewrite. Target shape (user requirement): wrangler-aligned commands against
the control plane — `of login` with multi-profile credential storage (`--profile`/`OF_PROFILE`,
configurable target site incl. local all-in-one), `of deploy/build/dev` plus resource
subcommands (`kv`/`r2`/`d1`/`queues`) over the plane REST API. Installable distribution.
Existing base: deploy/check/dev/logs/rollback/hostnames/secret already exist in standalone
mode, and `of deploy --url --token-file` already speaks HTTP to a remote target.

## Resource contracts and test matrix

For resource, API, binding, Runtime protocol, or public statistics changes, follow
[the resource catalog guide](docs/resource-catalog.md).

- Define fields in the existing production Zod/serde Schema first. Keep field
  types, required/default/null rules, enums, and bounds there; do not introduce a
  second field schema in the resource catalog.
- Register new resource IDs and owners in `contract/resources.v1.json`. Register
  every new API operation (exact method/path), Control binding type, Runtime
  `BindingDesired` variant/public protocol struct, and binding inventory family
  under its resource. Update or remove references when renaming or deleting.
- For a field added to an existing resource, update its authoritative Schema and
  the existing test definitions/expectations, then regenerate the matrix. No
  duplicate field entry is needed in the resource catalog. Derived parser cases
  do not replace behavior, actual-use, isolation, or lifecycle tests.
- Link new Control/Runtime test definition IDs through `testDefinitions` in the
  catalog. Give binding/conformance scenarios their existing binding family ID;
  add executable basic-use coverage for new bindings.
- Register every new public statistics field in `contract/metrics.v1.json`, add
  its executable readback/proof obligation to `contract/metric-scenarios.v1.json`,
  and reuse `scripts/lib/metric-endpoints.mjs` for endpoint identities. Preserve
  real environment blockers explicitly; never count blocked or missing evidence
  as passed.
- Register every new `OF_*` error code literal under `apps/**` or `packages/**`
  in `contract/error-codes.v1.json` with a non-empty `meaning` and a `stability`
  classification (`contract`, `internal` or `undecided`); run
  `pnpm check:error-codes`. Blank meanings are only for grandfathered legacy
  entries, and the same check warns on `*_UNKNOWN` / `*_NOT_FOUND` stem
  collisions.
- For cross-repository changes, update the Runtime schema/tests and the Control
  catalog together; pin the committed Runtime revision through the existing
  `OPENFLARE_CONTRACT_REV` process. CI must use that revision, not local patches.
- Set `OPENFLARE_RUNTIME_DIR` to the intended Runtime checkout, run
  `pnpm contract:matrix:generate`, review and commit the generated diff, then run
  `pnpm check:contract-matrix` and relevant tests. To run all script tests without
  their existing Runtime environment gates, also set `OPENFLARE_DIR` to that
  checkout and run `pnpm test:scripts`. Changed runtime behavior additionally
  requires the applicable real-use matrix, not only reference/parser checks.
- Fix missing/duplicate ownership, dangling references, missing field obligations,
  or stale generated files. Do not grow the shrink-only legacy baseline, weaken
  assertions, or skip checks to make the gate pass.

- CI policy: PR, main and merge-queue CI run resource catalog, Schema/structural
  and unit checks. Full real binding/statistics/R2 matrices, all-in-one regression
  and D1 failover run in `.github/workflows/release-matrix.yml`, called by the
  blocking release gate before image or npm publication. Keep those checks
  mandatory for releases; do not add them back to daily CI by default.
  Independent full-test runs use this workflow's `workflow_dispatch` on the
  selected branch/tag. Keep this entry read-only and test-only; do not invoke
  publishers or add publication permissions/secrets to it.

## Clean up after local testing

As soon as a local test run finishes (pass or fail), remove the Docker
resources and temporary files it created, so the machine does not fill up.

- Docker: tear down compose projects with
  `docker compose down -v --remove-orphans` (use the same `COMPOSE_FILE`/`-p`
  the run used), delete kind clusters (`kind delete cluster --name ...`),
  and remove containers, volumes, networks and locally built test images the
  run left behind. Then
  run `docker builder prune -f` for dangling build cache. Only remove what the
  run created; do not prune unrelated containers, volumes or images that
  someone else may still be using.
- Files: delete temporary directories and render outputs (`mktemp`/`tmpdir()`
  dirs, `aio-config` style config roots, downloaded binaries, logs and reports
  that are not committed), extra git worktrees (`git worktree remove` then
  `git worktree prune`), and symlinks added only for the run (for example a
  borrowed `node_modules`).
- Large build output: drop throwaway `CARGO_TARGET_DIR`s or other build dirs
  created just for one check.
- If something has to stay for debugging, say so in the PR or report and name
  what is left and where, rather than leaving it silently.

## Pull requests

### Language

- Write the PR title and description in English, even when the change edits a
  Chinese document such as `*.zh-CN.md`. The document keeps its own language.
- The same applies to commit messages, review replies and PR comments.
- Write in plain technical English. Spell out what you mean, define
  abbreviations on first use, and avoid internal shorthand that a reviewer
  outside the conversation would not know.

### Title

- Use Conventional Commits: `type(scope): summary`, where `type` is one of
  `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `chore`, `ci` or
  `build`, and `scope` names the main area touched (for example `containers`,
  `of-host`, `console`, `e2e`).
- Write the summary as an imperative, lower-case phrase of about 70 characters
  or less, with no trailing period. Reference the issue it closes in the body,
  not the title, unless the title would be ambiguous without it.
- Mark a stacked PR in the title as `[stacked on #N]` and say in `Notes` what
  must merge first.

### Description

Use these sections, in this order. Leave out an optional section when it has
nothing to say. Do not write "N/A".

1. `## Summary`: required. Say in two to five sentences what changes and the
   effect a user or operator will see.
2. `## Why`: required. Give the problem, the root cause for a fix, or the
   motivation for a feature, and link the issue with `Closes #N` when there is
   one.
3. `## Changes`: required. Give a bullet list of the concrete changes grouped
   by area, and name files or modules where that helps review. Call out
   behaviour changes, new configuration, migrations and anything removed.
4. `## Test plan`: required. Use a checklist of what was actually run, with
   the exact command and its result (for example
   `node --test scripts/test/*.test.mjs`: 317 pass, 0 fail). Mark only checks
   that really ran as `[x]`. List checks left to CI or still to run as `[ ]`,
   and say why. Never claim a result that was not observed.
5. `## Notes`: optional. Cover merge order and dependencies, rollout or
   upgrade steps, known risks and limits, deliberate follow-ups (with issue
   links), and anything left on disk for debugging.

Further rules:

- Refer to work in the other repository as `owner/repo#N` (for example
  `becoolme/openflare#316`), so the link resolves from either repository.
- Keep the description current. When review or a rebase changes the scope,
  the section numbering or the merge order, update the title and description
  to match.
- When a change adds or moves deployment state outside the database, answer
  this review question in the description: "non-database migration: how does
  an existing install get this state on upgrade?"
- Do not add AI attribution lines such as `Co-Authored-By` or "Generated with"
  to the description or to commits.

## Reviewing pull requests

Scheduled and agent-driven PR reviews (triage, fixing blocked PRs, local
checks and merging) follow [docs/pr-review.md](docs/pr-review.md).

## Branch protection on main

main is protected (becoolme/openflare-control#326). The settings are:

- Every PR must pass these GitHub Actions checks before it can merge:
  `quality`, `security-static`, `control`, `plane`, `image`, `console`, `docs`,
  `updater-drill`, `e2e-docker`, `e2e-kind`, `e2e-fullstack`,
  `e2e-multi-node`, `e2e-all-in-one-containers`, `e2e-tls-edge`,
  `e2e-all-in-one-prebuilt`, `k8s`. The `docs` job only runs its real build
  when `docs-site/`, its content checker, or its publishing workflow changes;
  GitHub treats the skipped job as successful on unrelated pull requests.
- PRs merge through the GitHub merge queue (ruleset "main merge queue").
  The branch does not need to be up to date with main: the queue tests each
  PR on top of main and the entries ahead of it. Once the PR's checks are
  green, enqueue it with `gh pr merge N`.
- Do not run `gh pr update-branch` or rebase only to catch up with main.
  Every update re-runs the full CI on the PR, and those runs compete with the
  merge queue's runs for the same runners. Update a branch only to resolve a
  conflict or to pick up a fix the PR needs.
- Admins are not enforced. The owner may still push small changes directly to
  main, and can override with `gh pr merge --admin`. Use the override only as
  a deliberate owner decision, never to get a red or pending PR in.
- Force pushes to main and deleting main are blocked.

When you add, rename or remove a CI job, update the required check list in the
same change. Read the current settings with
`gh api repos/<repo>/branches/main/protection` and write them with
`gh api -X PUT .../protection`. Otherwise PRs wait forever for a check that no
longer exists, or the new job is not enforced.

Two CI jobs are deliberately not required checks. `changes` only picks which
lanes run, and every lane falls back to running when it fails. `installer`
runs the installer harness only when its inputs change; the required `image`
job fails unless `installer` passed or was skipped. A required check that open
PRs never report would block all of them.
