#!/usr/bin/env bash
# Prints a file of untrusted text (a request, an answer, an error log) to the
# run log with workflow commands turned off, so a line such as
# "::set-output ..." in it is shown, not obeyed.
#
# Usage: log-file.sh <title> <file>
set -euo pipefail

token="crumb-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
echo "::group::$1"
echo "::stop-commands::$token"
cat "$2"
echo
echo "::$token::"
echo "::endgroup::"
