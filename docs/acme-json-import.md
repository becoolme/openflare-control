# Importing an existing Traefik `acme.json`

Operators migrating a Traefik deployment onto OpenFlare already hold valid
certificates in Traefik's ACME storage. Re-issuing every name on migration day
spends Certificate Authority rate budget and can cause avoidable downtime. The
plane can import those certificates once, serve them through the normal Traefik
file provider, and let the ordinary ACME resolvers take over renewal before
expiry.

The source file is **read-only input**. OpenFlare never writes to it, never
copies it into the release checkout or an image, and never logs certificate or
private-key bytes.

## Installer flag

Run the one-click installer with the path to the existing Traefik store:

```sh
sudo ./install.sh \
  --release-tag vX.Y.Z \
  --base-domain example.com \
  --acme-email admin@example.com \
  --import-acme-json /srv/traefik/acme.json
```

After the plane is healthy, the installer streams the file into the plane
container and runs the one-shot importer with the console, API, webhook, base
and worker-base hostnames declared as "being configured". Add
`--import-acme-json-dry-run` to report what would be imported without storing
anything. The flag works on a normal install and on `--reconfigure`; it is not
persisted in `.env`, because the source path is only meaningful for that run.

The installer limit is 32 MiB and the importer accepts at most 500 certificate
entries. A failed import fails the installer step after the installation itself
is complete; fix the input and rerun the same command.

## Management API

The same import is available to automation. The request body is the
`acme.json` document itself:

```sh
curl -fsS \
  -H "Authorization: Bearer $PLANE_ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary @acme.json \
  "http://127.0.0.1:8787/api/v1/certificates/import?dryRun=1&hostnames=console.example.com,api.example.com"
```

- Repeat `hostname=` or pass one comma-separated `hostnames=` list to declare
  hostnames that are being configured but have no stored row yet. Hostnames
  already present in `plane_hostnames` are always considered.
- `dryRun=1` (or `true`) validates and reports without writing.
- `GET /api/v1/certificates` lists imported metadata only — never key bytes.
- The import and list routes are master-token-only and intentionally API-only.
  Their intended client is operator-controlled migration automation; the console
  is not a master-token client for a one-shot migration artifact.

The response separates:

- `imported` — certificates stored (or that a dry run would store), with their
  hostnames, resolver source and validity window. `renewalDue` is true when the
  certificate is already inside the takeover window: it is stored for
  reference but not loaded into Traefik;
- `skipped` — valid certificates that cover no configured hostname, or duplicate
  entries already present in the document;
- `invalid` — entries whose key does not match, chain does not link, validity
  window is outside `now`, or whose declared domain is not covered by the leaf.

An import never aborts because one entry is unusable; valid entries are stored
and the rest are reported.

## What gets served, and renewal

The plane stores each certificate chain and seals the private key with
`PLANE_SECRETS_KEY`, exactly like worker secrets. The `tls-materializer`
sidecar polls the plane, writes the certificate/key files into the shared
Traefik dynamic directory, and renders
`openflare-imported-certificates.yml` with Traefik-container file paths. The
existing routers then serve the matching certificate by SNI; no router is
changed, so custom-domain HTTP-01 and platform DNS-01 issuance continue to own
renewal.

Once an imported certificate enters the takeover window it is omitted from the
render and its key file is removed. Traefik's normal resolver then obtains a
replacement before the imported certificate expires.

`PLANE_CERT_RENEWAL_TAKEOVER_DAYS` controls the window (default `7`, allowed
`1`–`60`). It is deliberately short: the imported certificate keeps serving
until a few days before expiry, reducing the chance that a temporary ACME
failure turns a valid migration into an outage. Increase it only if the
deployment can tolerate an earlier handover.

## Limits and scope

- Only DNS names covered by the certificate are matched. A `*.example.com`
  wildcard covers `www.example.com` but not the apex `example.com`.
- An imported certificate replaces earlier imports that it fully covers, plus
  the same fingerprint. A narrower exact certificate leaves an existing
  wildcard in place, so future worker names keep their coverage.
- Certificates for platform-managed names are still useful: the wildcard router
  checks the Traefik certificate store before asking the resolver to issue.
- The materializer only removes files with its own `openflare-imported-cert-`
  prefix and a YAML document carrying its ownership marker. An operator-authored
  file at that path is preserved and disables the certificate pass.

The multi-edge design that builds on this store, including central HTTP-01
issuance and automatic per-edge import, is in
[edge-custom-domain-certificates.md](edge-custom-domain-certificates.md).
