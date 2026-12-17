# Governance

This document describes how the OpenFlare project makes decisions, reviews and
releases changes, and handles security reports. It applies to the
`becoolme/openflare` runtime repository and the `becoolme/openflare-control`
control-plane repository.

## Roles

- **Maintainers** have write access to the repositories. They review and merge
  changes, cut releases, handle security reports and can revert a change that
  breaks the project. The current list is visible in the repository's GitHub
  settings, contributors and release history.
- **Reviewers** are contributors whose review is regularly requested for a
  subsystem. Review is advisory unless a maintainer delegates merge authority.
- **Contributors** open issues and pull requests. Anyone may propose a design,
  reproduce a bug or send a fix.
- **Security reporters** follow [SECURITY.md](SECURITY.md) and report privately.
  Do not open a public issue for a suspected vulnerability.

## Decisions

- Small changes use **lazy consensus**: a pull request with passing checks and
  no unresolved maintainer objection can merge.
- Larger changes start as an issue or a design document describing the
  problem, the alternatives, the trust-boundary impact and the migration path.
  A maintainer accepts the direction before implementation; the issue then
  carries the appropriate `priority/*` and `area/*` labels.
- `blocked` means the issue is not ready for implementation because a decision
  or dependency is missing. Do not claim a `blocked` issue.
- `claimed` means an agent or contributor is actively working on the issue.
  Claim by adding the label and assigning yourself; skip issues that already
  have it.
- Maintainers may close an issue as `wontfix` or `invalid` with a reason. A
  disagreement about direction is resolved by a maintainer decision recorded
  in the issue, not by merging conflicting implementations.

## Pull requests

- Every change lands through a pull request. Required CI checks must pass
  before merge; a maintainer may not bypass a failing security or correctness
  gate without documenting why.
- A pull request states the problem, the approach, the tests run and any trust
  boundary, credential, API or configuration change.
- Changes that add or widen a principal, credential, route or secret path need
  an update to the authorization inventory and, when relevant, the
  [security assurance case](docs/security/assurance-case.md).
- Review is about correctness, security, operability and maintainability, not
  style preferences that the formatter already decides.
- AI-assisted changes follow [AI-DECLARATION.md](AI-DECLARATION.md) and remain
  the responsibility of the person who submits them.

## Releases

- Releases are cut from `main` by a maintainer. Tags matching `v*` publish the
  release image train; `openflare-control` is published to npm from a release
  commit by a maintainer with publish rights. Both publish paths require
  approval in the protected `release-publish` environment and verify the
  release actor in-workflow; see
  [docs/security/release-authorization.md](docs/security/release-authorization.md)
  for the required environment and tag-ruleset settings.
- A release candidate tag (`vX.Y.Z-rc.N`) may be cut for validation. A final
  release is not required to have one.
- Every release runs the release security gate before any artifact is
  published: resource matrix, static invariants, authorization matrix,
  execution/proxy isolation checks and dependency audit.
- Release notes describe user-visible changes, configuration or migration
  steps, and any known limitation. Security fixes may be described without
  reproducing the exploit.
- The updater is the supported in-place upgrade path for the all-in-one
  installation. Rollback is available through the updater and `ofctl`; see
  [docs/upgrades.md](docs/upgrades.md).

## Security advisories

- Reports arrive through GitHub Security Advisories and are acknowledged
  within 72 hours.
- A maintainer triages severity, prepares a fix on a private branch and
  coordinates disclosure with the reporter. Reporters are credited unless
  they ask otherwise.
- Published advisories use the signed release-advisory feed described in
  [docs/security/release-advisories.md](docs/security/release-advisories.md).
  The feed is signed and clients accept only a newer revision; a downgrade or
  an unsigned feed is rejected.
- An advisory may be published, corrected or withdrawn without cutting a new
  release.

## Changing this document

Governance changes are proposed by pull request to this file and require
maintainer approval. The [ROADMAP](ROADMAP.md) explains what the project
intends to build; this document explains how it decides and ships.
