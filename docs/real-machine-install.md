# Real-machine installer verification

The installer's strongest checks only run on a real host. This workflow turns
the previous manual `colo001` process into a repeatable, manually triggered
GitHub Actions run:

`.github/workflows/real-install.yml`

It is **never** triggered by a push or schedule. It downloads the published
`install.sh` from a release tag, verifies its checksum, copies it over SSH,
and runs one of three modes:

| Mode                  | What it does                                                        | Changes the host? |
| --------------------- | ------------------------------------------------------------------- | ----------------- |
| `preflight` (default) | OS, Docker, disk and installer preflight via `--stage preflight`    | No                |
| `doctor`              | post-install health report via `install.sh doctor`                  | No                |
| `install`             | full non-interactive install with `--install-docker`, then `doctor` | Yes               |

## Prerequisites

1. A dedicated host (currently `colo001`) on **Ubuntu 24.04**. The old CentOS
   7 image is unsupported; the workflow fails closed on a different OS.
2. A GitHub **Environment** named `real-install` with required reviewers.
   The `install` mode is destructive; the environment approval is the
   primary human gate.
3. Repository/environment secrets:

| Secret                     | Meaning                                    |
| -------------------------- | ------------------------------------------ |
| `REAL_INSTALL_HOST`        | SSH host or IP of the verification machine |
| `REAL_INSTALL_USER`        | SSH user with sudo                         |
| `REAL_INSTALL_SSH_KEY`     | private key for that user                  |
| `REAL_INSTALL_KNOWN_HOSTS` | pinned `known_hosts` line for the host     |

4. On the host, an installer environment file (default
   `~/.openflare-test/env`) containing the same inputs a real install needs:
   `OPENFLARE_BASE_DOMAIN`, `OPENFLARE_ACME_EMAIL`, the Cloudflare API tokens,
   and any optional flags (`OPENFLARE_ENABLE_UPDATER`, container settings, …).
   Loopback-only installs can leave the Cloudflare values out; the installer
   fails closed when they are required and missing.

The workflow never prints the env file. The installer is responsible for
redacting secrets from its own output.

## Running it

Use **Actions → Real-machine installer verification → Run workflow**:

```text
release_tag:      v0.14.1
mode:             preflight
confirm:          (empty)
remote_env_file:  ~/.openflare-test/env
```

For a full install, the confirmation string must match the tag exactly:

```text
mode:      install
confirm:   install:v0.14.1
```

A mismatch fails before any SSH connection is opened. A successful run uploads
`real-install-<tag>-<mode>.log` as an artifact for 14 days.

## What it proves

- the published asset downloads, its `.sha256` verifies, and `bash -n` accepts it;
- the exact bytes arrive on the host (remote checksum comparison);
- the host is Ubuntu 24.04 and the client's SSH trust is pinned;
- the installer's real preflight runs against Docker, disk, ports, systemd and
  the network rather than mocked shell functions;
- a full install can run unattended with the same env contract users use,
  followed by `install.sh doctor`.

## What it does not prove

- Every distribution, architecture or cloud provider. It is one known host.
- A clean-host install from zero unless the environment file and the host are
  actually reset for that run. Re-running `install` without `--reconfigure` is
  not an incremental operation; see the installer's repeat-install semantics.
- Release authenticity by itself: this workflow checks sha256 because it
  consumes the asset, while the signed installer/updater path is the
  supply-chain authority (`docs/image-pinning.md`).
