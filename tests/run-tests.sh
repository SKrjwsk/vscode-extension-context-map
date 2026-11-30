#!/usr/bin/env bash
# Runs the unit and smoke tests in a temp folder outside the source.
# Usage: ./tests/run-tests.sh
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/context-map-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/unit" "$WORK/smoke"
node "$DIR/tests/unit.test.js" "$DIR" "$WORK/unit"
node "$DIR/tests/smoke.test.js" "$DIR" "$WORK/smoke"
