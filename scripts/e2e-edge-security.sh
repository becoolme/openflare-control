#!/usr/bin/env bash
# Exercise Chromium -> console -> PostgreSQL -> signed snapshots -> Rust ingress.
set -euo pipefail
: "${DATABASE_URL:?Set DATABASE_URL to an isolated test database}"
: "${OPENFLARE_RUNTIME_DIR:?Set OPENFLARE_RUNTIME_DIR to the matching runtime checkout}"
cd "$(dirname "$0")/.."
runtime=$(cd "$OPENFLARE_RUNTIME_DIR" && pwd)
scratch=$(mktemp -d)
trap 'rm -r "$scratch"' EXIT
export OF_EDGE_FIXTURE="$scratch/signed.json"
# Build first so compile time cannot expire the signed snapshots.
(cd "$runtime" && cargo test --locked -p of-host --test ingress --no-run)
pnpm --filter openflare-console run build
(cd apps/console && node_modules/.bin/vitest run test/e2e.edge-security.browser.test.ts)
test -s "$OF_EDGE_FIXTURE"
(cd "$runtime" && cargo test --locked -p of-host --test ingress edge_security_signed_console_publications -- --ignored | tee "$scratch/result")
grep -q 'test edge_security_signed_console_publications ... ok' "$scratch/result"
