---
title: Release images
description: The thirteen OpenFlare release images, their registry and tag scheme, the digest record and release assets, how stable and prerelease tags differ, and how to pin and verify them.
---

OpenFlare is distributed as a **release train**: one git tag `vX.Y.Z` produces one matching tag on every release image, and the platform only supports running images from a single train. This page describes the images, how they are published, and how to pin and verify them.

Two terms used throughout: an image **digest** is its immutable content ID (`sha256:…`) — the tag is just a label pointing at a digest; and **digest evidence** is the release's signed `image-digests.txt` record that the updater and installer check pulled images against. A **manifest list** is the multi-arch index under a tag that points at the per-architecture images.

## The thirteen images

| Image | Role |
|---|---|
| `openflare-plane` | Control plane (management API, cell channel). Also carries the cell bootstrap tooling used by `cell-init` |
| `openflare-console` | Web console |
| `openflare-updater` | Optional updater sidecar for in-panel upgrades |
| `openflare-git-runner` | Optional git-push deploy runner |
| `openflare-git-builder` | Ephemeral builder container for git-push deploy |
| `openflare-host` | Cell runtime that hosts the worker processes |
| `openflare-cell-controller` | Cell controller (fetches, verifies and applies signed desired state, pushes reports) |
| `openflare-provider` | Binding provider for KV, R2, queues and Postgres access |
| `openflare-sql` | D1 data-plane service |
| `openflare-container-agent` | Opt-in Containers supervisor (only with `--enable-containers`) |
| `openflare-cell-router` | Edge data-plane router between Traefik and the cell |
| `openflare-backup-runner` | System backup execution (scheduled/manual/pre-upgrade) |
| `openflare-build-runner` | Opt-in first-party image-build executor (the `builds` profile) |

Third-party images (Postgres, Redis, Traefik and Silo) are not part of the train, and have their own pinned versions in the Compose file. Upgrades never change them blindly.

## Registry and tags

| Setting | Default | Meaning |
|---|---|---|
| `OPENFLARE_REGISTRY` | `ghcr.io/becoolme` | Registry and repository prefix |
| `OPENFLARE_IMAGE_TAG` | the release tag named in the Compose file of the checkout (for example `v0.8.0-rc.3`); the installer and updater pin it in the env file | Tag applied to every train image |

Full image name in a git checkout or installer-managed deployment: `<OPENFLARE_REGISTRY>/<image>:<OPENFLARE_IMAGE_TAG>`, for example `ghcr.io/becoolme/openflare-plane:v0.8.0-rc.3`. In the authenticated direct-compose bundle the same reference is stamped as `<image>:<release-tag>@sha256:<digest>`; the tag remains the readable release coordinate and the digest selects the content.

Rules:

- Tags are the exact release tag, such as `v0.8.0` or `v0.8.0-rc.3`. There is no `latest` or other moving tag.
- Images are built for exactly **linux/amd64 and linux/arm64** and published as a multi-arch manifest list under the release tag; the workflow refuses any other platform set.
- Release images are public on the GitHub Container Registry, which the updater's anonymous update check depends on.

## Release workflow behavior

Pushing a `v*` tag alone publishes nothing. A maintainer manually dispatches the `Release images` workflow from `main` with the tag input (it verifies the tag resolves to a commit on `main`, under the protected `release-publish` environment). The workflow then:

1. Reads the pinned contract revision (`OPENFLARE_CONTRACT_REV`) and builds the five cell images (`host`, `provider`, `sql`, `cell-controller`, `container-agent`) from exactly that upstream revision, never from a moving branch. This keeps the images consistent with the wire contract that the control plane vendors.
2. Builds and pushes `plane`, `console`, `updater`, `git-builder`, `git-runner`, `cell-router`, `backup-runner` and `build-runner`, keyless-signing (cosign) every platform digest and every assembled manifest list by exact digest.
3. Records the digest of each image from its own build metadata and refuses to continue unless exactly thirteen digests were recorded.
4. Stamps every shipped compose-file default that uses `OPENFLARE_IMAGE_TAG` with the corresponding build-time digest, packs those files as `openflare-compose.tar.gz`, and appends the archive sha256 as a signed `# compose-sha256:` binding in `image-digests.txt` before the record is keyless-signed.
5. Runs a second job that publishes the release assets after all images exist — the full installer asset set for stable tags, and the digest/compose/SBOM evidence set for rc tags.

A manual dispatch of the workflow can set a different registry, tag or pinned builder images. Dispatched builds into a custom registry never publish release assets, because the installer and updater contract is defined against the canonical train.

## Stable versus prerelease

| | Stable | Prerelease |
|---|---|---|
| Tag shape | strictly `vMAJOR.MINOR.PATCH` (no suffix, no leading zeros) | strict `vMAJOR.MINOR.PATCH-rc.N`, for example `v0.8.0-rc.3` (the updater's rc channel accepts no other prerelease shape) |
| Images published | all thirteen | all thirteen |
| Release assets | Full set: `install.sh`, `ofctl`, `install` bootstrap (each with `.sha256` + `.sigstore.json`), signed `image-digests.txt`, hash-pinned `openflare-compose.tar.gz`, `upgrade-fixture.json`, SBOMs, provenance attestations | Evidence set only: signed `image-digests.txt`, hash-pinned `openflare-compose.tar.gz`, `upgrade-fixture.json` and SBOMs — no installer assets |
| Offered by the in-panel update check | Yes, in the stable channel | Only to rc-track deployments, in the opt-in rc channel |
| Installable by the updater | Yes (deployment pinned to a stable tag) | Yes, rc-to-rc only (deployment pinned to a strict rc tag in the rc channel); stable↔rc crossing is refused |

Release candidates exist to prove the supply chain and the installer on real infrastructure before a stable version. Run them if you want to test: install one manually (see [Manual upgrade](/operations/upgrades/#manual-upgrade) for the hand sequence), or upgrade rc-to-rc in-panel by selecting the opt-in rc channel. Never mix rc and stable images in one install.

## Release assets

Stable releases publish the following assets on their GitHub release page; rc releases publish only the evidence subset (`image-digests.txt`, `openflare-compose.tar.gz`, `upgrade-fixture.json` and the SBOM set, each sigstore-signed or hash-pinned as applicable):

| Asset | Purpose |
|---|---|
| `install.sh` (+ `.sha256`, `.sigstore.json`) | Self-contained one-click installer for exactly this tag. It embeds the tag as `OPENFLARE_INSTALLER_RELEASE_TAG` |
| `ofctl` (+ `.sha256`, `.sigstore.json`) | Self-contained operator CLI for exactly this tag (`install`, `status`, `doctor`, `upgrade`, …) |
| `install` (+ `.sha256`, `.sigstore.json`) | Small bootstrap that resolves the release, verifies `ofctl`, installs it and runs `ofctl install` (the `curl … \| sh` form is trust-on-first-use; verify the bundle first for the pinned path) |
| `image-digests.txt` (+ `.sigstore.json`) | Digests of the thirteen images, recorded from the build that produced them and keyless-signed; the same signed record carries the release commit and compose-bundle hash bindings |
| `openflare-compose.tar.gz` | Compose files whose first-party release-tag defaults are stamped with the matching build-time digests; its exact sha256 is pinned in signed `image-digests.txt` |
| `upgrade-fixture.json` (+ `.sigstore.json`) | Frozen compose model/manifest/digests/env template of this release for upgrade replay |
| `sboms/*.spdx.json` (+ `.sigstore.json` each, plus `sboms.manifest.txt`) | SPDX SBOM for every release-train image, signed; each image also carries a BuildKit SBOM attestation |
| Build provenance attestation | GitHub attestation over the evidence/installer assets (`gh attestation verify`) |

**Before you run it:** download `install.sh` and `install.sh.sha256` from the same release page, and have `cosign` available if you want to verify the sigstore bundle (see the caution below). Verify, then run:

```bash
sha256sum -c install.sh.sha256   # you should see: install.sh: OK
cosign verify-blob --bundle install.sh.sigstore.json \
  --certificate-identity https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  install.sh                      # you should see the bundle verified against that identity
bash install.sh   # run as root; the installer requires it
```

:::caution
The checksum detects corruption and a mismatch between assets. It is a transport integrity check on first use, **not** a supply-chain signature — if both files come from the same compromised source, they match. The authenticity proof is the keyless cosign signature: each asset ships a `.sigstore.json` bundle signed under this workflow's exact identity (`https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main`, issuer `https://token.actions.githubusercontent.com`), verifiable before execution with `cosign verify-blob`; the installer and updater require that identity and fail closed otherwise. See [One-click install](/docker/one-click-install/) for the full install flow.
:::

## The digest record

`image-digests.txt` begins with comment lines naming the tag, the platform set (`# platforms: linux/amd64,linux/arm64`), the registry and the release commit (`# commit: <sha>` — installer/updater compare the tag's resolved commit against it), then lists one line per image in the form `<registry>/<image>@sha256:<digest>` with comment-only per-platform evidence. It ends with the direct-compose archive hash (`# compose-sha256: <sha256>`). The digests come from the build's own metadata and are never re-resolved from mutable tags after the push, and the whole record is sigstore-signed.

The installer also records the digests it actually pulled on your host, at `/var/lib/openflare/image-digests.txt` (mode 0644).

### Verify what you run

Compare the digests of the images on your host with the published record:

```bash
# Digests pulled on this host
cat /var/lib/openflare/image-digests.txt

# Digests of local images
docker image ls --digests --format '{{.Repository}}:{{.Tag}} {{.Digest}}' | grep openflare-

# Published record for the same tag (published for stable and rc releases)
curl -fsSL https://github.com/becoolme/openflare-control/releases/download/<tag>/image-digests.txt
```

Replace `<tag>` with your release tag (for example `v0.17.0`). Each repository line in both files should show the same `sha256:` value. A mismatch means the tag now points at different content than the build recorded, so do not run those images.

## Pinning

To keep an install on an exact release:

- Leave `OPENFLARE_IMAGE_TAG` set to the exact tag in `/var/lib/openflare/.env`. The updater and the installer both write only this key when the version changes. Check the pin and the checkout agree with:

  ```bash
  grep '^OPENFLARE_IMAGE_TAG=' /var/lib/openflare/.env   # for example OPENFLARE_IMAGE_TAG=v0.17.0
  git -C /opt/openflare describe --tags                  # should print the same tag
  ```
- Keep `/opt/openflare` checked out at the same tag, because the compose file, templates and required-configuration manifest are versioned together.
- For direct Compose, use the verified `openflare-compose.tar.gz` bundle rather than copying digests by hand. The updater accepts the bundle's exact `release-tag@sha256` form when it matches signed release evidence, while still requiring a readable release tag it can roll back to; arbitrary digest-only references are not an updater-managed deployment shape.
- Never mix tags from different releases.

The default registry must stay `ghcr.io/becoolme` if you want the in-panel updater to work. A custom registry or mirror is supported only for manual upgrades. See [Configuration](/docker/configuration/) for the env keys.

## Cell images and the contract revision

The five cell images (including `container-agent`) are built from one pinned upstream runtime revision, `OPENFLARE_CONTRACT_REV`. The control plane vendors the matching wire contract. The application images carry the revision as a build argument. This is what makes a whole-train upgrade safe and a partial upgrade invalid. See [Compatibility](/reference/compatibility/).

## Related

- [Upgrades](/operations/upgrades/)
- [Services and ports](/docker/services-and-ports/)
- [Troubleshooting](/operations/troubleshooting/)
