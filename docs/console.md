# Console

`apps/console` is the OpenFlare web console: a Nuxt-generated static SPA plus a
tiny Node service that serves it and proxies the plane API on the same origin.

## Service shape

```text
browser ──▶ console:8788
              ├─ /_nuxt/*, /workers, /d1, ...   static SPA (200.html fallback)
              ├─ /console-healthz               liveness
              └─ /api/v1/*                      proxy to PLANE_URL
                                                (server injects the admin token;
                                                /api/internal/* is never exposed)
```

- The browser never receives the management token; it is injected by
  `apps/console/server/main.mjs`.
- `CONSOLE_AUTH_PASSWORD` is required and at least 16 characters — every
  request except `/console-healthz` needs HTTP Basic (`admin:<password>`). The
  console is a full management gateway, so it never serves an unauthenticated
  request.
- No CORS configuration is needed because the UI and API are same-origin.
- `PLANE_URL` defaults to `http://127.0.0.1:8787`.
- `PLANE_ADMIN_TOKEN` is required and at least 32 characters — the plane
  refuses to boot otherwise. Cell pull auth is per-cell
  (`POST /api/v1/cells/:cellId/token`), not a shared token.
- Static output is `apps/console/.output/public`; the Docker image copies it to
  `/app/public`.

## Worker API tokens

In **Worker → Settings → Worker API tokens**, choose a label, expiry and permissions. Copy the generated bearer once. CI can call the same `/api/v1` origin as the console with this token. The plane enforces the token’s Worker and granted operations. The normal browser session uses the configured administrator credentials.

For a code deployment, set `WORKER_API` to the full `/api/v1/cells/{cell}/teams/{team}/workers/{worker}` URL and supply the token through the CI secret store. Read the active version before preparing the request.

```sh
curl --fail-with-body -H "Authorization: Bearer ${OF_WORKER_TOKEN}" "${WORKER_API}/deployment-state"
curl --fail-with-body -H "Authorization: Bearer ${OF_WORKER_TOKEN}" \
  -H 'Content-Type: application/json' --data-binary @release.json "${WORKER_API}/deploy-source"
```

For a first deployment, `release.json` can contain:

```json
{
  "baseVersionId": null,
  "mainModule": "main.js",
  "modules": [
    {
      "name": "main.js",
      "type": "esModule",
      "text": "export default {fetch(){return new Response('ok')}}"
    }
  ]
}
```

For subsequent releases, use the returned active version as `baseVersionId`. A stale base returns 409. To follow a publication, read `/deployment-state?revision={revision}` on that Worker.

## Run it

Docker Compose starts Postgres, the plane and the console:

```sh
export PLANE_ADMIN_TOKEN="$(openssl rand -hex 32)"
export PLANE_SIGNING_SECRET="$(openssl rand -hex 32)"
export PLANE_SECRETS_KEY="$(openssl rand -hex 32)"
export CONSOLE_AUTH_PASSWORD="$(openssl rand -hex 16)"
docker compose up -d --build
# UI:    http://127.0.0.1:8788  (Basic auth: admin / $CONSOLE_AUTH_PASSWORD)
# Plane: http://127.0.0.1:8787
# All three ports bind loopback by default; PLANE_BIND / CONSOLE_BIND /
# POSTGRES_BIND expose them deliberately when needed.
```

Local development:

```sh
pnpm --filter openflare-plane build
pnpm --filter openflare-console dev          # Nuxt dev server
# or serve the generated build through the proxy:
pnpm --filter openflare-console build
PLANE_URL=http://127.0.0.1:8787 PLANE_ADMIN_TOKEN=... \
  CONSOLE_AUTH_PASSWORD=... node apps/console/server/main.mjs
```

The console is also part of the real Docker and kind e2e runs: the scripts
assert the UI returns HTML and that `/api/v1/cells` is reachable through the
proxy.

## What is live

The console selects a cell from `GET /api/v1/cells` (top-bar selector) and the
list pages read live data:

| Page            | API                                                    |
| --------------- | ------------------------------------------------------ |
| Workers         | `GET /api/v1/cells/{cell}/workers`                     |
| D1              | `GET .../d1/databases`                                 |
| R2              | `GET .../r2/buckets`                                   |
| KV              | `GET .../kv/namespaces`                                |
| Queues          | `GET .../queues`                                       |
| Workflows       | `GET .../services`                                     |
| Durable Objects | workers + `GET .../workers/{name}/durable-objects`     |
| Hyperdrive      | `GET .../hyperdrive`                                   |
| Metrics         | `GET .../metrics` (runtime deltas, logs fallback)      |
| D1 detail       | `GET .../d1/databases/{id}/stats`                      |
| R2 detail       | `GET .../r2/buckets/{name}/stats` (`R2_STATS` op)      |
| Queue detail    | `GET .../queues/{id}/stats`                            |
| Workflow detail | `GET .../workflows/{name}/stats` + `/instances`        |
| DO detail       | `GET .../durable-objects/{class}/stats` + `/instances` |
| API coverage    | probes the endpoints live (`/kit/api`)                 |

Create/delete forms, metrics panels and detail-page charts are still design
shells. The `/kit/api` page is the authoritative gap list; it probes the live
API and marks each surface `LIVE`, `MISSING` or `ERROR`.

## APIs added for the console

- Teams + quotas (`/teams`).
- Hyperdrive metadata + binding identity (`/hyperdrive`).
- Runtime cell report ingest (`POST /api/internal/.../vrt/metrics`) carrying
  request/error/latency/CPU/cold-start deltas, D1/queue stats and
  Workflow/DO instance files. Replays are idempotent per `(cell, sampledAt)`.
- D1/R2/queue/workflow/DO stats endpoints — real data-plane values from the
  report (R2 on demand via a read-only `R2_STATS` cell op).
- Live workflow/DO instance listings (engine class-dir sqlite stems).

## Remaining intentional gaps (visible in `/kit/api`)

- Per-worker CPU/cold starts: the runtime reports CPU per tenant process and
  launches per pod, so a worker view is `null` rather than fake precision.
- Queue `delivered`: the counter lives in the cell-controller registry and is
  not part of the pod scrape yet.
- Workflow per-state counters (running/waiting/completed) and DO
  `activeInstances`: the engine has no status/liveness index; instance files
  are listed instead.
- User identity/profile (`/me`) — the shell team/user chrome is still static.

Adding an endpoint should be paired with replacing the corresponding static
panel; `/kit/api` marks these as `PARTIAL` rather than hiding them.

### Import a Worker from GitHub

In **Settings → GitHub installations → Add installation**, select **Find installations**, choose the account, and register it. Existing teams using the same App share its configured key references.

In **Workers → Create worker**, set **Source** to **GitHub repository**. Choose the installation, repository and branch. Set the root directory and any install or build commands, then select **Create and queue build**. Worker Settings shows the first build and later pushes. To connect an existing Worker, open **Settings → GitHub deployments → Browse repositories**. Manual repository and branch fields remain available for installations with an older runner.

The all-in-one `gitdeploy` profile runs the catalog on the private plane–runner network. For a separate runner, set `GIT_RUNNER_CATALOG_PORT` on the runner and `PLANE_GIT_CATALOG_URL` on the plane to the corresponding internal `/catalog` URL. Both services need the same scoped runner token. The runner requests GitHub metadata access to list installation repositories, then contents-read access restricted to the selected repository to list branches. [Installation repositories](https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-app-installation) · [Repository branches](https://docs.github.com/en/rest/branches/branches#list-branches)

### Git build variables and secrets

Use **Add build variable** during Git import or **Worker Settings → Git build variables and secrets** on a connected Worker. The next push or redeploy snapshots the current values. Existing queued jobs and retries retain their original inputs. Changing the installation, repository, branch or root directory clears the settings for subsequent jobs.

The install command, build command and artifact build run with these variables in the container. Worker runtime bindings are configured separately. Repository code can deliberately write environment values into its output artifacts. The runner masks literal secret values and their URL-encoded, JSON-escaped and base64 forms in build diagnostics, disables Docker's persistent output log for secret-bearing builds, and omits clipped streams that could contain a partial secret. Upgrade the runner along with the plane to execute jobs that use this feature. [Cloudflare build environment](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#build-variables-and-secrets)

## Browser Run

The left navigation contains **Browser Run** on cells that report the `browser`
capability. The page separates two concepts:

- Cloudflare-compatible tenant usage: attach/rename/remove the singleton
  `[browser]` binding on ordinary Workers and call it with
  `puppeteer.launch(env.BROWSER)`.
- Control-plane Quick Actions (`content`, `screenshot`, `pdf`) through the
  reserved per-team runner `sys-browser-run-runner`.

Quick Actions require the cell-reported `browserRun` execution capability and
the runner's deterministic internal route. The page renders the bounded op
result returned by the unified op API. The run table is explicitly scoped to
control-plane-initiated operations; user-initiated CDP sessions are not
inventoried there.

The first orphaned implementation included a convenience "session probe"
Worker whose public probe endpoints could acquire and drive browser sessions
without their own authentication. That probe is deliberately not part of the
shipped UI: it would turn any managed public hostname into a browser-control
proxy. Binding-level verification should instead be performed by an ordinary
tenant Worker with application-controlled authentication.
