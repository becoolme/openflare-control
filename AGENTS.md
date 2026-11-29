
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
