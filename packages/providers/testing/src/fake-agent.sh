#!/bin/sh
# Runs the fake beside the link this is started by. macOS scans a new executable for seconds the
# first time it runs, so tests link to this one instead of each writing their own.
dir=${0%/*}
read -r node < "$dir/node"
exec "$node" "$dir/fake.ts" "$dir/plan.json" "$@"
