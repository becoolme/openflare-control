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
beside `install.sh` and the self-contained operator CLI `ofctl`; strict rc tags
(`vX.Y.Z-rc.N`) publish the same digest asset without publishing the stable
installer bundle.

The complete train has thirteen entries:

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
- `openflare-build-runner`

### Supported platforms

Every release tag is a manifest list for **`linux/amd64`** and
**`linux/arm64`**. Both platforms are built on native GitHub runners; no
release image is built under emulation. The canonical release tag is written
only by the manifest-assembly step from the two platform digests, never by a
single-platform build, so one platform build cannot overwrite the other.

A published release tag is immutable. Before writing a tag, the
manifest-assembly step inspects it: an absent tag is created; a tag that
already holds exactly this run's platform manifests is left untouched (a safe
re-run); a tag that points anywhere else fails the run instead of being
re-pointed. Cut a new tag rather than retagging a release. Runs for the same
tag are also serialized, so two runs cannot race on one tag.

Each platform build also pushes BuildKit SBOM and provenance attestations,
which makes the per-platform push an index (image manifest plus attestation
manifest). The assembly step resolves the platform image manifest out of that
index and records it, so `manifest=` below is always the image manifest
Docker selects for the platform, never the attestation wrapper.

The running host architecture decides which platform record applies:
`x86_64`/`amd64` selects `linux/amd64`, `aarch64`/`arm64` selects
`linux/arm64`. Verification fails closed if the release evidence does not list
the running platform, if the platform record for any first-party image is
missing, or if the pulled image platform or image ID does not match the
signed record.

`image-digests.txt` keeps the existing line-oriented format: comments plus one
`repository@sha256:<manifest-list-digest>` token per train image. Older
installers and updaters still parse and verify that record exactly as before.
Multi-platform releases add comment-only evidence, which those clients ignore:

```text
# tag: vX.Y.Z
# platforms: linux/amd64,linux/arm64
# image: openflare-plane
ghcr.io/becoolme/openflare-plane@sha256:<manifest-list-digest>
# platform-digest: linux/amd64 openflare-plane manifest=sha256:<platform-manifest-digest> config=sha256:<image-config-digest>
# platform-digest: linux/arm64 openflare-plane manifest=sha256:<platform-manifest-digest> config=sha256:<image-config-digest>
# compose-sha256: <compose-tarball-sha256>
# ofctl-sha256: <ofctl-sha256>
# install-sha256: <install-bootstrap-sha256>
# install-sh-sha256: <install-sh-sha256>
```

The three stable installer asset bindings are added only for strict stable
releases, before `image-digests.txt` is signed. They pin the exact `ofctl`,
`install` and `install.sh` bytes to the same authenticated record as the image
digests and compose bundle.

The `config` digest is the digest of the platform image config. It uniquely
identifies the platform artifact, including its layer diff IDs.

Verification compares it with Docker's local image ID, which is available
after a pull without a registry round trip. What the image ID means depends on
Docker's image store:

- **overlay2 (classic store):** the image ID is the config digest.
- **containerd image store** (the default for fresh Docker Engine 29 installs
  and Docker Desktop): the image ID is the digest of the pulled target — the
  manifest list when the image is pulled by tag, as the compose file does, or
  the platform image manifest when pulled by digest.

The installer and updater therefore accept a local image ID equal to the
signed platform `config`, the signed platform `manifest`, or the signed
manifest-list digest for that image, and nothing else. Combined with the
OS/architecture check this is equally strict on both stores: each accepted
value is a signed, content-addressed digest, the manifest names its config,
and a published manifest list holds exactly one image manifest per platform.
Any other image ID fails closed.

Check a published manifest list with:

```sh
docker buildx imagetools inspect ghcr.io/becoolme/openflare-plane:vX.Y.Z
```

Both `linux/amd64` and `linux/arm64` must appear. The release workflow runs
the same assertion for every train image on both native platforms before it
publishes release assets, and also pulls and starts a release image on each
platform. An independent post-publication check is available by dispatching
the `Release resource matrix` workflow with the `release_tag` input.

A release record without a `# platforms:` header is a legacy single-platform
record. It remains verifiable by the index digest, but a multi-platform
installer/updater must never treat a missing platform entry as permission to
proceed on an arbitrary platform.

The installer downloads the exact-tag `image-digests.txt` before pulling. After
the pull it compares Docker's post-pull `RepoDigests` with that record and
refuses to start the stack on a missing entry, malformed evidence, a truncated
record, or a conflicting digest for the same image name.

The updater does the same in the steady-state path. It downloads the target
release's digest record before mutating the checkout, env file, or services,
then verifies post-pull daemon evidence before the first rollout stage. There
is no fallback to tag re-resolution and no warning-only mode.

### Direct-compose release bundle

The checked-in compose files cannot carry their own release digests: the tag
is cut before the images exist, and the tag commit is immutable by release
policy. The release workflow therefore derives a release-time compose bundle
after the train is published. `scripts/release/stamp-compose-digests.mjs`
reads the build-time `image-digests.txt` record and rewrites every shipped
compose default that uses `OPENFLARE_IMAGE_TAG` into the equivalent
`<release-tag>@sha256:<digest>` reference, preserving the exact tag as the
human-readable release coordinate while making the digest the pulled content. Before
`image-digests.txt` is keyless-signed, the workflow appends exactly one
`# compose-sha256: <64 lowercase hex>` comment recording the sha256 of the
resulting `openflare-compose.tar.gz`. Both assets are published for stable and
rc tags.

The direct-compose quickstart downloads `image-digests.txt`, its sigstore
bundle and `openflare-compose.tar.gz` for the same tag. It verifies the digest
record before extraction, requires exactly one well-formed commit binding
matching the same-tag checkout and exactly one well-formed compose hash
binding matching the archive bytes, extracts the archive beside (not over)
the checkout, and only then runs Compose with `--project-directory` pointing
at the checkout and `-f` pointing at the stamped compose file. This is
literally the same signed artifact the installer and updater authenticate:
the quickstart uses the record as the offline pin for the compose archive,
while installer/updater additionally compare post-pull daemon evidence
against the record. A mutable tag moving after publication cannot select
different content in either path. The quickstart must not override
`OPENFLARE_IMAGE_TAG` to another release: the digest would still pin the
original content, but the rendered tag would no longer name it honestly.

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
thirteen-image train for the release they themselves describe.

The updater's discovery intersection intentionally names only the twelve
runtime images it deploys. `openflare-build-runner` is a build-only image that
the updater does not roll out, so it is an accepted extra evidence entry
rather than a discovery requirement; adding it there would make every older
release fixture look truncated.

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

| image                                                        | pinned digest                                                             |
| ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `postgres:16`                                                | `sha256:ce81150802644ddfac1db4da9e63be6f2a3818aa6ee98a7a28838aeea65dc37a` |
| `postgres:16-alpine` (drill helper)                          | `sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d` |
| `alpine/socat:1.8.0.3`                                       | `sha256:beb4a68d9e4fe6b0f21ea774a0fde6c31f580dde6368939ed70100c5385b015e` |
| `coredns/coredns:1.12.2`                                     | `sha256:af8c8d35a5d184b386c4a6d1a012c8b218d40d1376474c7d071bb6c07201f47d` |
| `redis:7-alpine`                                             | `sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe` |
| `pgsty/silo:RELEASE.2026-11-12T00-00-00Z`                    | `sha256:c20d112390b9a9ce8c11b8af95ad35bcaa62f4759663c09c936cd8d2b511f329` |
| `traefik:v3.7.20`                                            | `sha256:8301d6f60957a422f98918aacf2b01482abde3e74ead3719aabdb7c64045fe28` |
| `distribution/distribution:3.0.0` (build registry upstream)  | `sha256:4ba3adf47f5c866e9a29288c758c5328ef03396cb8f5f6454463655fa8bc83e2` |
| `ghcr.io/letsencrypt/pebble:2.10.3` (TLS e2e)                | `sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef` |
| `ghcr.io/letsencrypt/pebble-challtestsrv:2.10.3` (TLS e2e)   | `sha256:0152c8cb506e2ecba2900ed47d23932e27e3e6575a7d2c8ef93c7719ee3dea4c` |
| `registry:2` (drill helper)                                  | `sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373` |
| `nginx:alpine` (drill helper base)                           | `sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae` |
| `node:26-alpine` (drill release-fixture base)                | `sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3` |
| `cloudflare/proxy-everything` (container egress interceptor) | `sha256:2ad982cde47939c10567677746361c7d5cccd029c75a4ab109860e2323bc7608` |

These are registry manifest/index digests, not locally computed config-object
IDs. Resolve one with:

```sh
docker buildx imagetools inspect postgres:16 --format '{{.Manifest.Digest}}'
```

### Build-time images

Every shipped control-plane Dockerfile is interpreted by the external
BuildKit Dockerfile frontend. The frontend is not part of the final image,
but it executes with builder privileges during release builds, so its exact
version and registry digest are pinned in the first `# syntax=` parser
directive of every shipped Dockerfile. The release image workflow and the
cell-image bake entrypoint also pass the same reference as the predefined
`BUILDKIT_SYNTAX` build argument. That override covers the runtime-repository
Dockerfiles used for the cell and container-agent images, so every release
build resolves the exact pinned frontend even when the Dockerfile is outside
this repository.

The `openflare-build-runner` release image additionally embeds two
third-party build images. They are build inputs rather than compose services,
but they are on the same supply-chain boundary because they provide the Docker
client and the BuildKit client/daemon used for application builds:

| image                                            | pinned digest                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------------- |
| `docker/dockerfile:1.29.0` (Dockerfile frontend) | `sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183` |
| `docker:27.5.1-cli`                              | `sha256:851f91d241214e7c6db86513b270d58776379aacc5eb9c4a87e5b47115e3065c` |
| `moby/buildkit:v0.35.1-rootless`                 | `sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be` |

The client and daemon references must stay identical in
`apps/build-runner/Dockerfile` and the `Release images` workflow inputs, and
must remain digest-pinned. `scripts/test/image-pinning.test.mjs` enforces
that alignment, the frontend syntax directive in every shipped Dockerfile,
and the matching frontend override in both release-build entrypoints;
`scripts/test/build-runner-container.test.mjs` enforces the resulting image
contents (a non-root runtime user, both client binaries and no baked
credential or socket).

### Generated application Dockerfile base images

Generated app Dockerfiles are rendered by `openflare-app-build` from the
maintained digest map in `packages/app-build/src/baseImages.ts`. Every base
image reference for a supported runtime is written as
`image:tag@sha256:<digest>` and the resolved pins are returned with the plan
and stored on the image build record. A `runtimeVersion` override outside the
supported map keeps building from its tag for compatibility and is not recorded
as a pin. Updating a supported runtime version means updating the tag, its
digest and the golden fixtures together.

`pnpm check:app-build-base-images --write` is the manual refresh path. It
resolves every upstream tag, rewrites the digest map, the golden Dockerfile
fixtures and this inventory in one consistent update, and refuses to write a
partial refresh when any tag cannot be resolved. The scheduled manifest
workflow runs the same refresh and keeps exactly one automation pull request
(`automation/app-build-base-image-digests`) up to date. That pull request runs
through the normal CI gate; automation never pushes the new digests to `main`.
If resolution, validation or publication fails, the workflow opens one
`[app-build] base image digest refresh failed` issue instead of silently
accepting stale pins.

The publication step must use a dedicated GitHub App rather than
`GITHUB_TOKEN`: pull requests opened by `GITHUB_TOKEN` do not start the
required `pull_request` checks. Create or choose an app with only **Contents:
read and write** and **Pull requests: read and write** repository permissions,
install it on this repository, and store its client ID in the
`APP_BASE_IMAGE_REFRESH_CLIENT_ID` Actions secret and its private key in the
`APP_BASE_IMAGE_REFRESH_PRIVATE_KEY` Actions secret. The workflow mints a
one-hour installation token restricted to those two permissions, uses it only
for the refresh branch and pull request, and revokes it when the job ends.

| image                                     | pinned digest                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------- |
| `debian:bookworm-slim`                    | `sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c` |
| `golang:1.19-bookworm`                    | `sha256:da9da58d86d106a5dda2ce249b00cf3b31cdd626ea41597e476de7b4eebad8c4` |
| `golang:1.20-bookworm`                    | `sha256:9fa9101141c01e9440216d32eb2b380b3c3079bea07aeab3546020cc91b3662c` |
| `golang:1.21-bookworm`                    | `sha256:c6a5b9308b3f3095e8fde83c8bf4d68bd101fce606c1a0a1394522542509dda9` |
| `golang:1.22-bookworm`                    | `sha256:3d699e4d15d0f8f13c9195c0632a16702b8cbdece2955af1c23b37ae5d55a253` |
| `golang:1.23-bookworm`                    | `sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| `golang:1.24-bookworm`                    | `sha256:1a6d4452c65dea36aac2e2d606b01b4a029ec90cc1ae53890540ce6173ea77ac` |
| `golang:1.25-bookworm`                    | `sha256:3b4a11519ad929d1e1d261a12cff056f0c85b735253d7d861346b9c6f8b36437` |
| `nginxinc/nginx-unprivileged:1.27-alpine` | `sha256:65e3e85dbaed8ba248841d9d58a899b6197106c23cb0ff1a132b7bfe0547e4c0` |
| `node:16-bookworm-slim`                   | `sha256:89061680359f5d9103d24f0066e2c96a8018c24d5c4fe8eb8d59d16dd4ab64ba` |
| `node:18-bookworm-slim`                   | `sha256:f9ab18e354e6855ae56ef2b290dd225c1e51a564f87584b9bd21dd651838830e` |
| `node:20-bookworm-slim`                   | `sha256:2cf067cfed83d5ea958367df9f966191a942351a2df77d6f0193e162b5febfc0` |
| `node:22-bookworm-slim`                   | `sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e` |
| `node:24-bookworm-slim`                   | `sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202` |
| `node:26-bookworm-slim`                   | `sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214` |
| `python:3.10-slim`                        | `sha256:6ff506466f8b1e981719b468cc0023b8ef000b983cdec0eafe119d01f379e31d` |
| `python:3.11-slim`                        | `sha256:460ebf263e489b10d56154d7e3f4380623a3dbbb28c1c71d49a0a9766864801d` |
| `python:3.12-slim`                        | `sha256:df5f432ededef71dda688441d1e57f631b2427541ac6cce5cf65da41745d3f76` |
| `python:3.13-slim`                        | `sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f` |
| `python:3.14-slim`                        | `sha256:6d1ef73b35eb9aa9e2e268517bc82e2e8ec7a74dbac397b46c70b020331084d0` |
| `python:3.9-slim`                         | `sha256:2d97f6910b16bd338d3060f261f53f144965f755599aab1acda1e13cf1731b1b` |

## Updating a third-party image pin

Never update the tag in one place and leave the old digest behind. The update
unit is **upstream reference + digest + tests/docs**:

1. Choose the exact upstream tag to move to.
2. Resolve the digest with `docker buildx imagetools inspect` as above. For a
   multi-architecture image this is the manifest-list/index digest.
3. Update every compose/e2e/drill occurrence in the same commit. For the
   Dockerfile frontend, update every shipped Dockerfile syntax directive and
   both release-build `BUILDKIT_SYNTAX` overrides in the same commit instead.
4. Update the inventory table above.
5. Run `node --test scripts/test/image-pinning.test.mjs` and the installer
   test suite. The regression test discovers every compose YAML file in the
   repository — including dev, e2e and CI overlays — and fails if a mutable
   third-party default or an inventory drift is reintroduced. The same test
   also covers the digest-pinned Dockerfile syntax frontend, Dockerfile base
   images (every `FROM` must resolve, through its in-file `ARG` default, to a
   digest-pinned reference), GitHub workflow service images, and the container
   egress interceptor default; every pin in the test inventory must also
   appear in the table above.

Dependabot (`.github/dependabot.yml`) proposes third-party pin updates for
Dockerfiles, compose files, GitHub Actions and npm dependencies (grouped
weekly at the repository root, with Node major updates ignored and
`@peculiar/x509` major 3 ignored until `@simplewebauthn/server` moves off the
x509 2 line). A dependabot
bump is only part of the update unit above: land it together with the inventory
table and test-map changes, or the regression test correctly rejects the drift.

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

## Worker nodes

`scripts/install-node.sh` applies the same evidence to the cell stack of a
worker node. Before pulling, it resolves the release tag (`OPENFLARE_IMAGE_TAG`
from the environment, then the node's persisted `.env`, then the checkout's
compose default), downloads and sigstore-verifies that release's
`image-digests.txt` through `scripts/install/node-release-digests.sh` (which
sources the installer's own `core.sh`, `sigstore.sh` and `compose.sh`), checks
that its `# tag:` header names the requested release, and writes the node's
compose project with `openflare-<name>:<tag>@sha256:<digest>` references for
`openflare-host`, `openflare-cell-controller`, `openflare-provider` and
`openflare-sql` (`scripts/install-node-pin-images.mjs`). A missing, unsigned,
mismatched or incomplete record stops the install before the node is touched;
no first-party image is ever pulled by tag alone. The registry prefix stays
`${OPENFLARE_REGISTRY:-ghcr.io/becoolme}`, so a mirror that copies manifests
unchanged keeps working. A node install runs from an arbitrary checkout, so
the evidence is not bound to the checkout commit there; the image digests are
what the node consumes. Upgrading a node means re-running the installer with
the new tag. The verifier knobs and the
`OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1` escape hatch below apply unchanged
(the hatch skips the signature check, never the digest pin).

## Signature verification

`install.sh.sha256` and `ofctl.sha256` remain transport/TOFU integrity checks
only. They detect corruption and accidental asset mismatch; they do not
authenticate the release. Release authentication is sigstore keyless signing,
implemented end to end:

1. `release-images.yml` keyless-signs `install.sh`, `ofctl`, the `install`
   bootstrap and `image-digests.txt`
   with GitHub Actions OIDC (`cosign sign-blob`) and publishes the
   `.sigstore.json` bundles as release assets in the same upload transaction
   as the evidence itself. The digest record additionally carries a signed
   `# commit: <sha>` binding line recording the release commit and a signed
   `# compose-sha256: <sha256>` binding line pinning the direct-compose
   tarball's exact bytes. Every pushed
   platform image is signed by digest and the assembled manifest list is signed
   by digest too (`cosign sign`) as defense in depth for consumers that verify
   images directly; the installer/updater chain below does not depend on image
   signatures. The pinned cosign binary is selected per host architecture
   (`amd64` or `arm64`), with both sha256 pins in `cosign-pin.env`.
2. The one-line bootstrap (`install`) enforces the same verification for
   the asset it executes. It downloads `ofctl` and `ofctl.sigstore.json` for
   the resolved tag, acquires a cosign binary whose sha256 must match the
   embedded pin (byte-identical to `scripts/release/cosign-pin.env`; the
   binary never executes before the pin comparison passes), and verifies
   the bundle requiring certificate issuer
   `https://token.actions.githubusercontent.com` and the exact identity
   `https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main`.
   The identity is pinned to the canonical repository: `OPENFLARE_RELEASE_REPO`
   retargets the download slug only when it names the canonical repository,
   or when a deliberate mirror operator sets
   `OPENFLARE_ALLOW_MIRROR_RELEASE_REPO=1` explicitly (only then does the
   identity follow the mirror slug). Any other value is refused before any
   download, so a leaked CI/sudo environment cannot re-trust a fork's
   signer while the checks still pass. The same early validation enforces
   the installer/updater cosign rules: `OPENFLARE_COSIGN_SHA256` is valid
   only together with `OPENFLARE_COSIGN_URL` or `OPENFLARE_COSIGN_BIN`, and
   URL/BIN are mutually exclusive. A missing bundle,
   an undownloadable or pin-mismatched verifier, or a failed verification
   is fatal before anything is installed or executed; the explicit
   `OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1` hatch (below) is the only
   way back to sha256-only execution. Operators who prefer to verify the
   asset they execute (`ofctl`, or the `install.sh` shim) before execution
   with an independently installed cosign — the external trust bootstrap —
   can still do exactly that:

   ```sh
   cosign verify-blob --bundle ofctl.sigstore.json \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com \
     --certificate-identity https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main \
     ofctl
   ```

   The documented one-liner `curl -fsSL .../releases/latest/download/install | sudo -E sh`
   is trust-on-first-use for the bootstrap script itself: it executes over
   TLS before the checks above can run, because the verification logic is
   part of the payload being executed, and `latest` moves at publish time.
   The verified path pins a tag and verifies the `install` asset before
   execution, exactly like `install.sh`:

   ```sh
   tag=vX.Y.Z
   base="https://github.com/becoolme/openflare-control/releases/download/$tag"
   curl -fsSLO "$base/install" "$base/install.sha256" "$base/install.sigstore.json"
   sha256sum -c install.sha256
   cosign verify-blob --bundle install.sigstore.json \
     --certificate-identity https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com \
     install
   OPENFLARE_VERSION=$tag sudo -E sh install
   ```

   The workflow signs only when dispatched from the default branch after
   verifying the named tag resolves to a commit on `main` (see
   docs/security/release-authorization.md), and the signed digest record
   binds that exact commit separately. A bundle signed by a same-named
   workflow file carried by a tag or branch ref never satisfies the
   identity above. Releases published before this change were signed
   with the previous tag-ref identity, which current verifiers no longer
   accept; install or upgrade across that boundary manually with the new
   bootstrap (see docs/security/release-authorization.md).

3. After that bootstrap the installer is trusted, and everything it downloads
   is verified before use. The installer acquires a cosign binary whose
   sha256 must match the pin embedded in the installer source
   (`scripts/release/cosign-pin.env`); the binary never executes before the
   pin comparison passes. With it the installer verifies the
   `image-digests.txt` bundle against the exact release-workflow identity
   above, then
   verifies the signed commit binding against the commit the release tag
   actually resolves to — so a moved/clobbered tag cannot pair genuine signed
   evidence with different checkout content. This verification runs
   immediately after the exact-tag checkout, before configuration writes,
   template rendering, or compose validation consume any checkout content;
   the pull path reuses the already-verified evidence. Only then does the
   phase-1 digest comparison run.
4. The updater performs the same verification pre-mutation on every upgrade:
   pinned cosign (preferring the sha256-verified copy embedded in the
   digest-verified updater image itself), exact-identity bundle verification,
   commit binding against the local checkout's tag resolution. Update
   discovery treats a release without a well-formed bundle as incomplete —
   unsigned releases go invisible rather than being silently accepted
   (evidence gate `image-digests-train-v2-sigstore`).
5. After the platform converges, the updater also verifies and replaces the
   installed host `ofctl` from the target tag. The published `ofctl.sha256`
   is checked first, then the downloaded binary's sha256 must equal the
   `# ofctl-sha256:` binding in that tag's verified signed digest evidence,
   then the `ofctl.sigstore.json` bundle with the same pinned verifier and
   exact release-workflow identity. The binding check prevents a validly
   signed `ofctl` from a different release tag from being substituted under
   the target tag. Only after all checks pass are the bytes atomically renamed
   over the CLI path from the deployment env (`OPENFLARE_OFCTL_PATH`). The
   unsigned-evidence escape hatch does not apply to this replacement because
   the CLI executes as root on the host; a failure is logged and leaves the
   existing binary in place.
6. Failure is fatal everywhere else. The typed error taxonomy distinguishes a
   missing bundle asset, a malformed bundle, a wrong signer identity, content
   tampering, verifier unavailability/pin mismatch and commit-binding
   mismatches, because each has a different operator response.

Trust-chain shape: the operator-verified `ofctl` (or `install.sh`) — verified
externally, or by the one-line bootstrap with its own pin-verified cosign —
authenticates
the installer; the embedded pin authenticates the cosign binary; cosign
authenticates the sigstore bundle; the bundle authenticates the digest
record; the digest record authenticates the pulled images and pins the stable
installer assets, including the host `ofctl` replacement. Its compose-hash
binding authenticates the direct-compose tarball, whose image references carry
those digests directly. The updater image
is itself digest-verified release-train content, so its embedded pin is
trusted by transitivity from the initial installation. No step vouches for
itself, and no network transport is ever the authenticator.

### Supply-chain evidence

A release publishes four independent kinds of evidence. They answer different
questions and are not interchangeable:

| Evidence          | Question it answers                                                   | Where it lives                                                                  |
| ----------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| cosign signature  | Did the default-branch release workflow sign these bytes?             | `*.sigstore.json` assets and registry signatures                                |
| SPDX SBOM         | What packages and files are inside this image?                        | `sboms/*.spdx.json` release assets and a BuildKit SBOM attestation on the image |
| Build provenance  | Which repository, commit, workflow and inputs produced this artifact? | GitHub attestation store                                                        |
| OpenSSF Scorecard | How does the repository's supply-chain posture look?                  | Code scanning and the public badge                                              |

The workflow generates an SPDX SBOM for every release-train image on every
release platform (`<image>-amd64.spdx.json`, `<image>-arm64.spdx.json`) and
writes `sboms.manifest.txt` listing the set. Each SBOM and the manifest are keyless
signed with the same release-workflow identity as the rest of the release evidence, so
a replaced SBOM is detectable:

```sh
cosign verify-blob --bundle openflare-plane-amd64.spdx.json.sigstore.json \
  --certificate-identity https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  openflare-plane-amd64.spdx.json
```

The image also carries a BuildKit SBOM and provenance attestation in the
registry. The release assets carry a GitHub build-provenance attestation:

```sh
gh attestation verify image-digests.txt --repo becoolme/openflare-control
gh attestation verify openflare-plane-amd64.spdx.json --repo becoolme/openflare-control
```

For an image:

```sh
gh attestation verify oci://ghcr.io/becoolme/openflare-plane:<tag> \
  --repo becoolme/openflare-control
```

The practical chain is still the signed `image-digests.txt` record: it binds
the tag to the exact image digests, and the installer/updater fail closed if a
pulled image does not match. SBOM and provenance are additional evidence for
operators, scanners and admission controllers; they do not replace the digest
comparison.

The Scorecard workflow runs on `main`, on branch-protection changes and weekly.
It uploads SARIF to code scanning and publishes the public result; the README
badge links to the viewer. A low score is an actionable finding, not an install
blocker.

### Escape hatch and air-gap operation

`OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1` disables signature verification
in the bootstrap, installer and updater (the digest comparison still runs).
This is a deliberate security regression for emergencies only: every side
logs a loud warning, the installer renders it into the deployment env so
updates inherit exactly the operator's policy, and the setting is validated
as a strict boolean. It must never appear in a stock installation.

Air-gap and mirror operators can stage verification offline:

- `OPENFLARE_RELEASE_REPO` + `OPENFLARE_ALLOW_MIRROR_RELEASE_REPO=1` —
  deliberate mirror mode for the bootstrap only: the download slug and the
  sigstore identity both follow the named mirror repository (its release
  workflow becomes the trusted signer). Without the explicit opt-in, any
  non-canonical `OPENFLARE_RELEASE_REPO` is refused.
- `OPENFLARE_COSIGN_BIN` — pre-staged verifier binary (sha256-pin-verified
  before execution regardless of provenance), or `OPENFLARE_COSIGN_URL` /
  `OPENFLARE_COSIGN_SHA256` for a mirror download with an adjusted pin.
  The sha is valid only together with URL or BIN, and URL/BIN are mutually
  exclusive — the bootstrap enforces the same pairing as the installer
  and updater, including under the unsigned-assets hatch.
- `OPENFLARE_SIGSTORE_TRUSTED_ROOT` — a sigstore trusted-root JSON file for
  fully offline bundle verification without TUF network access. On the host
  it must live under the config root so the updater container sees it at the
  same absolute path.

Updater release downloads validate every redirect before requesting the
target. A mirror must serve the assets directly or redirect only within the
exact mirror host; non-HTTPS and cross-host redirect targets are refused.
Canonical GitHub release URLs may cross only to GitHub's release-asset CDN
hosts.

### Test and fixture posture

`scripts/test/multiarch-release.test.mjs` covers the per-platform evidence
format, manifest-list assembly, the legacy digest-line compatibility contract,
and the workflow guardrails that keep a single-platform build away from the
canonical tag. `scripts/install/test/run-tests.sh` covers installer selection
and failure for missing/mismatched platform records, and
`apps/updater/test/releaseImageDigests.test.mjs` covers the updater side.

`scripts/test/sigstore-verification.test.mjs` verifies a real keyless fixture
bundle (produced by the `sign-test-fixture.yml` workflow) with the real cosign
binary, offline through a committed trusted root — positive exact-identity
verification plus negative wrong-identity and tampered-content rejection. The
fixture identity is deliberately the fixture workflow, never the release
workflow, so fixture signatures cannot forge release evidence. The same test
enforces pin alignment across `cosign-pin.env`, the installer, the updater
runtime and the updater image build. The updater end-to-end drill fakes only
the cosign execution seam (a shape-validating fixture binary served through
the genuine pinned-download path) because a drill cannot mint real keyless
signatures without OIDC.
