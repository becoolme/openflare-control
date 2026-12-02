## CLI direction (decided 2026-11-28)

The `of` CLI stays in **Rust** — extend `vrt-local/src/bin/of.rs` in becool/openflare,
no TypeScript rewrite. Target shape (user requirement): wrangler-aligned commands against
the control plane — `of login` with multi-profile credential storage (`--profile`/`OF_PROFILE`,
configurable target site incl. local all-in-one), `of deploy/build/dev` plus resource
subcommands (`kv`/`r2`/`d1`/`queues`) over the plane REST API. Installable distribution.
Existing base: deploy/check/dev/logs/rollback/hostnames/secret already exist in standalone
mode, and `of deploy --url --token-file` already speaks HTTP to a remote target.

Pending merges before CLI work: control#117 (wildcard DNS), openflare#189 (duplicateBundle),
control#118 (default worker hostname — still needs e2e assertion + live verification).
After openflare#189 merges: pin bump + runtime image rebuild.

## Test machines

| alias     | host         | user | key              | purpose                                                               |
| --------- | ------------ | ---- | ---------------- | --------------------------------------------------------------------- |
| `colo001` | 23.94.184.85 | root | `~/.ssh/colo001` | **openflare one-click live verification only — NOT for k3s clusters** |

colo001 notes (as of 2026-12-01): KVM VM at colocrossing, 4 vCPU / 7.6 GB RAM /
79 GB disk, public IP directly on the interface (no NAT, so hairpin workarounds
do not apply). Currently CentOS 7 (kernel 3.10) which the installer does NOT
support — automatic Docker installation covers Debian/Ubuntu only, and the
release targets modern kernels. Needs an OS reinstall (Ubuntu 24.04) before it
can run install.sh.

Test-service credentials for colo001 live verification are stored locally at
`~/.openflare-test/env` (mode 0600, never committed): test domain, ACME email
and the Cloudflare API token for that domain's zone.
