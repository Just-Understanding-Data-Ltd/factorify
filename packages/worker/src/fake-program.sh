#!/bin/sh
# Runs the script that stands beside the name it was called by: see fakeProgram in testing.ts.
exec /bin/sh "$0.sh" "$@"
