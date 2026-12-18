# Real-machine installer verification

The installer's strongest checks only run on a real host. This workflow turns
the previous manual `colo001` process into a repeatable, manually triggered
GitHub Actions run:

`.github/workflows/real-install.yml`

It is **never** triggered by a push or schedule. It downloads the published
`ofctl` asset and the `install.sh` compatibility asset from a release tag,
verifies both checksums, copies them over SSH, and runs one of three modes:

| Mode                  | What it does                                                                                                                                                          | Changes the host? |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `preflight` (default) | OS, Docker, disk and operator-CLI preflight via `ofctl install --stage preflight`                                                                                     | No                |
| `doctor`              | post-install health report via `ofctl doctor`, then machine-readable state via `ofctl status --json`                                                                  | No                |
| `install`             | full non-interactive install via `ofctl install --non-interactive --config`, then `ofctl doctor`, `ofctl status --json` and one `install.sh doctor` compatibility run | Yes               |

## Prerequisites

1. A dedicated host (currently `colo001`) on **Ubuntu 24.04**. The old CentOS
   7 image is unsupported; the workflow fails closed on a different OS.
2. A GitHub **Environment** named `real-install` with required reviewers.
   In the environment settings, set **Deployment branches and tags** to
   _Selected branches and tags_ with exactly one branch rule, `main`. The
   `install` mode is destructive; the environment approval is the primary human
   gate. Together with environment-only secrets, the branch policy is the
   protection a workflow edited on another branch cannot drop without losing
   access to the secrets. The workflow itself is also main-only and re-verifies
   that the dispatcher is an `admin`/`maintain` collaborator before checkout or
   secret use.
3. Store these four values as **environment secrets** on `real-install`,
   **not repository secrets**. Add them to the environment first, then delete any
   repository-level copies (in that order, so the credential exists somewhere
   at all times). A repository-level copy would remain available to a branch
   workflow revision that removed the `environment` reference.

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
5. On the host, a non-secret answer file (default
   `~/.openflare-test/answers.env`) for `install` mode. It uses the installer's
   dotenv answer-file syntax and is passed to `ofctl install --config`. That
   parser refuses secret keys, so Cloudflare tokens, passwords and other
   secrets stay in the environment file above. The two files must agree on the
   installation layout (`OPENFLARE_CONFIG_ROOT`, `OPENFLARE_INSTALL_DIR` and
   `OPENFLARE_ENV_FILE`) because the post-install `ofctl doctor` and
   `ofctl status --json` calls read the installation through the environment
   file.

The workflow never prints either file. The installer is responsible for
redacting secrets from its own output.

## Running it

Use **Actions → Real-machine installer verification → Run workflow** from
`main` (a dispatch attempted from another ref is refused before checkout):

```text
release_tag:        v0.14.1
mode:               preflight
confirm:            (empty)
remote_env_file:    ~/.openflare-test/env
remote_config_file: ~/.openflare-test/answers.env
```

For a full install, the confirmation string must match the tag exactly:

```text
mode:      install
confirm:   install:v0.14.1
```

A mismatch fails before any SSH connection is opened. A successful run uploads
`real-install-<tag>-<mode>.log` as an artifact for 14 days.

## What it proves

- the published `ofctl` and `install.sh` assets download, their `.sha256`
  sidecars verify, and `bash -n` accepts both;
- the exact bytes arrive on the host (remote checksum comparison);
- the host is Ubuntu 24.04 and the client's SSH trust is pinned;
- `ofctl install --stage preflight` runs against Docker, disk, ports, systemd
  and the network rather than mocked shell functions;
- a full install runs unattended with the same env and `--config` contract
  users use, followed by `ofctl doctor`, `ofctl status --json`, and exactly one
  `install.sh doctor` run through the backward-compatible shim.

## What it does not prove

- Every distribution, architecture or cloud provider. It is one known host.
- A clean-host install from zero unless the environment file and the host are
  actually reset for that run. Re-running `install` without `--reconfigure` is
  not an incremental operation; see the installer's repeat-install semantics.
- Release authenticity by itself: this workflow checks sha256 because it
  consumes the asset, while the signed installer/updater path is the
  supply-chain authority (`docs/image-pinning.md`).
