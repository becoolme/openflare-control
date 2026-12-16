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
- PostgreSQL has both `public` and legacy `unverifiedPublic` forms. New
  PostgreSQL containers carry a platform-CA server certificate and key as
  per-instance secret files (`OPENFLARE_POSTGRES_SERVER_CERT` and
  `OPENFLARE_POSTGRES_SERVER_KEY` under `/run/secrets`). Their public URL uses
  `sslmode=verify-full` and names `openflare-postgres-ca.pem` as the
  `sslrootcert`; the console downloads that CA under the same file name. The
  start command copies the pair into ephemeral `/tmp` (never into the
  persistent data volume), makes it readable by PostgreSQL, enables `ssl`, and
  serves the certificate chain. The control plane rotates the leaf before
  expiry and when the cell public TCP address changes, as an ordinary audited
  deployment. PostgreSQL containers created before the platform CA keep their
  self-signed certificate; they can still use the explicit
  `showUnverifiedConnection` opt-in, whose URL carries `sslmode=require` so
  clients cannot silently fall back to plaintext. That mode encrypts traffic
  but does not verify the server's identity. Containers created before the
  template enabled TLS show no public form. Validation rejects a PostgreSQL
  template whose public forms require TLS but whose start command lacks
  `-c ssl=on`.
- MySQL uses `unverifiedPublic` for both URL and CLI. By default an active
  public port still returns `public: null` and the internal CLI. Select **Show
  public URL and command** when exposing or editing a port
  (`showUnverifiedConnection` on POST/PATCH). This setting does not open
  ports, provision certificates or authenticate the server's TLS identity.
  MySQL traffic may be unencrypted. MySQL prompts for the password. Redis,
  MongoDB and MariaDB define no public form at all, so they always report
  `public: null`; templates with an ordinary `public` output are unaffected.
  MySQL and MariaDB containers created before their templates switched to a
  database-scoped application user keep their previous accounts until
  redeployed; on redeploy the plane installs the current template env and
  start command, and the start command replaces any non-localhost root account
  with the application user before serving traffic (see the comments in
  `mysql/template.yaml` and `mariadb/template.yaml`).
- `smoke`: commands used by the weekly multi-architecture install check. They
  run inside the container, so `$PASSWORD` variables are expanded by the
  container shell.

## Image manifests

`pnpm templates:check-manifests` resolves every referenced image tag through
the registry manifest API without pulling layers. The nightly workflow compares
the result with `templates/manifest-lock.json` and opens an issue when an image
disappears or a digest changes unexpectedly. Update the lock deliberately with
`node scripts/templates/check-manifests.mjs --write`.
