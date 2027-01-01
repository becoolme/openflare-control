# Console

`apps/console` is the OpenFlare web console: a Nuxt-generated static SPA plus a
tiny Node service that serves it and proxies the plane API on the same origin.

## Service shape

```text
browser ──▶ console:8788
              ├─ /sign-in, /_nuxt/*             sign-in page and static bundle (public)
              ├─ /setup, /forgot-password,      account pages (public)
              │  /invite/*, /reset-password/*
              ├─ /workers, /d1, ...             SPA pages (signed-in sessions only)
              ├─ /console-healthz               liveness
              ├─ /console-auth/state            which sign-in mode is active
              └─ /api/v1/*                      proxy to PLANE_URL with the
                                                session (`Authorization: Session …`;
                                                /api/internal/* is never exposed)
```

- The browser never receives the management token or its session token. The
  console server keeps the session token in an HttpOnly cookie and forwards it
  to the plane, which authorizes every request as the signed-in principal.
- `CONSOLE_AUTH_PASSWORD` (at least 16 characters) is the administrator's
  sign-in password. The **plane** verifies it, so both the plane and the
  console read it (`CONSOLE_AUTH_PASSWORD` or `CONSOLE_AUTH_PASSWORD_FILE`).
  The plane refuses to boot when it is a common or predictable password (the
  same check setup passwords get), so an existing weak value must be replaced
  before upgrading.
  Every request except `/console-healthz`, `/console-auth/state`, the sign-in
  and account pages, the account routes below and the static bundle needs a
  session.
- No CORS configuration is needed because the UI and API are same-origin.
- `PLANE_URL` defaults to `http://127.0.0.1:8787`.
- `PLANE_ADMIN_TOKEN` is required and at least 32 characters — the plane
  refuses to boot otherwise. Cell pull auth is per-cell
  (`POST /api/v1/cells/:cellId/token`), not a shared token.
- Static output is `apps/console/.output/public`; the Docker image copies it to
  `/app/public`.

## API type contract

`app/composables/useConsoleApi.ts` is the Console's only runtime API layer; it
declares the request and response shapes pages consume. The Plane publishes
`docs/openapi.json`, and `scripts/generate-console-openapi-types.mjs` generates
`app/types/generated/plane-openapi.v1.ts` from it.

The generated schema is the source of truth for resources that have a
published component. `app/types/console-openapi-contract.ts` asserts the
assignment between each generated schema and its Console type, and `nuxi
typecheck` checks those assertions. `test/openapi-generated-contract.test.ts`
requires every exported Console API type to be either schema-backed in that
file or listed there as console-only. Add a contract entry when a published
schema gains a Console consumer; keep console-only shapes explicit with the
reason they have no schema.

There is no generated operation client: the Console server proxies calls and
`useConsoleApi.ts` owns the request paths and bodies, so
`pnpm contract:console-types` regenerates only the schema types. The retired
`plane-openapi-client.v1.ts` artifact must not be reintroduced unless the
client is actually adopted; the generated-directory check rejects orphaned
files there.

Path drift is checked mechanically instead. `pnpm check:console-api-paths`
parses the TypeScript and Vue script blocks under `app/`, constant-folds local
string concatenation, template literals and local path helpers, and compares
each construction with `docs/openapi.json` segment by segment. Dynamic scalar
parameters must occupy complete path segments and are normally written through
`encodeURIComponent`/`enc`; when one runtime value intentionally expands to
several segments (for example a composite key), split and encode those
segments at the construction site rather than interpolating the composite as
one segment. Adjacent dynamic values without a separator are rejected because
the runtime segment count is unknown. Shared base paths must be prefixes of a
published operation. When a shared component receives only a pre-built base
path, the check anchors the remaining static suffix against OpenAPI path
endings; the base itself is checked where it is constructed. Query strings do
not take part in operation matching.

`/api/update/*` is the deliberate exception: those browser-facing routes are
proxied by the Console server to the updater sidecar rather than published as
Plane management operations. Every such exemption is listed with its reason
and server-side evidence in `scripts/lib/console-api-paths.mjs`; adding a new
updater route requires an explicit entry there. A path literal that is
deliberately displayed as unavailable, rather than requested, needs a
reasoned non-request exemption in the same file; an actual request to that
path is still checked.

## Sign-in and sessions

Browsers sign in on `/sign-in`:

- **Administrator:** login `admin` and `CONSOLE_AUTH_PASSWORD`. The session
  has the installation administrator's permissions.
- **Team member:** the member login and the `ofm_` credential issued in
  Settings → Team members. The session has exactly that member's team roles;
  member sessions only load `/workspace`.

The console posts the credentials to the plane (`POST /api/v1/auth/sign-in`),
which returns a one-time `ofs_` session token and stores only its SHA-256. The
console puts the token in a cookie and never shows it to the page:

| Origin                                        | Cookie                                                               |
| --------------------------------------------- | -------------------------------------------------------------------- |
| HTTPS (TLS socket, or a trusted proxy)        | `__Host-of_session`; `HttpOnly; Secure; SameSite=Strict; Path=/`     |
| Plain HTTP on `localhost`/`127.0.0.0/8`/`::1` | `of_session`; `HttpOnly; SameSite=Strict; Path=/` (development only) |
| Any other plain-HTTP origin                   | sign-in refused with `400 OF_CONSOLE_INSECURE_ORIGIN`                |

The browser's `Origin` decides as well as the `Host` header: an `https:`
Origin always gets `__Host-of_session`, and the plain `of_session` cookie
needs both a loopback Host and (when the request has one) a loopback `http:`
Origin. An HTTPS console only ever reads `__Host-of_session`; a plain
`of_session` (which a sibling subdomain could plant) is ignored there.

- Sessions end after 12 hours idle (`PLANE_CONSOLE_SESSION_IDLE_TTL_S`) or 7
  days in total (`PLANE_CONSOLE_SESSION_TTL_S`), whichever comes first. Both
  are plane settings in seconds.
- Sign-out, revoking a session (Settings → Sign-in sessions, or Workspace for
  members) and rotating or revoking a member credential take effect on the
  next request. Changing `CONSOLE_AUTH_PASSWORD` (or `PLANE_ADMIN_TOKEN`)
  ends every admin session once the plane restarts with the new value. A signed-out navigation is redirected to
  `/sign-in?next=<page>`; an API call gets `401 OF_SESSION_REQUIRED` or
  `OF_SESSION_INVALID`.
- Every state-changing request, including sign-in and sign-out, must carry
  `x-openflare-console-request: 1`; the console answers `403` without it.
- Failed sign-ins are limited per login at one client address, and per
  client address (IPv6 per /64): after five failures in five minutes the
  plane answers `429` with `Retry-After`. The lockout starts at one minute
  and doubles up to one hour. Failures elsewhere do not lock a user out from
  their own address. Across all addresses, 50 failures for one login within
  an hour lock that login everywhere for 15 minutes (doubling up to an hour).
  The limits are kept in the plane process's memory.
- Sign-out is only reported once the plane confirms the revocation (or
  positively rejects the token as dead). A plane failure answers a 502
  `OF_SIGN_OUT_FAILED` and keeps the cookie so the user can retry —
  claiming success there would leave a stolen token usable for the rest
  of the session lifetime. Likewise, a sign-in that replaces a previous
  session only receives its new cookie once the plane confirms the
  previous session ended; otherwise it answers 502 `OF_SIGN_IN_FAILED`,
  issues no new cookie, and keeps the previous cookie so the user can
  retry.
- Sign-ins, failures, sign-outs and revocations are recorded in the audit log
  as `auth.sign_in`, `auth.sign_in_failed`, `auth.sign_out` and
  `auth.session.revoked`.

Behind a TLS reverse proxy, set `CONSOLE_TRUST_PROXY=true` so the console
reads `X-Forwarded-Proto` (to issue the Secure cookie) and the last
`X-Forwarded-For` hop (for the session's address, the sign-in rate limit and
the per-address second-factor limit). Only set it when the proxy overwrites
those headers and the console port is not reachable around it; otherwise a
client can choose its own address for every attempt. The all-in-one compose file sets it for its Traefik
edge. Responses in secure-cookie mode (a TLS socket, a trusted proxy's
`X-Forwarded-Proto: https`, or an `https:` Origin) also carry
`Strict-Transport-Security: max-age=31536000`; plain-HTTP loopback development
responses do not. Console-served responses carry a restrictive
`Content-Security-Policy` (same-origin by default, with hashes for the built
SPA's inline scripts); replacing the built SPA files requires restarting the
console so the new hashes are collected.

### Setup, invitations and password resets

Settings → **Users** lists console users and pending invitations. Owners
and admins create and revoke invitations (optionally with a team grant for a
member), issue an administrator password-reset link for a user, change a
user's role, disable or enable an account, edit its email or display name,
and rename its login. Role changes, disabling, renaming and password-reset
links confirm first; changing your own role, changing the last enabled
owner's role, and disabling yourself or the last enabled owner are warned
about or blocked. A new link is shown once, in a dialog that keeps it only in
the page's memory; it is not listed again.

The signed-out pages are `/setup` (first-run owner setup), `/forgot-password`,
`/invite/<token>` and `/reset-password/<token>`. Any single-segment token
renders its page, so a malformed or truncated link shows the page's own
invalid-link message instead of a sign-in redirect. Their API calls are
relayed to the plane without a session, only for exactly these routes (on
the path the plane routes): `GET /api/v1/setup`, `POST /api/v1/setup/verify`,
`POST /api/v1/setup/complete`, `POST /api/v1/invites/inspect`,
`POST /api/v1/invites/accept`, `POST /api/v1/auth/password-reset` and
`POST /api/v1/auth/password-reset/complete`. The console builds fresh headers
for the relay (the admin token, so the plane trusts the relayed browser
address for its per-address limits); the browser's cookie and credentials are
never forwarded. POSTs need the console request header.

Account-link tokens are bearer secrets:

- Pages under `/invite…` and `/reset-password…` (matched after
  percent-decoding and slash collapsing) are served with
  `Referrer-Policy: no-referrer`, as is the sign-in redirect for a malformed
  path in that namespace.
- Such a path is never copied into a sign-in `next` target, by the server's
  redirect or the page's own sign-in links, including spellings that only
  reach the namespace after dot-segment normalization. An existing user who
  must sign in before accepting an invitation does so in a new tab on plain
  `/sign-in`; the invitation tab checks the session again when it regains
  focus. Tokens are never written to browser storage.
- The routes whose body carries a password or a one-time token
  (`setup/verify`, `setup/complete`, `invites/inspect`, `invites/accept`,
  `auth/password-reset/complete`) are refused on plain HTTP to a non-loopback
  host with the same 400 `OF_CONSOLE_INSECURE_ORIGIN` as sign-in.
- Password-policy refusals (`OF_PASSWORD_WEAK`) are shown as localized
  messages; plane wording is never echoed.

### Two-factor authentication

Settings → Two-factor authentication (Workspace for members) adds passkeys,
an authenticator app, or both. The first factor of either kind issues 10
recovery codes; the console shows them once, with **Copy** and **Download**.
The plane keeps only their hashes; Settings shows how many are left.

Authenticator app:

1. **Set up authenticator app** asks for your current password (members:
   your member credential), then shows a QR code and the key as text. The
   setup expires after 10 minutes.
2. Enter the 6-digit code from the app and select **Turn on**. The console
   replaces the session cookie with a new one.

Passkeys (needs `CONSOLE_PUBLIC_ORIGIN`, below):

1. **Add passkey** asks for a name (for example "Alice laptop": the admin
   login is shared, so the name tells operators apart in the audit log) and
   your current password, then opens the browser's passkey prompt. The
   authenticator must verify you (PIN, fingerprint or face). The console then
   replaces the session cookie with a new one.
2. Add several passkeys (up to 20), for example one per device. **Rename**
   changes a name; **Remove** removes one.

**Regenerate recovery codes** and each **Remove** ask for a proof first: a
passkey, a code from the app, or a recovery code. Removing the last factor
also deletes the recovery codes and signs out your other sessions; removing
one of several does neither.

With a factor enrolled, sign-in has a second step after the password. The
console offers the passkey first when you have one and this browser can use
it, then the authenticator app, then **Use a recovery code**. Each recovery
code works once. Until that step succeeds the session can only finish or cancel
the sign-in: pages redirect back to `/sign-in` and API calls get
`403 OF_SECOND_FACTOR_REQUIRED`. A successful verification replaces the
session cookie with a new one. Failed codes are limited per client address
(`429` with `Retry-After`): failures at another address do not lock yours.
There is also an account-wide ceiling (50 failures an hour across all
addresses, then a lock from 15 minutes up to a day) that does lock every
address, yours included. When it trips, the plane sends the
`auth.second_factor.locked` notification: someone has the password, so
change it (for a member, rotate the member credential).

**Sign in with a passkey** on the sign-in page skips the login, the password
and the second step: pick a passkey in the browser's prompt (or, where the
browser offers it, in the login field's autofill) and the console signs you in
with a fully verified session, the same as password plus second factor. It
needs `CONSOLE_PUBLIC_ORIGIN` and a passkey the authenticator saved as
discoverable. Passkeys are added with discoverable storage _preferred_, not
required, so some security keys keep a passkey that only works as the second
factor; when the browser finds no passkey for the console, sign in with the
password and use it there. A disabled account cannot sign in this way. Failed
passkey sign-ins count against the same limits as wrong passwords: a client
address that keeps failing gets `429` with `Retry-After`, and one login that
keeps failing across addresses is locked. The audit log records these
sign-ins as `auth.sign_in` (and refusals as `auth.sign_in_failed`) with
`method: passkey` and the passkey's name. Each challenge is good for one
attempt within five minutes.

Once a member turns on two-factor authentication, the member credential only
signs in here. API calls with it as a Bearer token get
`403 OF_MEMBER_CREDENTIAL_REQUIRES_SESSION`, the MCP authorize page refuses
it, and MCP clients authorized with it are disconnected. For scripts, create a member API key (`ofp_`) in the **API keys** panel,
limited to the teams and scopes needed.
API keys and the admin token are not asked for a code.

#### Member API keys

Members manage personal automation keys in Workspace → Security → **API keys**.
Creation asks for the current member credential when the member has no second
factor; with a factor it requires a verified session and may ask for the shared
step-up confirmation. The plaintext `ofp_` key is shown once. Keys require an
expiry and can be restricted to a subset of the member's teams and the
member-usable resource scopes (see
[management-api.md](management-api.md#member-api-keys)). They never become
broader than the member's current access, and revoking a key, removing a team,
changing a role or disabling/resetting the member takes effect immediately.

The administrator sets the limits in Settings → Platform → **Member API keys**:
whether members may use keys at all, the longest lifetime and how many active
keys each member may hold. Turning keys off also stops existing ones until it
is turned on again. The same panel lists every member's keys and can revoke
them.

#### Profile and password

**Profile and password** in Settings → Account (Workspace for members) changes
your own display name, email and password. A new email needs the current
password. A new password keeps the current session and ends every other one. An
administrator's own API keys are revoked with it; a member's API keys keep
working until revoked.

#### Passkeys and `CONSOLE_PUBLIC_ORIGIN`

A passkey is bound to one site: `CONSOLE_PUBLIC_ORIGIN` on the control plane,
the console's origin exactly as the browser's address bar shows it, for
example `https://console.example.com` (no path). The all-in-one deployment
defaults it to `https://<OPENFLARE_CONSOLE_HOST>`; set it yourself when
browsers open the console at another address. It is never taken from the
request, which a forged host header could steer. Its
host is the WebAuthn relying party ID, and the plane accepts passkey
responses only from that origin. It must be `https://`, or `http://localhost`
(and `*.localhost`) for development; IP addresses cannot hold passkeys. When
it is unset, Settings and the sign-in screen hide passkeys and say why, and
Settings shows the line to add for the address the page is open at; when
it is set but invalid, the plane refuses to start. The console also hides
passkeys, with a reason, on a page that is not a secure context, in a browser
without WebAuthn, or when it is opened at another address than
`CONSOLE_PUBLIC_ORIGIN`.

**Changing `CONSOLE_PUBLIC_ORIGIN` changes the relying party ID**, so every
existing passkey stops working: browsers offer it only on the old origin. A
user who has an authenticator app or a recovery code signs in with it, removes
the old passkeys and adds new ones. A user whose only factor is a passkey and
who has no recovery code left is locked out: the administrator resets a
member (Users → the member's menu → **Reset two-factor**, or
`DELETE /api/v1/members/{login}/mfa`), and the admin's own factor is
cleared with the break-glass command in
[operations.md](operations.md#admin-second-factor-break-glass). Before moving
the console, make sure everyone has a recovery code or a second kind of
factor.

The plane keeps each passkey's public key, credential ID and signature
counter, never anything secret. A counter that goes backwards (a sign of a
cloned authenticator) is refused, except for authenticators that always
report zero, as synced passkeys do. Challenges are kept by the plane, valid
for 5 minutes, bound to the session and purpose that asked, and used once.

The administrator can reset a member who lost every factor
(Users → the member's menu → **Reset two-factor**, or
`DELETE /api/v1/members/{login}/mfa`, which removes the app, passkeys and
recovery codes), which also ends that member's sessions. An administrator who lost the app and every recovery code uses the
break-glass command in [operations.md](operations.md#admin-second-factor-break-glass).

### Step-up: "Confirm it's you"

With a factor enrolled, some management actions ask for it again before
they run. When the plane answers `403 OF_STEP_UP_REQUIRED`, the console opens
one shared **Confirm it's you** dialog naming the action (for example
"Delete a worker") and offers a passkey first, then the authenticator app,
then a recovery code. After a successful confirmation the console retries the
request once; cancelling leaves the action undone and shows
"Not confirmed: … was cancelled." Requests waiting behind the dialog are
confirmed one at a time; a confirmation also lets waiting actions in the
grace window through.

The administrator chooses what asks, in Settings → **Step-up**:

- **Preset**: Recommended (identity, credentials, secrets, destructive data
  and installation changes), Strict (every change) or Off (only the
  always-protected actions). A preset resets every action; changing one
  action afterwards shows **Custom**.
- **Per action**, grouped by category: **Off**, **Within grace** (a
  confirmation in the last few minutes covers it) or **Every time** (each
  request asks, and the confirmation covers that one request). Actions marked
  **Always protected** (changing this policy, adding or removing a factor,
  regenerating recovery codes, resetting a member's factor) cannot be Off.
- **Grace minutes** (1–60, default 5).
- **Require a second factor**: not required, for the admin, or for everyone.
  A session that must enroll can only reach the security settings until it
  adds a factor; the console sends it to Settings → Two-factor
  authentication.
- **Ask for the second factor at sign-in** (on by default). Turned off, sign-in
  takes the password alone and protected actions still ask.
- **Let member credentials run protected actions without a step-up.** A
  member's `ofm_` credential used as a Bearer token cannot answer the dialog,
  so protected actions refuse it unless this is on.

Saving the policy is itself always protected, so the dialog asks first. The
admin token, API keys, worker tokens and MCP clients are never asked: issuing
each of them is protected instead.

### Legacy Basic auth (deprecated)

`CONSOLE_LEGACY_BASIC_AUTH=true` restores the previous HTTP Basic gate
(`admin:<CONSOLE_AUTH_PASSWORD>`, or `<login>:<ofm_ credential>` for members)
for one transition period. The console then injects the admin token for the
administrator as before, shows a deprecation banner, and has no sign-out or
session revocation. Unset it to switch to sign-in sessions. The mode will be
removed in a later release. Basic auth stops working for any login with a second factor, since a
browser prompt cannot carry the code: the console answers `401` until the
factor is removed or `CONSOLE_LEGACY_BASIC_AUTH` is unset.

When the plane is upgraded before the console, the plane also refuses
console-marked mutations (`x-openflare-console-request`) from a console that
predates the legacy Basic marker (`x-openflare-legacy-basic`), so factor
enrollment closes that path without waiting for the console update. Those
older consoles do not mark GET requests, however. If legacy Basic is enabled
and the admin has a factor, upgrade the console before or together with the
plane so unmarked reads are covered too.

## Worker API tokens

In **Worker → Settings → Worker API tokens**, choose a label, expiry and permissions. Copy the generated bearer once. CI can call the same `/api/v1` origin as the console with this token. The plane enforces the token’s Worker and granted operations. The browser itself uses a sign-in session (see above).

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

For subsequent releases, use the returned active version as `baseVersionId` (either its `versionId` or its `rowId` UUID). A stale base returns 409. To follow a publication, read `/deployment-state?revision={revision}` on that Worker.

## Run it

Docker Compose starts Postgres, the plane and the console:

```sh
export PLANE_ADMIN_TOKEN="$(openssl rand -hex 32)"
export PLANE_SIGNING_SECRET="$(openssl rand -hex 32)"
export PLANE_SECRETS_KEY="$(openssl rand -hex 32)"
export CONSOLE_AUTH_PASSWORD="$(openssl rand -hex 16)"
export POSTGRES_PASSWORD="$(openssl rand -hex 16)"
docker compose up -d --build
# UI:    http://127.0.0.1:8788  (sign in as admin with $CONSOLE_AUTH_PASSWORD)
# Plane: http://127.0.0.1:8787
# All three ports bind loopback by default; PLANE_BIND / CONSOLE_BIND /
# POSTGRES_BIND expose them deliberately when needed.
```

Local development:

```sh
pnpm --filter openflare-plane build
# the plane needs CONSOLE_AUTH_PASSWORD too: it verifies the admin sign-in
pnpm --filter openflare-console dev          # Nuxt dev server
# or serve the generated build through the proxy:
pnpm --filter openflare-console build
PLANE_URL=http://127.0.0.1:8787 PLANE_ADMIN_TOKEN=... \
  CONSOLE_AUTH_PASSWORD=... node apps/console/server/main.mjs
```

The console is also part of the real Docker and kind e2e runs: the scripts
assert the UI returns HTML and that `/api/v1/cells` is reachable through the
proxy.

Browser e2e tests launch Chromium, Firefox and WebKit. Install all three before
running the console suite:

```sh
pnpm --filter openflare-console exec playwright install --with-deps chromium firefox webkit
```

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

The DO detail page also lists active pre-deploy snapshots and offers the two-step
restore through the asynchronous cell operations documented in the management API.

Create/delete forms, metrics panels and detail-page charts are still design
shells. The `/kit/api` page is the authoritative gap list; it probes the live
API and marks each surface `LIVE`, `MISSING` or `ERROR`.

## APIs added for the console

- Teams + quotas (`/teams`).
- Hyperdrive metadata + binding identity (`/hyperdrive`).
- Runtime cell report ingest (`POST /api/internal/.../of/metrics`) carrying
  request/error/latency/CPU/cold-start deltas, D1/queue stats and
  Workflow/DO instance files. Replays are idempotent per `(cell, sampledAt)`.
  Every worker, tenant, container and D1 database named in a report must belong
  to the authenticated cell at its sample time; entries that do not are dropped
  before storage and counted in the response. A report timestamp more than five
  minutes ahead or six hours behind the plane's clock is refused.
- D1/R2/queue/workflow/DO stats endpoints — real data-plane values from the
  report (R2 on demand via a read-only `R2_STATS` cell op).
- Live workflow/DO instance listings (engine class-dir sqlite stems).

Queue ACK counts, persisted Workflow state counts and storage-active DO counts now
come from Runtime reports. Older Runtime versions still return unknown values;
see [statistic semantics and rollout](runtime-live-statistics.md).

## Remaining intentional gaps (visible in `/kit/api`)

- User identity/profile (`/me`) — the shell team/user chrome is still static.

Adding an endpoint should be paired with replacing the corresponding static
panel; `/kit/api` marks these as `PARTIAL` rather than hiding them.

### Create and install a GitHub App

In **Settings → GitHub App**, create an App through GitHub's manifest flow or connect an existing App, then use **Install** to install it on an account. The plane seals the App credentials and never returns them; see [Create and install a GitHub App](github-app.md) for permissions, the callback `state` rules and key rotation.

The installer-provided App credentials remain a one-time import fallback. Existing deployments keep working after upgrade without manual steps.

In **Settings → GitHub installations**, **Find installations** lists the stored App's installations as a recovery path, and **Add installation** remains available for legacy installer-managed credentials. Existing teams using the same App share its configured key references.

In **Settings → GitLab/Gitea connections**, add or edit a self-hosted forge connection. The base URL is immutable after creation; moving a token to another host requires a new connection. Access tokens are write-only, and the plane-generated webhook secret is shown once after creation or rotation so it can be copied into the forge. Suspension pauses claiming its deployment jobs without deleting the stored credential metadata.

In **Workers → Create worker**, set **Source** to **GitHub repository**. Choose the installation, repository and branch. Set the root directory and any install or build commands, then select **Create and queue build**. Worker Settings shows the first build and later pushes. To connect an existing Worker, open **Settings → GitHub deployments → Browse repositories**. Manual repository and branch fields remain available for installations with an older runner.

The all-in-one `gitdeploy` profile runs the catalog on the private plane–runner network for legacy installations. Console-managed Apps are cataloged directly by the plane with a short-lived installation token, so a fresh install does not need `PLANE_GIT_CATALOG_URL` or a mounted key in the runner. For a separate runner with legacy credentials, set `GIT_RUNNER_CATALOG_PORT` on the runner and `PLANE_GIT_CATALOG_URL` on the plane to the corresponding internal `/catalog` URL. Both services need the same scoped runner token. The runner requests GitHub metadata access to list installation repositories, then contents-read access restricted to the selected repository to list branches. [Installation repositories](https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-app-installation) · [Repository branches](https://docs.github.com/en/rest/branches/branches#list-branches)

### Git build variables and secrets

Use **Add build variable** during Git import or **Worker Settings → Git build variables and secrets** on a connected Worker. The next push or redeploy snapshots the current values. Existing queued jobs and retries retain their original inputs. Changing the installation, repository, branch or root directory clears the settings for subsequent jobs.

The install command, build command and artifact build run with these variables in the container. Worker runtime bindings are configured separately. Repository code can deliberately write environment values into its output artifacts. The runner masks literal secret values and their URL-encoded, JSON-escaped and base64 forms in build diagnostics, disables Docker's persistent output log for secret-bearing builds, and omits clipped streams that could contain a partial secret. Upgrade the runner along with the plane to execute jobs that use this feature. [Cloudflare build environment](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/#build-variables-and-secrets)

### App build variables and secrets

For an app image build, open **Apps → {app} → Settings → Build variables and secrets**. The plane stores the set sealed on the app and does not copy it onto a build job row. When a runner claims a build, the plane decrypts the current set into that claim's memory-only `buildEnvironment` block. Editing the set therefore affects builds claimed after the edit, including a build that was already queued but had not been claimed yet.

The runner passes every entry to BuildKit through its secret-input channel, as a file outside the build context. A Dockerfile reads one explicitly, for example `RUN --mount=type=secret,id=NPM_TOKEN ./build-with-token.sh`; BuildKit exposes it at `/run/secrets/NPM_TOKEN` for that command only. Entries are not passed as build arguments or environment variables, and a build must never copy one into an `ARG`, `ENV`, label or image layer. The **Secret** flag does not change this delivery channel; it changes readback and redaction. Non-secret values remain readable in the editor. Secret values are write-only: the editor shows **Stored secret** but never the value, and the runner redacts them from build diagnostics. Leaving a stored secret's value blank keeps it, entering a value replaces it, and removing the row deletes it when the whole set is saved.

Saving replaces the whole set and is checked against the revision the editor loaded. If someone else saves first, the console reloads the latest values and shows a revision conflict; review the reloaded entries before saving again. When the step-up policy protects this action, **Confirm it's you** opens before the save; after confirmation the console retries the save with the same revision header. A viewer member can read the list but cannot save it.

Public Dockerfile inputs are supplied separately as build arguments when a build is enqueued. Build arguments can appear in image metadata, so never put secrets in them. If a build argument and a secret build variable share a name, the plane rejects the deployment request with `400 OF_BUILD_ARG_SECRET_COLLISION` while enqueueing the build, before creating the deployment or build rows. This check cannot run when the build environment is saved, because build arguments arrive with each deployment. If the secret is added while a build is already queued, that build instead fails when it is claimed with the same error code. Rename either the argument or the secret and deploy again.

## Features

Administrators switch optional platform features for the installation on
**Settings → Features** (`/settings/features`); team owners hide team-scoped
primitives for their own teams in the **Team features** panel on `/workspace`.
Navigation entries and pages owned by an off feature disappear, and direct links
land on `/feature-off`. The registry, scopes, instance ceiling and API are
described in [runtime settings](runtime-settings.md#feature-overrides) and on the
docs site page `docs-site/src/content/docs/operations/features.md`.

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

## Localization

The console ships in English, Simplified Chinese and Traditional Chinese
(Taiwan). Message catalogs live in `apps/console/app/locales/`, the language choice is saved in localStorage, and
the first visit follows the browser language. See
[console localization](console-i18n.md) for the architecture, the English-only
source policy and the steps to add a locale.
