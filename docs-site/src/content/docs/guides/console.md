---
title: Console
description: A tour of the OpenFlare web console, including login, the sidebar, the worker pages (deployments, logs, variables, bindings, files, domains, settings), storage and database browsers, usage, and worker API tokens.
---

The console is a web UI served on port 8788 by default (loopback only unless you change `CONSOLE_BIND`). It is a static single-page app (Nuxt) with a small Node proxy that forwards to the **plane** (the control-plane API server). A **cell** is one runtime node the plane manages; most pages act on the cell and team selected in the header.

## Logging in

The console uses session sign-in on `/sign-in`:

- User: `admin`
- Password: the value of `CONSOLE_AUTH_PASSWORD` (at least 16 characters), verified by the plane (`POST /api/v1/auth/sign-in`), which issues a session.

You should land on **Workers** (the root path redirects there). If a page sends you back to `/sign-in`, your session has ended — sign in again.

The proxy forwards requests under your session and does not expose the plane's `/api/internal/*` routes. Mutating requests from the browser carry `X-OpenFlare-Console-Request: 1`.

HTTP Basic auth is a deprecated legacy mode: it works only when `CONSOLE_LEGACY_BASIC_AUTH=true` is set, and then the proxy injects the plane admin token (`PLANE_ADMIN_TOKEN`, at least 32 characters) on your behalf. Unset the flag to use session sign-in.

:::caution
Do not publish the console on the public internet without TLS and network restrictions. See [Security](/operations/security/) and the [production checklist](/operations/production-checklist/).
:::

Team members (login `^[a-z][a-z0-9_-]{0,62}$`, roles `viewer` or `deployer`) are managed through the members API; versions and publications are attributed to `member:<login>` or `token:<id>`.

## Navigation

| Section | Pages |
| --- | --- |
| Projects (top) | Projects — shown only when the selected cell reports `standaloneContainers` |
| Compute | Workers, Apps (standalone containers, gated like Projects), Workflows, Browser Run (`browser` capability) |
| Observability | Logs, Operations, Live tail, Metrics, Analytics Engine (`analyticsEngine` capability) |
| Storage & Databases | KV, D1 SQL, R2 Object Storage, Queues, Durable Objects, Hyperdrive, Binding resources |
| Footer | Notifications, Alerts, Settings |
| Settings (second level) | Users, Cells, Hosts, Backups, API Keys, Audit log |

The root path `/` redirects to `/workers`. The `/kit/api` page probes the plane's endpoints and marks each as LIVE, PARTIAL, MISSING or ERROR, which is useful when you run a console and plane from different builds.

## Workers

Unless noted otherwise, everything on this page acts on the cell and team selected in the header — check those two selectors first if a worker or resource seems to be missing.

The list shows each worker with its status. Note that **Workers** here means Cloudflare-style Workers; the separate **Apps** entry (Compute section) is for standalone containers, not workers. Create a worker with **Create worker**. The source is a template (`hello`, `json-api`, `redirect`, `cron`, `durable-object`, `container`, `kv-d1`, `analytics-engine`, `r2`, `workflow` or `queue`) or a GitHub repository. A template deploy that was interrupted can be resumed.

A worker page has these tabs: Overview, Deployments, Logs, Cron, Variables, Bindings, Files, Domains, Analytics and Settings, plus a **Containers** tab when the cell reports `containers` and the active version declares `[[containers]]`. The header shows a status badge (ACTIVE, FAILED or neutral), a **Visit** link, a **Deploy** button and a menu with **Delete worker**. Deleting is immediate and cannot be undone.

### Deploy dialog

**Deploy** opens a dialog with a module selector and text editor, a modules manager, version settings (compatibility date and flags, limits, cache) and an asset directory. The **Activate on save** checkbox decides the result:

- Checked: the version is created, activated and published; the button reads **Deploy**. You should then see the new version marked ACTIVE in **Deployments**.
- Unchecked: the version is saved as a candidate only; the button reads **Save version**. Nothing serving changes until you activate it.

Compatibility flags are validated against the pinned runtime before a version is created (see [Compatibility](/reference/compatibility/)).

### Deployments

The table lists each version with Bundle, Created, Status (ACTIVE or inactive) and Publication (the acknowledgement status plus `rev N`). **Activate** on an older row rolls back to it.

Publication statuses are:

| Status | Meaning |
| --- | --- |
| PENDING | Published, no cell has acknowledged it yet. |
| PARTIAL | Some, but not all, tenants or cells have applied it. |
| APPLIED | The cell applied it. |
| SUPERSEDED | A newer revision replaced it. |

While the newest publication is neither APPLIED nor SUPERSEDED the page shows a **Rollout** banner and polls every few seconds. The banner distinguishes "The cell reported a rollout failure." (an ack reason or tenant failures exist) from "The cell has not reported this publication as applied yet." A **Publication history** block lists older publications. When a worker has more than one version, a version diff is available.

The publications API accepts `limit` (1 to 200), `workerId`, `before` and `includeSystem=true`. Periodic renewal rows with source `SYSTEM_RENEWAL` are hidden unless `includeSystem=true`.

### Logs

Worker logs with filters.

### Variables and secrets

| Section | Behavior |
| --- | --- |
| Environment variables | Plain values on `env`. Keys match `^[A-Za-z_][A-Za-z0-9_]{0,127}$`. |
| JSON variables | Typed values scoped to a version. Needs the cell `jsonBindings` capability, otherwise only saving a candidate is offered. |
| Secrets | Write-only; shown as dots after saving, never readable. |

**Copy as .env** exports variables. **Paste .env** opens "Paste .env into vars/secrets" and **Save entries** writes each entry; failed entries stay in the dialog so you can retry. **Add var**, **Add secret** and **Remove** work per key.

Each write publishes immediately; there is no separate redeploy step. A card shows "Saved - unpublished" before a revision exists, then "Revision N" with its acknowledgement status, polling while it is PENDING or PARTIAL. Use **Refresh** to poll again.

### Bindings

A table of Name, Type, Resource and Perms (read/write) for the active version, falling back to the newest version if none is active. Rows link to the resource: KV to its key browser, D1 to its database, R2 to its object browser, Queues to its queue and service bindings to the target worker. See [Bindings](/guides/bindings/).

### Files

A code editor over the deployed modules (text modules only), with a dirty marker per file. **Save & deploy** redeploys the full module set as ES modules, keeping the active version's bindings, then waits for the cell to apply it. The button shows "Deploying", "Converging", then "live - rev N" or "edge convergence pending - rev N" if the cell has not acknowledged within 60 seconds. With no deployed version the page shows "No deployed version yet."

### Domains

A table of hostnames, each tagged MANAGED or CUSTOM and DISABLED when routing is off. A worker with no hostnames is unreachable from the ingress.

- Managed hostnames have **Enable** and **Disable**.
- Custom hostnames show a TXT record, `_openflare.<hostname>`, with a token and its expiry (24 hours). Use **Verify DNS**, **Refresh challenge** and **Verify ownership**. After verification the page reads "DNS ownership verified - TLS untested". Remove a custom hostname with **Remove**.
- Invalid input is refused with "Enter a valid hostname like api.example.com".

Only verified and enabled hostnames are routed.

### Settings and API tokens

The Overview tab shows traffic and latency series and the worker's dependencies. The Settings tab holds Git deploy, environment (project and staging or production), execution limits, cache purges and **Worker API tokens**.

Tokens use the `ofw_` prefix with scopes `logs:read`, `metrics:read` and `code:deploy`. To create one, pick a label (1 to 80 characters), the scopes the job needs, and a required future expiry (at most 90 days ahead), then **Create**. Copy the secret immediately — it is shown once and cannot be read back. Revoke at any time from the same list. A `code:deploy` token can deploy only to its own worker. See [Deploy a worker](/guides/deploy-a-worker/#deploying-with-a-scoped-worker-token).

## Storage and databases

| Page | What you can do |
| --- | --- |
| KV | Create namespaces; browse keys by cursor with TTL and metadata; bulk write and delete. |
| D1 SQL | Create databases; run SQL and browse tables; apply migrations. |
| R2 Object Storage | Create buckets on the local backend or a proxy backend; browse objects (cursor paging, binary files, metadata, download, up to 4 MiB per object); test connection and rotate credentials. See [R2 storage backends](/guides/r2-storage/). |
| Queues | Queue pages with stats. |
| Durable Objects | Classes, migrations and alarms. |
| Hyperdrive | Hyperdrive configurations. |
| Binding resources | Vectorize, Secrets Store (with secret references), K2 and Flagship, plus cache purges. |
| Workflows | Declarations and settings. |

Resource pages show metric history windows of 1 hour, 24 hours and 7 days.

## Usage

The old `/usage` URL is a legacy redirect to Observability → Metrics, which embeds the team monthly usage panel (`TeamMonthlyUsage`, also on the Workspace page) against quotas. Each dimension has a status of `below`, `near` (80 percent or more), `at_limit` or `over`. Thresholds are advisory. Worker pages show traffic and latency series for 1 hour, 24 hours and 7 days.

## Settings and upgrade

The account Settings page covers team members, GitHub installations and an upgrade status panel. For GitHub deployments see [Git push deploy](/docker/git-push-deploy/); for installation upgrades see [Upgrades](/operations/upgrades/).

## Not in the console

Follower restore and some CLI-only resource families are not exposed as online console features; use the [CLI](/reference/cli/). (D1 Time Travel is available from the D1 database page.)

**Next:** [Deploy a worker](/guides/deploy-a-worker/) to ship code from the CLI, [Bindings](/guides/bindings/) for what each binding type does, or [Management API](/guides/management-api/) to script what the console does by hand.
