# Container templates

Each directory under `templates/` holds one installable container template in
`template.yaml`. The catalog used by the control plane is generated from these
files; do not edit `apps/plane/src/containerTemplates.generated.ts` or
`templates/catalog.json` by hand.

```sh
pnpm templates:generate   # validate every template.yaml and rewrite generated artifacts
pnpm check:templates      # validate + fail if the generated artifacts are stale
```

## Schema

`templates/schema.json` is the authoritative shape. The generator validates
every file against it with AJV and adds cross-file checks: unique IDs, exactly
one default version, retirement targets that exist and do not form a cycle,
and image references that stay on the declared upstream repository.

## Fields

- `minEngine`: minimum OpenFlare release that may show or install the template.
  The plane hides newer templates on older engines.
- `versions[].retired`: marks an image line as retired. `replacement` names the
  version line new installs should use, and `notice` is shown for existing
  deployments that still run the retired line.
- `inputs` / `outputs`: declared data flow. Inputs such as `database`,
  `volumeGb`, `persistence` and the generated `password` are mapped to
  container env vars. Outputs such as `host`, `port`, `user`, `password`, the
  connection URL and `cli` are mapped to bindable environment variables under
  `outputs.environment`.
- PostgreSQL and MySQL use `unverifiedPublic` for both URL and CLI.
  By default an active public port still returns `public: null` and the internal CLI.
  Select **Show public URL and command** when exposing or editing a port
  (`showUnverifiedConnection` on POST/PATCH). This setting does not open
  ports, provision certificates or authenticate the server's TLS identity.
  PostgreSQL public URLs must carry `sslmode=require` or stronger, so clients
  cannot silently fall back to plaintext; the public CLI must use that URL or
  carry the same explicit guarantee. The PostgreSQL template therefore starts
  the server with TLS on: the first start generates a self-signed certificate
  on the data volume (`/var/lib/postgresql/openflare-tls`, key mode 0600,
  owned by `postgres`) and later starts reuse it. Validation rejects a
  PostgreSQL template whose public forms require TLS but whose start command
  lacks `-c ssl=on`. The connection is encrypted, but the server's identity
  is not verified: `require` accepts any certificate, so an active
  man-in-the-middle is not detected. `verify-full` against a platform CA is a
  separate follow-up. Containers created before the template enabled TLS show
  no public form until redeployed from the current template. MySQL traffic
  may be unencrypted. MySQL prompts for the
  password. Redis, MongoDB and MariaDB define no public
  form at all, so they always report `public: null`; templates with an
  ordinary `public` output are unaffected. MySQL and MariaDB containers
  created before their templates switched to a database-scoped application
  user keep their previous accounts until redeployed; on redeploy the plane
  installs the current template env and start command, and the start
  command replaces any non-localhost root account with the application user
  before serving traffic (see the comments in `mysql/template.yaml` and
  `mariadb/template.yaml`).
- `smoke`: commands used by the weekly multi-architecture install check. They
  run inside the container, so `$PASSWORD` variables are expanded by the
  container shell.

## Image manifests

`pnpm templates:check-manifests` resolves every referenced image tag through
the registry manifest API without pulling layers. The nightly workflow compares
the result with `templates/manifest-lock.json` and opens an issue when an image
disappears or a digest changes unexpectedly. Update the lock deliberately with
`node scripts/templates/check-manifests.mjs --write`.
