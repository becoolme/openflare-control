# Security assurance case

This document states what OpenFlare is meant to guarantee, what it explicitly
does not guarantee, where the trust boundaries are, and which test or check
supports each claim. It covers the reference plane in this repository and the
runtime it drives; per-binding compatibility is documented separately in the
runtime repository.

Report vulnerabilities privately as described in [SECURITY.md](../../SECURITY.md).
Do not open a public issue for a suspected vulnerability.

Status: reviewed 2026-12-11 against `origin/main`. Review this document when a
trust boundary changes, when a new principal is added, and at every release
that changes authentication, signing, tenancy or the release pipeline.

## Security requirements

Users of a correctly deployed installation can expect:

1. **Only configured traffic reaches a worker.** Requests reach a deployment
   only through a hostname or route the operator created. Unknown hostnames do
   not fall through to another tenant.
2. **Deployments are authenticated and fail closed.** Every publication is an
   Ed25519-signed, revision-fenced snapshot. A cell applies only a signed,
   in-scope, unexpired snapshot whose digests match, and keeps serving its last
   accepted snapshot until the protocol expiry rather than accepting an
   unverified one.
3. **Secrets stay out of deployment state and logs.** Secret values never
   appear in the desired document; only references do. They are encrypted at
   rest and served only through the authenticated render-inputs path.
4. **Management actions are authenticated, authorized and auditable.** The
   console, management API, MCP server, cell API, git runner and worker tokens
   are separate principals with separate credentials and scopes. Mutations and
   denials are recorded in an append-only audit log.
5. **Tenants are isolated at the process, storage and egress layers.** Each
   tenant gets its own workerd process and configuration; bindings resolve
   inside that tenant; resource identifiers are server-minted; and outbound
   traffic to private, link-local and metadata ranges is blocked.
6. **Release artifacts are authenticated.** Release evidence and images are
   signed, the installer and updater verify the exact tag identity, and
   third-party images are digest-pinned.
7. **The control plane is not on the tenant request path.** A plane outage
   stops new publications and control operations, not traffic served from the
   cell's last accepted snapshot.

## What this does not promise

- **A hostile multi-tenant control plane.** OpenFlare is a single-owner control
  plane by design. Tenants are isolated from each other at the runtime layer,
  but the plane, its database and its secrets are one trust domain. Run one
  plane per trust domain.
- **Protection from host or hypervisor compromise.** Anyone with root on the
  cell host, access to the Docker socket, the data volumes or the plane's
  environment can change everything. The runtime sandbox is not a defense
  against the host operator.
- **Volumetric DDoS mitigation.** Ingress and WebSocket caps bound resource
  use, but there is no global anycast scrubber or bandwidth protection.
- **A full WAF.** There is no signature-based request inspection, automatic
  banning, bot challenge or waiting room in the core platform.
- **Cloudflare behavioral parity as a security property.** Compatibility is
  about API behavior, not about inheriting Cloudflare's edge controls.
- **Confidentiality from the cell operator.** A cell controller and runtime
  host necessarily handle decrypted render inputs for every tenant placed on
  that cell. Cell placement is part of the isolation boundary.

## Trust boundaries

| Boundary                                 | Untrusted side                                                       | Main threats                                                                                     | Controls                                                                                                                                                                                                                                                                                                                                                     | Verification                                                                                                                                                                                                                                                                                               |
| ---------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Internet → edge and cell ingress         | Any client                                                           | Host confusion, oversized bodies, WebSocket exhaustion, header spoofing, TLS errors              | Host-based routing; unknown-host handling; body and WebSocket caps; trust-header reset; TLS at the edge; optional trusted-proxy client-IP policy                                                                                                                                                                                                             | `apps/plane/src/hostnames.test.ts`, `apps/plane/src/routes.test.ts`, runtime ingress tests, `docs/ingress-websocket.md` in the runtime repo                                                                                                                                                                |
| Ingress → tenant workerd                 | Other tenants and malformed requests                                 | Cross-tenant routing, config injection, shared sockets                                           | One workerd process per tenant with its own config, sockets and limits; routing by `Host`; deploy-time rejection of unknown configuration fields                                                                                                                                                                                                             | Runtime unit/integration tests, `conformance/`, `docs/compatibility.md`                                                                                                                                                                                                                                    |
| Tenant code → bindings, provider and SQL | Tenant JavaScript                                                    | Reading another tenant's data, naming arbitrary resource ids, quota escape                       | Tenant-scoped binding resolution; server-minted resource identities; capability bits; per-worker quotas; provider and SQL services scoped to the deployment                                                                                                                                                                                                  | `contract/` fixtures, `packages/control/test/`, `conformance/`, runtime provider tests                                                                                                                                                                                                                     |
| Tenant code → outbound network           | Tenant JavaScript                                                    | SSRF to private, link-local or metadata addresses                                                | Shared deny-range table for `fetch()` and `connect()`; Hyperdrive origin and PG endpoint writes/credential rotations require globally routable DNS answers by default, and the cell dials only connect-time-vetted answers; Hyperdrive credentials stay outside the isolate; browser rendering runs in a separate runner                                     | `apps/plane/src/pgHyperdriveEgress.unit.test.ts`, `scripts/check-openflare-contract.mjs`, `scripts/release/security-static-gate.mjs`, runtime egress tests, `docs/bindings/hyperdrive.md`                                                                                                                  |
| Cell → plane                             | A compromised cell or a stolen cell token                            | Reading another cell, replaying an old snapshot, downgrade, forged fence, tampered bundle        | Per-cell pull token compared in constant time; Ed25519 snapshot over canonical JSON; scope, revision, digest and expiry checks; typed ACK failures; fence attestation; bundle 404 for unreferenced digests                                                                                                                                                   | `packages/control/test/fenceProof.test.ts`, `packages/control/test/cellSync.test.ts`, `apps/plane/src/routes.test.ts`, `apps/plane/src/authz.e2e.test.ts`, `scripts/test/upgrade-e2e` lane                                                                                                                 |
| Plane → secrets and render inputs        | Plane operators, logs, backups                                       | Secret disclosure, secret in desired state, secret in diagnostics                                | Secret references only in desired documents; AES-256-GCM at rest under `PLANE_SECRETS_KEY`; master-only render-inputs route plus the cell's own token; redaction in audit, notifications and build diagnostics; backup encryption and redaction tests                                                                                                        | `apps/plane/src/authz.e2e.test.ts`, `apps/plane/src/redaction.ts` tests, `apps/backup-runner` tests, `apps/plane/src/backup.e2e.test.ts`                                                                                                                                                                   |
| Operator → console and management API    | Anyone who can reach the console, a phished operator, a leaked token | Credential guessing, session theft, CSRF, privilege escalation, confused-deputy API keys         | Session sign-in with `HttpOnly`, `SameSite=Strict`, `Secure` cookies; CSRF header and origin checks; TOTP/passkeys and step-up; per-login and per-address sign-in limits; scoped API keys, member credentials and worker tokens; audit of mutations, denials and sign-ins                                                                                    | `apps/plane/src/securityRelease.e2e.test.ts`, `apps/plane/src/authz.e2e.test.ts`, `apps/plane/src/apiKeys.e2e.test.ts`, `apps/plane/src/mcp.e2e.test.ts`, console proxy tests                                                                                                                              |
| Build and release → image                | Upstream projects, compromised CI, a moved tag                       | Backdoored image, tampered release evidence, dependency compromise                               | workerd pinned by digest; bundle digests content-addressed; cosign keyless signing of evidence and images with exact tag identity; signed commit binding; third-party image digest pins and workflow actions pinned to commit SHAs; Dependabot for Docker, GitHub Actions and npm; production dependency audit and static gate in PR CI and the release gate | `scripts/test/image-pinning.test.mjs`, `scripts/test/installer-release.test.mjs`, `scripts/test/release-npm-pinning.test.mjs`, `scripts/test/ci-security-policy.test.mjs`, `apps/updater/lib/releaseSignatureVerification.mjs` tests, `.github/workflows/ci.yml`, `.github/workflows/release-security.yml` |
| Backup and restore → plane state         | A stale backup, a restored database, an older signing key            | Revision rollback, replay of an already-fenced revision, secret leakage through backup artifacts | Retention and restore planning; encrypted backup artifacts; redaction; fence attestation raises the per-cell revision floor only with a valid plane signature; expired snapshots fail closed                                                                                                                                                                 | `apps/plane/src/backup.e2e.test.ts`, `apps/backup-runner` tests, `packages/control/test/fenceProof.test.ts`, `docs/fence-proof.md`, the previous-release upgrade e2e                                                                                                                                       |

## Secure design principles

- **Least privilege.** Cell tokens are per cell; API keys are resource-scoped;
  worker tokens are pinned to one worker and three operations; member sessions
  are pinned to their teams. The master token is never accepted as a cell
  token, and vice versa.
- **Fail-safe defaults.** Unknown wrangler fields fail the deploy instead of
  being dropped. An unreferenced bundle digest returns the same 404 as a
  missing one. An expired or unverifiable snapshot is not applied. A cell that
  cannot verify keeps its last accepted snapshot until expiry, then refuses new
  work.
- **Complete mediation.** Management mutations pass authentication,
  authorization and audit in one middleware chain. Every 403 and 401 is
  attributed to a principal. Data-plane traffic does not bypass the ingress
  checks.
- **Separation of duties.** The plane is not on the request path. The data
  plane keeps serving while the plane is unavailable. Log delivery is
  best-effort and must not backpressure the request path.
- **Economy of mechanism.** One signed desired document, one revision fence,
  one canonical JSON encoding and one release-evidence format are shared by the
  plane, cells and CLI.
- **Bounded inputs.** Request bodies, JSON-RPC, OAuth parameters, WebSocket
  sessions, log fields, notification payloads and build diagnostics all have
  explicit size or count caps.

## Cryptography and credentials

| Purpose                    | Primitive                                 | Notes                                                                                        |
| -------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------- |
| Desired-state signature    | Ed25519 over canonical JSON v2            | Key derived from `PLANE_SIGNING_SECRET`; public key listed in each component's `trustedKeys` |
| Fence attestation          | Ed25519, domain-separated message         | Binds cell id, revision and both digests; verified before raising the revision floor         |
| Secrets at rest            | AES-256-GCM                               | Under a dedicated `PLANE_SECRETS_KEY`; independent of the signing key                        |
| Session tokens             | 32 random bytes, SHA-256 stored           | Opaque `ofs_` token; revocable; idle and absolute expiry                                     |
| API keys and worker tokens | Random bearer credentials, hashed at rest | Scoped; shown once at creation                                                               |
| Cell pull tokens           | Random bearer credentials, SHA-256 stored | Per cell; constant-time comparison                                                           |
| Release evidence           | cosign keyless (Sigstore)                 | Exact tag identity and commit binding; images signed by digest as defense in depth           |
| Integrity                  | SHA-256                                   | Bundle, image and artifact digests                                                           |

TLS is expected between clients and the edge, and between cells and the plane.
The plane is intended to run on a private network; see the deployment guidance
in [SECURITY.md](../../SECURITY.md). Custom-hostname TLS state is probed with a
real handshake and reported honestly, including the Traefik fallback
certificate case (`apps/plane/src/tlsProbe.ts`).

## Verification

The following gates run in CI or before a release:

- **Static and build gates:** lint, format, typecheck, `check:catch-audit`,
  contract-matrix checks, `check:sanitized`, `check:openapi`, package boundary
  tests, and the static security gate (`scripts/release/security-static-gate.mjs`)
  in the PR `security-static` job and the release gate.
- **Unit, property and store conformance:** `packages/control` tests,
  including canonical JSON and fence proofs; `storeConformanceCases` for every
  store implementation.
- **Authorization matrix:** anonymous access rejection, API-key scope
  widening, team and worker cross-tenant access, MCP delegated scopes,
  malformed OAuth/JSON-RPC input, and streaming body caps
  (`apps/plane/src/securityRelease.e2e.test.ts`, `authz.e2e.test.ts`,
  `apiKeys.e2e.test.ts`, `mcp.e2e.test.ts`).
- **Data-plane conformance:** the binding-layer suite under `conformance/`,
  including differential runs against Cloudflare where configured.
- **Supply chain:** `scripts/test/image-pinning.test.mjs`,
  `scripts/test/installer-release.test.mjs`, updater signature-verification
  tests, Dependabot npm updates, and `pnpm audit --prod --audit-level=high` in
  the PR `security-static` job and the release gate.
- **Upgrade and restore:** the previous-release upgrade e2e with seeded data
  and a known-bad baseline (`.github/workflows/upgrade-e2e.yml`), backup and
  restore tests, and the fence-proof tests.
- **Release:** the release security gate runs the resource matrix, static
  invariants, authorization matrix and execution/proxy isolation lanes before
  any artifact is published.

## Open items

The following are tracked separately and should be linked here when they land:

- SBOM, build provenance and OpenSSF Scorecard for release artifacts.
- Multi-architecture release images (`linux/amd64` + `linux/arm64`).
- A general Prometheus exporter for the plane and cell (the build-cache
  endpoint is separate).

## Review checklist

When changing a trust boundary, answer these in the pull request:

- Which principal crosses the boundary, with what credential?
- What is the new failure mode, and does it fail open or closed?
- Which test fails if the control is removed?
- Does the desired document, audit log, notification or backup now contain a
  new class of secret or tenant identifier?
- Does this change the single-owner trust model or the cell placement
  assumptions?
