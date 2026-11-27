#!/bin/sh
# Runs QuickJS-ng's own tests/ directory (as upstream's `make test` does)
# with a run-test262 binary built on the patched engine.
# Usage: sh scripts/test-engine.sh build/run-test262
runner="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
cd "$(dirname "$0")/../engine/quickjs-ng" || exit 2
exec "$runner" -c tests.conf
