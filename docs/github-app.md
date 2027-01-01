# Create and install a GitHub App from the console

Status: implemented for GitHub.com Apps. This replaces the installer-only App
setup. The installer can still import an existing App once; after that the
console owns creation, connection, installation and key rotation.

## Why the flow lives in the console

The App is part of the control plane, not of one host's install files. Creating
it from the console lets an operator:

- create a new App through GitHub's App Manifest flow,
- connect an App that already exists,
- install it on a personal account or an organization, and
- rotate its private key without editing a file on the server.

The installer still needs the public webhook hostname (`OPENFLARE_GITHUB_WEBHOOK_HOST`,
rendered as `PLANE_GITHUB_WEBHOOK_URL` for the plane), because GitHub needs a
public webhook URL before the App exists. No App id, private key file or
webhook secret file is required for a fresh install. An existing deployment
that predates this setting can add `PLANE_GITHUB_WEBHOOK_URL` (for example
`https://hooks.example.com/api/integrations/github/webhook`); without it the
manifest endpoint answers `409 OF_GITHUB_WEBHOOK_URL_NOT_CONFIGURED` and
existing installations and bindings keep working.

## Create an App (manifest flow)

1. Sign in to the console as the admin.
2. Open **Settings → GitHub App → Create GitHub App**.
3. Choose a personal account or an organization. For an organization, enter its
   login.
4. Continue to GitHub. The App creation form is pre-filled with:
   - name `openflare-<console-host-label>`, which the operator may edit on
     GitHub;
   - the console origin as the App URL;
   - the public webhook endpoint;
   - the plane manifest and install callbacks;
   - `setup_on_update: true`;
   - `public: false`;
   - permissions `metadata: read`, `contents: read`, `statuses: write` and
     `pull_requests: read`;
   - events `push` and `pull_request`.
5. Create the App on GitHub. GitHub redirects back with a one-hour `code` and
   the `state` value.

The plane redeems `state` once, exchanges the code server-side with
`POST /app-manifests/{code}/conversions`, and seals the returned `pem`,
`webhook_secret`, `client_id` and `client_secret`. The conversion response and
the code are never logged.

## Connect an existing App

Use **Settings → GitHub App → Connect existing** for an App created by hand or
when organization policy forbids manifest creation. The form takes the App id,
the private key (`.pem`) and the webhook secret; client id and client secret are
optional. The plane signs an App JWT and calls `GET /app` before saving, then
derives the slug and owner from GitHub. A wrong id/key pair is rejected without
storing anything.

## Install the App

Use **Install** on the App row. The plane verifies the stored slug and owner with
`GET /app`, then opens

```text
https://github.com/apps/<slug>/installations/new?state=<state>
```

GitHub redirects to the plane install callback with `installation_id`,
`setup_action` and `state`. The plane consumes the state, calls
`GET /app/installations/{id}` with the App JWT, confirms that the installation
belongs to this App, and registers the installation with no typed ids or secret
references. `setup_action=update` refreshes the repository selection;
`setup_action=request` returns to the console with a pending-request notice
until an organization owner approves it.

**Find installations** remains available as a recovery path and lists only the
stored App's installations.

## Credential storage and trust boundary

- `pem`, `webhook_secret` and `client_secret` are encrypted with the plane
  secrets cipher (`PLANE_SECRETS_KEY`), the same mechanism used for build
  environments. No API returns them; reads expose only the App id, slug, owner,
  account and status.
- The `git-runner` no longer needs a mounted App key for new installations. On
  claim it asks the plane for a short-lived installation token, scoped to the
  job's repository with `contents: read` and `statuses: write`. The request
  carries the job id and runner id; the plane refuses it with 403 and an audit
  event unless that job is still claimed by the runner under a live lease for
  the same installation and repository. A commit-status delivery, which is
  often sent after its job has finished, asks with its own claimed delivery id
  instead and is checked the same way against that delivery's lease.
- Plane-side GitHub calls (detection preview, bind-time repository check, push
  compare, catalog and installation management) use the stored key directly.
- A plane compromise now yields GitHub App access. The plane already holds the
  admin token and sealed tenant secrets, so this moves the boundary less than
  it appears; it is documented here deliberately.

Webhook deliveries are verified with the App's sealed webhook secret selected
by `X-GitHub-Hook-Installation-Target-ID`. After verification, the payload's
installation must be registered for that same App; otherwise the delivery is
rejected with 401 before any repository binding or deployment lookup. Before
the secret is resolved or the body (up to 4 MiB) is buffered, each delivery is
charged against a per-client and a process-wide rate limit; past either bound
the plane answers 429 `OF_WEBHOOK_RATE_LIMITED` with `Retry-After` and does no
database or body work. Set `PLANE_TRUST_PROXY=1` behind the edge so the
per-client key is the real client address rather than the proxy. The
installer-provided `GITHUB_WEBHOOK_SECRET` remains a fallback for one upgrade
window and authenticates only the installer-configured `GITHUB_APP_ID`.

## State nonce rules

Both the manifest and install callbacks use a single-use state:

- 32 random bytes, base64url, stored only as SHA-256;
- ten-minute TTL;
- bound to the admin console session that started the flow (or the master
  credential for direct API use);
- compared in constant time and consumed with one conditional update, so
  forged, replayed, expired or cross-session values are rejected before any
  GitHub call.

Callbacks are admin-only. An unauthenticated callback never registers an
installation.

## Key rotation

GitHub has no API to mint or revoke App private keys. Use **Rotate key**, upload
the new `.pem`, and let the plane verify it with `GET /app` before replacing the
stored key atomically. Then open the App's settings on GitHub and revoke the old
key. Until it is revoked, both keys can sign App JWTs.

## Upgrading an installer-configured deployment

At boot, if `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY[_FILE]` are present and
no App row exists, the plane verifies them with `GET /app`, seals them with
`credential_source=LEGACY` and keeps working. Existing installations already
carry the matching `app_id`; their external secret references stay in place
while a pre-upgrade runner may still mint its own tokens. A failed import is
logged without secret material and retried on the next boot; the legacy secret
references keep the deployment working in the meantime.

After all runners consume plane-issued tokens, the installer inputs and compose
secret mounts can be removed in a later release.

## Out of scope

- GitLab and Gitea connections keep their existing connection flow.
- GitHub Enterprise Server base URLs are not offered yet; the data model keeps
  the App id and owner fields separate so a base URL can be added later.
