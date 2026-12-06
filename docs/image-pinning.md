# Image digest pinning and release digest enforcement

This document is the operator/maintainer contract for the container supply
chain used by the one-click installer and updater.

## Enforcement model

OpenFlare uses two different mechanisms for two different image classes.

### First-party release-train images

The release train is still selected by exact release tag, for example
`ghcr.io/becoolme/openflare-plane:vX.Y.Z`. The tag is the update coordinate;
it is **not** trusted as proof of content.

The `Release images` workflow records the digest of every train image from the
same buildx metadata produced by the push itself. It never re-resolves a
mutable tag after pushing. Strict stable tags publish `image-digests.txt`
beside `install.sh`; strict rc tags (`vX.Y.Z-rc.N`) publish the same digest
asset without publishing the stable installer bundle.

The complete train has twelve entries:

- `openflare-host`
- `openflare-provider`
- `openflare-sql`
- `openflare-cell-controller`
- `openflare-container-agent`
- `openflare-plane`
- `openflare-console`
- `openflare-updater`
- `openflare-git-builder`
- `openflare-git-runner`
- `openflare-cell-router`
- `openflare-backup-runner`

The installer downloads the exact-tag `image-digests.txt` before pulling. After
the pull it compares Docker's post-pull `RepoDigests` with that record and
refuses to start the stack on a missing entry, malformed evidence, a truncated
record, or a conflicting digest for the same image name.

The updater does the same in the steady-state path. It downloads the target
release's digest record before mutating the checkout, env file, or services,
then verifies post-pull daemon evidence before the first rollout stage. There
is no fallback to tag re-resolution and no warning-only mode.

Digest evidence is also the update-discovery visibility gate: mutable GHCR tag
intersection alone is never enough to offer a release. Discovery requires a
parseable exact-tag asset containing every one of the twelve train images
known to the running updater. Extra entries are accepted so newer releases can
grow the train, and post-pull verification remains target-driven rather than an
exact inventory match. Retiring a current train member is different: an old
updater cannot distinguish intentional retirement from a truncated asset, so
retirement is a train-shape migration requiring a deliberately transitioned
updater. Releases that predate digest evidence are therefore invisible as
in-panel update targets instead of being trusted under the old mutable-tag
rule. The same-tag installer and release workflow enforce the exact
twelve-image train for the release they themselves describe.

Digest evidence files retain **every** valid `RepoDigests` alias Docker
reports, rather than only index zero. Multiple aliases are normal when an
image was mirrored or pulled through more than one repository name. A conflict
under the same image basename is treated as ambiguous evidence and fails
closed even if another alias matches.

### Third-party infrastructure images

Third-party images are not release-train members and are deliberately not
pulled by the updater's release-image pull list. Their shipped compose
references are therefore pinned directly by digest. The installer fail-closes
during static compose validation if the rendered model contains a mutable
third-party image reference; the updater applies the same static contract to
the target compose model before rollout, so an operator override cannot smuggle
a mutable third-party dependency into an otherwise verified release.

Current shipped pins:

| image                                                      | pinned digest                                                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------------- |
| `postgres:16`                                              | `sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a` |
| `postgres:16-alpine` (drill helper)                        | `sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d` |
| `alpine/socat:1.8.0.3`                                     | `sha256:beb4a68d9e4fe6b0f21ea774a0fde6c31f580dde6368939ed70100c5385b015e` |
| `coredns/coredns:1.12.2`                                   | `sha256:af8c8d35a5d184b386c4a6d1a012c8b218d40d1376474c7d071bb6c07201f47d` |
| `redis:7-alpine`                                           | `sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe` |
| `pgsty/silo:RELEASE.2026-11-12T00-00-00Z`                  | `sha256:c20d112390b9a9ce8c11b8af95ad35bcaa62f4759663c09c936cd8d2b511f329` |
| `traefik:v3.7.20`                                          | `sha256:8301d6f60957a422f98918aacf2b01482abde3e74ead3719aabdb7c64045fe28` |
| `ghcr.io/letsencrypt/pebble:2.10.3` (TLS e2e)              | `sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef` |
| `ghcr.io/letsencrypt/pebble-challtestsrv:2.10.3` (TLS e2e) | `sha256:0152c8cb506e2ecba2900ed47d23932e27e3e6575a7d2c8ef93c7719ee3dea4c` |
| `registry:2` (drill helper)                                | `sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373` |
| `nginx:alpine` (drill helper base)                         | `sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae` |

These are registry manifest/index digests, not locally computed config-object
IDs. Resolve one with:

```sh
docker buildx imagetools inspect postgres:16 --format '{{.Manifest.Digest}}'
```

## Updating a third-party image pin

Never update the tag in one place and leave the old digest behind. The update
unit is **upstream reference + digest + tests/docs**:

1. Choose the exact upstream tag to move to.
2. Resolve the digest with `docker buildx imagetools inspect` as above. For a
   multi-architecture image this is the manifest-list/index digest.
3. Update every compose/e2e/drill occurrence in the same commit.
4. Update the inventory table above.
5. Run `node --test scripts/test/image-pinning.test.mjs` and the installer
   test suite. The regression test fails if a mutable third-party default or
   an inventory drift is reintroduced.

If an operator override such as `TRAEFIK_IMAGE` or `S3_IMAGE` is used, it must
also be digest-pinned. A mutable override in the rendered installer compose
model is refused before pulling.

## Mirrors and custom registries

`OPENFLARE_REGISTRY` may mirror first-party images into an operator-controlled
registry/namespace. The tag remains the exact release tag, and post-pull digest
verification still compares the image content digest with the canonical release
record by image basename. A mirror therefore has to copy the image manifest
without rebuilding or rewriting it. If the mirror changes the digest, the
installer/updater correctly refuses the release: that is no longer the same
artifact.

The digest evidence URL remains the canonical GitHub release asset. This is
intentional: a registry mirror must not become the authority for what the
release means.

## Signature verification status

`install.sh.sha256` remains a transport/TOFU integrity check only. It detects
corruption and accidental asset mismatch; it does not authenticate the release.

Cosign/Sigstore verification is deliberately **not half-enabled** in this
slice. Adding a cosign download or verification branch inside an installer
that the attacker can already replace would create circular trust and mostly
cosmetic assurance. The coherent end-state design is:

1. `release-images.yml` keyless-signs `install.sh` and `image-digests.txt`
   with GitHub Actions OIDC and uploads `.sigstore.json` bundles.
2. Operators verify `install.sh` before execution with an independently
   installed cosign, requiring certificate issuer
   `https://token.actions.githubusercontent.com` and exact identity
   `https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/tags/<tag>`.
3. After that external bootstrap, installer/updater code can verify the
   `image-digests.txt` bundle with a pinned cosign binary whose sha256 is
   embedded in the already-trusted installer/updater image.
4. Failure to verify is fatal; unsigned legacy releases remain distinguishable
   rather than silently accepted.

Implementing that design requires careful binary bootstrap, cache, air-gap and
release compatibility behavior. Until it is implemented end to end, the
project does not claim signature verification in installer or release assets.
