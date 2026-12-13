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
  To allow hints for all teams on this plane, set
  `PLANE_UNVERIFIED_PUBLIC_HINTS=postgres,mysql` in the Compose environment
  and recreate the plane service. List only the template IDs you need.
  Clear the list and recreate the service to disable them. This does not open
  ports, provision certificates or enforce TLS. Traffic may be unencrypted.
  MySQL prompts for the password. Other templates with ordinary `public`
  outputs are unaffected.
- `smoke`: commands used by the weekly multi-architecture install check. They
  run inside the container, so `$PASSWORD` variables are expanded by the
  container shell.

## Image manifests

`pnpm templates:check-manifests` resolves every referenced image tag through
the registry manifest API without pulling layers. The nightly workflow compares
the result with `templates/manifest-lock.json` and opens an issue when an image
disappears or a digest changes unexpectedly. Update the lock deliberately with
`node scripts/templates/check-manifests.mjs --write`.
