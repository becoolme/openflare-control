---
title: "Operator CLI (`ofctl`) reference"
description: Install, verify and version-alignment behavior of ofctl, plus every command, common option and bootstrap environment variable for the self-hosted Docker all-in-one operator CLI.
---

`ofctl` is the operator CLI for a self-hosted Docker all-in-one installation. It is released by this repository under the same release tag and the same signing as the release images, and runs as root on the server it manages. It installs the stack, reports status, starts and stops services, streams logs, reads and changes non-secret configuration, backs up and restores, delegates upgrades and rollbacks to the updater, and removes the stack.

`of` — documented in the [`of` CLI reference](/reference/cli/) — is the separate developer CLI for building and deploying workers. It is not involved in operating a server.

## Install

Run the release bootstrap through `sudo -E`: the bootstrap needs root to write `/usr/local/bin/ofctl` and `ofctl install` requires root, and `-E` preserves exported variables such as the Cloudflare API tokens.

```bash
# resolves the tag, verifies ofctl's sha256 and sigstore bundle, installs it
# to /usr/local/bin/ofctl, and runs `ofctl install`
curl -fsSL https://github.com/becoolme/openflare-control/releases/latest/download/install | sudo -E sh
```

The bootstrap installs `ofctl` to `/usr/local/bin/ofctl` by default; set `OPENFLARE_OFCTL_INSTALL_DIR` (exported so `sudo -E` keeps it) to choose another destination directory. The installer persists the installed path as `OPENFLARE_OFCTL_PATH` in the deployment env so the updater can replace that exact file on a later upgrade.

The one-liner is trust-on-first-use (TOFU) for the bootstrap script itself: it executes over TLS to GitHub before any signature check can run, because the verification logic is part of the payload being executed, and `latest` moves as new releases publish. Once running, the bootstrap verifies the downloaded `ofctl` before installing or executing it: the published sha256 must match, and the sigstore bundle must verify with a sha256-pin-verified cosign under the exact release-workflow certificate identity (`https://github.com/becoolme/openflare-control/.github/workflows/release-images.yml@refs/heads/main`, issuer `https://token.actions.githubusercontent.com`).

For the verified path, pin a tag, download the bootstrap with its checksum and signature assets, verify both with an independently obtained `cosign`, and only then run it:

```bash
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

The sha256 asset is a transport integrity check (it proves the bytes match the published checksum); the sigstore check is the authenticity proof. Both must pass before `sh install` runs. The same verified bootstrap is available from [One-click install](/docker/one-click-install/).

## Version alignment

A release-packaged `ofctl` carries exactly one release tag. It refuses to manage an installation pinned to a different release (the installer path fails with `E_RELEASE_UPGRADE_BYPASS`, and `ofctl` mutation commands fail with `E_RELEASE_MISMATCH`), except for `upgrade`, `rollback`, `doctor` and `status`. To manage a differently pinned installation, run the `ofctl` of that release, or use `upgrade`.

A successful in-panel upgrade replaces the installed CLI with the target release's `ofctl` asset after verifying its published sha256, its `# ofctl-sha256:` binding in the tag's signed digest evidence, and its sigstore signature with the pinned verifier. Releases that publish no CLI asset (rc releases do not) are skipped; if replacement fails, the platform upgrade still succeeds and the reason is recorded in the job log. A manual `docker compose` upgrade or rollback does not refresh `ofctl`, so replace the CLI yourself from the target release's verified asset; see [Manual upgrade](/operations/upgrades/#manual-upgrade).

## Commands

| Command | Behaviour |
| --- | --- |
| `ofctl install` | The existing install flow. Interactive prompts by default, `--non-interactive` with flags/env, and `--config FILE` for non-secret answers. Secrets are refused in answer files and on argv. Use `sudo -E` so exported variables reach the installer. |
| `ofctl status [--json]` | Read-only release tag, service state/health, updater state, backup encryption status (warns when `OPENFLARE_BACKUP_AGE_RECIPIENTS` has no valid public recipient) and locally readable certificate expiry. Never takes the install lock. |
| `ofctl doctor` | The installer's read-only health report; exits 1 on FAIL. |
| `ofctl start / stop / restart [s]` | Compose with the installation's own config root, env file, profiles and overlay order, the same resolution the updater uses. |
| `ofctl logs [s] [-f] [--since T]` | The same resolution, read-only. |
| `ofctl upgrade` | Delegates to the updater's own job and lock: no second upgrade implementation. Streams progress and exits non-zero on failure, and reports bytes reclaimed by post-upgrade release image pruning. Supports `--to TAG`, `--channel stable`, `--channel rc`, `--enable-updater` and `--keep-images`. |
| `ofctl rollback [--to TAG]` | Delegates to the updater's operator-triggered rollback job. Reads its read-only admission preview, starts and streams the job, and exits non-zero on refusal or failure. `--to` must equal the recorded previous release; `--dry-run` runs the same preview. |
| `ofctl repair-updater` | The installer's `--repair-updater` path. |
| `ofctl config get KEY` | Prints one non-secret configuration value from the authoritative env file. Secret keys are refused. `--json` prints `{"key":…,"value":…}`. |
| `ofctl config set KEY VALUE` | Changes one non-secret value through the installer's `--reconfigure` path, then reconciles the stack. Secrets, the release pin and installation layout keys are refused. |
| `ofctl config keys` | Lists the keys `config set` accepts. |
| `ofctl backup [--output DIR]` | Enqueues the existing backup-runner manual job through the plane API, streams its state, verifies the artifact sha256 and copies the artifact plus a fresh `.sha256` sidecar to `DIR` (default: the current directory). No second backup implementation. |
| `ofctl restore --prepare ARCHIVE --sha256 HEX` | Verifies the archive against the independently supplied console/API digest, decrypts into a private staging directory, validates the archive member shape, `manifest.json`, `plane.pgdump`, `state/.env` and the release pin, and writes a `0600` restore plan. Changes nothing on the host. |
| `ofctl restore --confirm --plan FILE` | Re-verifies the archive against the plan and applies it through the release checkout's `scripts/restore.sh`. Destructive: the config root must be empty, exactly like the existing restore procedure. |
| `ofctl uninstall [--purge-data [--confirm-purge]]` | Stops and removes the stack. Keeps volumes and the config root unless `--purge-data` is confirmed by typing `purge` on a terminal, or by the separate `--confirm-purge` flag for a scripted run. `--yes` never confirms a purge; unsafe config-root paths are refused. |

`ofctl upgrade --enable-updater` enables the optional `update` profile through the installer's supported `--reconfigure --enable-updater` path, then starts an upgrade to the newest eligible release (or the `--to` target). To enable the updater without starting an upgrade, run `sudo ofctl install --reconfigure --enable-updater`. See [Upgrades](/operations/upgrades/#enable-the-updater).

After a successful upgrade, the updater prunes local first-party release images older than the previous release and reports the bytes reclaimed; the current and previous release tags remain for offline rollback, and `--keep-images` opts out. `ofctl doctor` lists what the next upgrade would prune. See [Upgrades](/operations/upgrades/#run-an-upgrade).

`ofctl backup` is a terminal front end for the same manual backup job the console enqueues. `ofctl restore` prepares first, then applies; the prepared plan records the exact archive digest and the archive is re-verified before anything is written, so swapping the file after validation is refused. The operator must supply that digest with `--sha256` from the console/API backup record. The adjacent `.sha256` sidecar remains useful corruption detection, but because it sits in the same trust domain as the archive it is never restore authorization; `restore.sh --verify-only` may use it only with the explicit `--trust-adjacent-sidecar` inspection flag. Archive member validation before extraction uses the host `python3` tar parser. It also bounds the inventory before anything is written as root: 100,000 raw archive member-table or extracted filesystem entries, 64 GiB per member and 256 GiB of expanded files by default, with at least 1 GiB left free on the extraction filesystem after the member payload and per-member filesystem-entry overhead estimate. Validation itself is limited to 1 GiB of memory and, by default, 1,800 seconds of wall clock (it decompresses the whole archive; raise `OPENFLARE_RESTORE_VALIDATION_TIMEOUT_SECONDS`, up to 86,400, for a larger backup or a slow disk), member names and normalized paths to 1,024 characters, normalized paths to 64 components, and each pax/GNU long-name metadata header to 1 MiB. Sparse member representations are rejected before their variable-length maps are parsed. Raise `OPENFLARE_RESTORE_MAX_MEMBERS`, `OPENFLARE_RESTORE_MAX_MEMBER_BYTES` or `OPENFLARE_RESTORE_MAX_TOTAL_BYTES` when restoring a legitimately larger control-plane backup; hard ceilings of 1,000,000 members, 1 TiB per member and 4 TiB total fail closed rather than disabling the resource bound. `OPENFLARE_RESTORE_MIN_FREE_BYTES` adjusts the filesystem headroom check and is capped at the signed 64-bit integer range. Apply needs the release checkout's `scripts/restore.sh` (found under `OPENFLARE_INSTALL_DIR`, default `/opt/openflare`, or override it with `OPENFLARE_RESTORE_SCRIPT`). It is never resolved from the current working directory: a planted `$PWD/scripts/restore.sh` must not be able to run as root on a fresh recovery host. Because a disaster restore may have no surviving installation, it is the one command that does not load the installation or enforce release alignment; it does refuse a non-empty config root exactly like the existing procedure.

Every other mutating command takes the installer lock and honours the updater exclusion check. `--dry-run` prints the same refusals and the planned Compose invocations without changing the host. Non-TTY input or `--json` never implies `--yes`.

## Common options

| Option | Meaning |
| --- | --- |
| `--config-root PATH` | Configuration root; default `/var/lib/openflare`. |
| `--env-file PATH` | Authoritative env file; default `<config-root>/.env`. |
| `--install-dir PATH` | Release checkout; default is the env file's install directory. |
| `--dry-run` | Print planned actions and refusals without changing the host. |
| `--json` | Machine-readable output (used by `status`). |
| `--yes` | Answer confirmation prompts with yes; never confirms `uninstall --purge-data`. |
| `--verbose`, `-v` | Print extra `debug:` lines. |
| `--version` | Print this `ofctl` binary's release tag. |
| `--help`, `-h` | Print usage. |

## Bootstrap environment variables

The bootstrap executes its environment; these variables control it:

| Variable | Meaning |
| --- | --- |
| `OPENFLARE_VERSION` | Exact stable tag to install. When unset, the bootstrap resolves the latest stable release. |
| `OPENFLARE_OFCTL_INSTALL_DIR` | Destination directory for the `ofctl` binary; default `/usr/local/bin`. |
| `OPENFLARE_RELEASE_BASE_URL` | Release download base URL; default `https://github.com/becoolme/openflare-control/releases/download`. |
| `OPENFLARE_RELEASE_REPO` | Release repository `owner/repo`. Only the canonical `becoolme/openflare-control` is accepted unless mirror mode is explicit. |
| `OPENFLARE_ALLOW_MIRROR_RELEASE_REPO` | Set to `1` to explicitly allow a non-canonical `OPENFLARE_RELEASE_REPO`; the sigstore identity then follows the mirror repository. |
| `OPENFLARE_COSIGN_BIN` | Pre-staged cosign verifier binary (still sha256-pin-verified before execution); mutually exclusive with `OPENFLARE_COSIGN_URL`. |
| `OPENFLARE_COSIGN_URL` | cosign download mirror URL (pin-verified); mutually exclusive with `OPENFLARE_COSIGN_BIN`. |
| `OPENFLARE_COSIGN_SHA256` | Expected sha256 (64 lowercase hex characters) for the cosign binary; valid only together with `OPENFLARE_COSIGN_URL` or `OPENFLARE_COSIGN_BIN`. |
| `OPENFLARE_SIGSTORE_TRUSTED_ROOT` | Sigstore trusted-root JSON for offline bundle verification. |
| `OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS` | Escape hatch for air-gap/mirror operators: set to `1` to skip sigstore verification while keeping the sha256 check. Never use it on a stock installation. |
| `OPENFLARE_BOOTSTRAP_DRY_RUN` | Set to `1` to print the resolved tag and URLs without changing anything. |

Bootstrap trust-root environment invariants mirror the installer and updater validation, because a `curl | sudo -E sh` run inherits its wrapper's environment:

- `OPENFLARE_RELEASE_REPO` is accepted only with the canonical value `becoolme/openflare-control`. Any other repository is refused before any download, instead of deriving the sigstore identity from itself and re-trusting a fork's signer while the checks still pass. A deliberate mirror operator sets `OPENFLARE_ALLOW_MIRROR_RELEASE_REPO=1` explicitly; only then does the identity follow the mirror repository.
- `OPENFLARE_COSIGN_SHA256` (64 lowercase hex characters) is valid only together with `OPENFLARE_COSIGN_URL` or `OPENFLARE_COSIGN_BIN`; a standalone value is refused instead of re-pinning the verifier for the default cosign download URL.
- `OPENFLARE_COSIGN_URL` and `OPENFLARE_COSIGN_BIN` are mutually exclusive.

These refusals apply even under `OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1`, exactly as in the installer. The installer and updater also verify the signed `image-digests.txt` evidence; see [Release images](/reference/release-images/) and [Upgrades](/operations/upgrades/) for the full release and upgrade model.
