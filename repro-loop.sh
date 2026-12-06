#!/bin/bash
# Reproduction loop for the D1 time-travel flake.
# Usage: repro-loop.sh <iterations> <parallelism> [fullfile]
cd "$(dirname "$0")/apps/console" || exit 1
export DATABASE_URL="postgresql://of:of@127.0.0.1:5432/openflare_plane_test"
ITER="${1:-20}"
PAR="${2:-3}"
MODE="${3:-single}"
mkdir -p /tmp/tt-repro
rm -f /tmp/tt-repro/fail-*.log /tmp/tt-repro/results.txt
run_one() {
  local n="$1"
  local log="/tmp/tt-repro/run-$n.log"
  if [ "$MODE" = "fullfile" ]; then
    npx vitest run test/e2e.kv-d1.browser.test.ts >"$log" 2>&1
  else
    npx vitest run test/e2e.kv-d1.browser.test.ts -t "failure surfaces" >"$log" 2>&1
  fi
  local rc=$?
  if [ $rc -ne 0 ]; then
    cp "$log" "/tmp/tt-repro/fail-$n.log"
    echo "FAIL $n" >> /tmp/tt-repro/results.txt
  else
    echo "pass $n" >> /tmp/tt-repro/results.txt
  fi
}
export -f run_one
export MODE
seq 1 "$ITER" | xargs -P "$PAR" -I{} bash -c 'run_one {}'
echo "=== results ==="
sort -V /tmp/tt-repro/results.txt | uniq -c | awk '{print $2, $1"x"}' | sort | uniq -c
grep -c "^pass" /tmp/tt-repro/results.txt | xargs echo passes:
grep -c "^FAIL" /tmp/tt-repro/results.txt | xargs echo failures:
ls /tmp/tt-repro/fail-*.log 2>/dev/null
