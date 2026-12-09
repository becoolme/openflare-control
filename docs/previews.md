# Pull request previews

A project — a Worker with a git binding — can build every open pull request
(GitHub, Gitea) or merge request (GitLab) into its own short-lived Worker at
`https://pr-<n>--<worker>.<preview zone>/`. Previews are **off by default**
and are turned on per project.

## Lifecycle

| Provider event                                                    | Result                                                                                    |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| opened, reopened, synchronize (GitLab: open, reopen, update+push) | Build and deploy the PR head. A repeated delivery for the same head SHA is deduplicated.  |
| closed or merged                                                  | Tear the preview down: Worker, hostname, preview variables. The record stays as `CLOSED`. |
| labeled with the approval label                                   | Approves a waiting fork preview at its current head SHA (see below).                      |

Only pull requests targeting the binding's production branch are previewed.
Idempotency is keyed on (project, PR number, head SHA): a new push supersedes
the previous preview job and rebuilds the same preview Worker; reopening a
closed PR starts a new preview record.

The runner fetches the provider-maintained head ref (`refs/pull/<n>/head`, or
`refs/merge-requests/<n>/head` on GitLab), which also covers fork heads, and
then verifies the exact head SHA. If the PR moved between the webhook and the
clone, the build fails with `GIT_COMMIT_MISMATCH`; the next `synchronize`
event builds the new head.

Statuses:

| Live                | Meaning                                                                          |
| ------------------- | -------------------------------------------------------------------------------- |
| `AWAITING_APPROVAL` | Fork PR, no build until a maintainer approves the exact head SHA.                |
| `QUOTA_BLOCKED`     | The team is at its concurrent preview quota.                                     |
| `BLOCKED`           | Could not be created: name or hostname in use, no preview domain, draining cell. |
| `ACTIVE`            | Preview Worker exists; builds run per head SHA.                                  |
| `TEARDOWN_PENDING`  | Being removed.                                                                   |

Terminal (kept for history, listed with `state=all`): `CLOSED`, `EXPIRED`,
`DELETED`, `ORPHANED`.

## Safety model

- **Forks are never built automatically.** A fork PR waits in
  `AWAITING_APPROVAL`. A maintainer approves it in the console or API (the
  request must carry the head SHA they reviewed; a different SHA is refused
  with `409 OF_PREVIEW_HEAD_CHANGED`) or applies the configured approval
  label. Every new fork commit needs a new approval. Fork detection fails
  closed: an unknown head repository counts as a fork.
- **No production secrets.** Preview builds run with no build environment, and
  the preview Worker receives only the variables configured in the project's
  preview settings. Production vars, secrets and build secrets are never
  copied.
- **No shared production resources by default.** A preview version may use
  plain vars, secrets, static assets and Durable Objects of its own classes.
  KV, R2, D1, queue producers, service bindings and Hyperdrive are refused
  unless the project sets `allowResourceBindings` (they then point at the same
  resources as production). Crons, queue consumers, tail consumers, containers
  and Durable Object bindings to another Worker's classes are always refused.
- **Protected by default.** `accessMode: TOKEN` publishes the preview host to
  the edge with a token policy. The cell router answers `401` unless the
  request carries the token (`?openflare_preview_token=` once — exchanged for
  an `HttpOnly; Secure; SameSite=Lax` cookie with a redirect that strips it —
  the cookie, or the `x-openflare-preview-token` header). Share links come
  from `POST …/previews/{id}/link`; only the token hash is published to the
  edge. `accessMode: PUBLIC` disables the gate.
- **Hostnames never squat on user names.** The preview host is claimed through
  the normal hostname machinery as a managed, verified hostname. The
  `pr-<n>--` label is reserved: user custom hostnames of that shape under the
  preview zone or the Worker base zone are refused, Worker names with that
  prefix cannot be created, and a hostname already owned by someone else
  blocks the preview (`BLOCKED`) instead of being taken over.
- **Plane-owned Workers.** Preview Workers are hidden from Worker lists and
  refuse `PATCH`/`DELETE` through the Worker routes
  (`403 OF_PREVIEW_MANAGED`); manage them through the previews API.

## Lifetime, quota and sweeping

- `ttlSeconds` (default 7 days, 1 hour to 90 days) is renewed on every build.
  The sweeper marks expired previews `EXPIRED` and tears them down.
- The team quota `previewsMax` (default 10, `PATCH /api/v1/teams/{teamId}`
  with `{"quotas":{"previewsMax":n}}`) caps live previews per team. Over quota
  the preview is recorded as `QUOTA_BLOCKED`; retry it with `approve` once a
  slot is free.
- The sweeper also tears down previews whose project binding disappeared
  (removed binding or deleted production Worker) as `ORPHANED`, tears down
  live previews of projects that turned previews off as `DELETED`, and
  retries every teardown left in `TEARDOWN_PENDING`. Turning previews off
  through the API tears down that project's live previews immediately.

## Commit status

Preview statuses use the `openflare/preview` context (production builds keep
`openflare/git-deploy`) and travel through the plane's durable commit-status
outbox. Every deployment state and the blocking preview states
`AWAITING_APPROVAL`, `QUOTA_BLOCKED` and `BLOCKED` produce a row; a trusted
runner claims and delivers it with the forge credentials it holds. Failed
deliveries retry with exponential backoff, and the latest delivery state is
shown with the deployment events. On success the status links to the preview
URL.

## Configuration

| Variable                          | Default                   | Purpose                                                     |
| --------------------------------- | ------------------------- | ----------------------------------------------------------- |
| `PLANE_PREVIEW_DOMAIN`            | the default Worker domain | Zone for `pr-<n>--<worker>.<zone>`; needs wildcard DNS/TLS. |
| `PLANE_PREVIEW_SWEEP_INTERVAL_MS` | `300000`                  | Orphan/expiry sweep interval; `0` disables the sweeper.     |

Webhooks: GitHub needs the `pull_request` event on the App; GitLab needs
"Merge request events"; Gitea needs "Pull Request" (and "Pull Request Label"
for label approval).

## API

All under `/api/v1/cells/{cell}/teams/{team}/workers/{name}/git-deploy`
(`git-deploy:read` for GET, `git-deploy:write` otherwise; members and worker
tokens have no access):

| Method | Path                        | Purpose                                                                                                         |
| ------ | --------------------------- | --------------------------------------------------------------------------------------------------------------- |
| GET    | `/preview-settings`         | `enabled`, `ttlSeconds`, `approvalLabel`, `accessMode`, `allowResourceBindings`, `environment`, `previewDomain` |
| PUT    | `/preview-settings`         | Partial update. `environment` uses the build-environment shape; secret values are write-only.                   |
| GET    | `/previews?state=live\|all` | Previews of this project, newest first.                                                                         |
| GET    | `/previews/{id}`            | One preview.                                                                                                    |
| POST   | `/previews/{id}/approve`    | `{ "headSha": "<40 hex>" }` — approve a fork head or retry a blocked preview.                                   |
| POST   | `/previews/{id}/link`       | Share URL carrying the access token.                                                                            |
| DELETE | `/previews/{id}`            | Tear down now (`DELETED`).                                                                                      |

The console shows the same under **Worker → Settings → Pull request
previews** once the Worker has a git binding.

## Known gaps

- The token gate is enforced by the cell router. Deployments that route
  preview hosts to a cell without the cell router do not gate them.
- `AWAITING_APPROVAL`, `QUOTA_BLOCKED` and `BLOCKED` are not reported to the
  provider: the plane holds no forge credentials and those states never reach
  the runner. They are visible in the console and API.
- Gitea label events do not say which label was added, so any label event
  while the approval label is present approves the current head.
- Preview variable names follow the build-environment naming rules.
- The installer does not yet prompt for `PLANE_PREVIEW_DOMAIN`; without it,
  previews use the default Worker domain.
- Only Workers projects are previewed; standalone containers are not.
