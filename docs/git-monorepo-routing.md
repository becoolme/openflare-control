# Monorepo push routing

A repository can be bound to several Workers (one binding per Worker). Before
this feature every push deployed every binding. Changed-file routing now
computes, per push, which bindings need a new deployment and records an
auditable `SKIPPED` entry for the rest.

The rule is deliberately conservative: a service is skipped only when a
complete changed-file set proves no path inside its root directory and no
watch glob matched. Unknown, truncated, forced, or failed-to-compare pushes
deploy every service.

## Binding fields

Both fields live on the Worker's git binding, next to `branch` and the build
commands:

| Field           | Shape                               | Meaning                                                                                       |
| --------------- | ----------------------------------- | --------------------------------------------------------------------------------------------- |
| `rootDirectory` | repository-relative POSIX directory | The service root. `.` means the repository root and always deploys. At most 12 path segments. |
| `watchPaths`    | up to 20 repository-relative globs  | Extra paths outside the root that also require this service to rebuild.                       |

`watchPaths` are repository-relative, not service-relative, so a service can
watch a shared package it does not own:

```sh
curl -X PUT \
  -H "Authorization: Bearer $PLANE_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  https://api.example.com/api/v1/cells/$CELL/teams/$TEAM/workers/$WORKER/git-deploy/binding \
  -d '{
    "installationId": "123456",
    "repository": "acme/platform",
    "branch": "main",
    "rootDirectory": "apps/web",
    "watchPaths": ["packages/shared/**", "config/browser/*.json"],
    "installCommand": "pnpm install --frozen-lockfile",
    "buildCommand": "pnpm --filter web build"
  }'
```

The binding response includes `watchPaths` (an empty array when unset). The
console worker settings form exposes the same field.

## Supported globs

`*` matches within one path segment, `?` matches one character in a segment,
`**` crosses directory separators, `**/` matches zero or more directories, and
`[abc]` / `[!abc]` are character classes. Paths are always POSIX and relative
to the repository root; absolute paths and `..` segments are rejected.

## Decision rules

For each binding the plane evaluates, in order:

1. The head commit message carries `[redeploy-all]` (case-insensitive): deploy
   every service.
2. The changed-file set is unavailable or incomplete after the compare
   fallback: deploy every service.
3. A changed file matches a repository-root build input: deploy every service.
4. A changed file is the service root or starts with `<root>/`: deploy the
   service and record `root:<root>`.
5. A changed file matches one of the service's `watchPaths`: deploy the
   service and record `watch:<glob>`.
6. Otherwise: record a skipped deployment with `no-relevant-changes`.

The result is `all` (every binding deploys), `subset` (at least one deploys and
at least one skips), or `skip` (every binding skips).

### Repository-root build inputs

These files change build inputs for every service, so they always force a full
deploy. Matching is at the repository root; a nested `apps/web/package.json`
belongs to that service root instead.

- Lockfiles and dependency manifests: `package.json`, `package-lock.json`,
  `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `yarn.lock`, `bun.lock`,
  `bun.lockb`, `deno.lock`, `lerna.json`, `rush.json`, `turbo.json`, `nx.json`,
  `Cargo.toml`, `Cargo.lock`, `go.mod`, `go.sum`, `go.work`, `composer.lock`,
  `poetry.lock`, `Pipfile.lock`, `uv.lock`, `Gemfile.lock`,
  `gradle.lockfile`.
- Container and compose inputs: `Dockerfile`, `Dockerfile*`, `.dockerignore`,
  `docker-compose*.yml`, `docker-compose*.yaml`, `compose*.yml`,
  `compose*.yaml`.
- CI and build tooling: `.github/**`, `.gitlab/**`, `.gitlab-ci.yml`,
  `.gitea/**`, `.woodpecker.yml`, `.woodpecker/**`, `.buildkite/**`,
  `Makefile`.

## Compare-API fallback

A push payload is not always a complete diff. The plane falls back to the
provider's compare API when the payload reports a truncated commit list or a
forced/non-fast-forward update:

| Provider | Endpoint                                                                    |
| -------- | --------------------------------------------------------------------------- |
| GitHub   | `GET /repos/{owner}/{repo}/compare/{before}...{head}` (installation token)  |
| GitLab   | `GET /api/v4/projects/{project}/repository/compare?from={before}&to={head}` |
| Gitea    | `GET /api/v1/repos/{owner}/{repo}/compare/{before}...{head}`                |

The compare response supplies both sides of a rename. A provider file cap,
`compare_timeout`, a missing `before` commit, an HTTP error, or any credential
failure clears the changed-file set and deploys every service. GitHub compare
needs the App private key that the installation's `privateKeySecretRef` points
at; without it the plane fails closed to a full deploy. The all-in-one compose
file therefore mounts the `github_app_private_key` secret into both the plane
and the git-runner.

Gitea and Forgejo push payloads do not carry a forced-push flag. Their commit
list is already the diff between `before` and `after`, so routing trusts a
non-truncated list; a truncated list still uses the compare fallback.

## Forcing a full deploy

Add `[redeploy-all]` anywhere in the head commit message:

```text
fix(web): refresh shared config

[redeploy-all]
```

Every service bound to the pushed branch deploys. This is useful after an
out-of-band change or when the file list is intentionally ignored.

## Deploy history

A skipped service still gets a `plane_git_deployments` row with status
`SKIPPED`, the pushed commit, and no runner work. Its event stream contains:

- message `skipped: no relevant changes`
- `step` `route`
- `metadata.routing` with `decision`, `reason`, `rule`, `rootDirectory`,
  `watchPaths`, and `matchedFile`/`matchedRootInput` when a path matched.

Deployed rows carry the same `metadata.routing` block with the rule that
matched, so an operator can see why a service built or did not build. The
webhook receipt outcome is `SKIPPED` when every matching binding skipped and
`ENQUEUED` when at least one deployed.

`SKIPPED` is terminal and never offered a cancel action. A later redeploy of
the same commit still works because the newest binding commit is recorded on
the skipped row.
