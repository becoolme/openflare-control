# Roadmap

This is a direction, not a promise. Priorities change with user feedback,
security reports and operational experience. The issue tracker is authoritative
for individual items; this document explains the themes and, importantly, what
the project does not intend to build.

Last reviewed: 2026-12-16.

## Now

- [HTTP edge security](docs/edge-security.md) for Workers, Apps and public
  R2 domains, including custom firewall rules and node-local rate limits.

- **Reliability and security first.** Fix reported correctness, data-loss and
  security issues before adding surface area. Security reports follow
  [SECURITY.md](SECURITY.md).
- **Test the trust boundaries.** Keep the authorization matrix, conformance
  suite, upgrade/restore lane and supply-chain checks green; add a regression
  test with every bug fix.
- **Explain the platform.** Maintain the
  [security assurance case](docs/security/assurance-case.md), the compatibility
  matrix and the operations docs as behaviour changes.
- **Finish the observability work already in flight.** Enriched request logs,
  invocation detail, retention and the remaining cell metrics.

## Recently shipped

- **Release evidence**: SBOM, build provenance and OpenSSF Scorecard on top of
  the existing cosign and digest verification.
- **Multi-architecture release images** (`linux/amd64` and `linux/arm64`).

## Next

- **Console localization**, starting with Simplified Chinese, without relaxing
  the English/ASCII source policy outside the locale resources.
- **Deployment explainability**: version diffs, per-cell ACK timelines and a
  typed reason when a publication fails.
- **A general Prometheus exporter** for the plane and cell, alongside the
  existing console metrics.

## Later

- Security-header presets and additional preview access controls.
- **OIDC single sign-on** for the console, after the session and step-up model
  has settled.
- **Migration diagnostics**: a report for unsupported wrangler fields and a
  guided path from Cloudflare or miniflare.
- **More store and runtime conformance**, including differential cases against
  Cloudflare where a meaningful comparison exists.

## Not planned

These are deliberate non-goals. They are either a different product, a
different trust model, or a support burden that would slow the core down:

- A full signature-based WAF, automatic IP banning or a waiting room.
- A global anycast edge, edge cache tier or volumetric DDoS scrubbing.
- A hostile multi-tenant control plane. OpenFlare is a single-owner plane; run
  one plane per trust domain.
- Collapsing the plane, cell and console into one binary or one container.
- Active-active control planes without a shared, transactional store.
- Kubernetes operator/CRD-based lifecycle management as the primary deployment
  interface.

## How work is prioritized

Issues use `priority/p0` through `priority/p3`, plus `area/*` labels. An agent
or contributor claims an issue with the `claimed` label; `blocked` means a
decision or dependency is still missing. A roadmap theme is not a commitment to
a specific issue or date.

## Related

- [Governance](GOVERNANCE.md)
- [Contributing](CONTRIBUTING.md)
- [Security assurance case](docs/security/assurance-case.md)
