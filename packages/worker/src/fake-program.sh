#!/bin/sh
# Runs the script that stands beside the name it was called by: see fakeProgram in test-support.ts.
exec /bin/sh "$0.sh" "$@"
