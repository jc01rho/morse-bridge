#!/bin/sh
# Prints a fresh Morse session JWT (valid 15 minutes) from a browser profile signed in to trymorse.ai.
# Reads the JS from get-jwt.aside.js and feeds it to the Aside REPL, here or over ssh.
#
# Env: ASIDE_REPL=<command>   full REPL command, e.g. "aside repl --profile <profile-id>" (required)
#      ASIDE_HOST=<ssh host>  machine running Aside (unset = this machine)
#
# On Windows ASIDE_REPL is a whole PowerShell command, since the aside.exe path is long and quoted:
#   ASIDE_REPL='powershell -NoProfile -Command "& (Join-Path $env:USERPROFILE '"'"'AppData\Local\Aside\CLI\current\aside.exe'"'"') repl --host local --profile <profile-id>"'
#
# The token is printed on a line starting with "JWT:"; other lines are Aside progress output.
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
: "${ASIDE_REPL:?set ASIDE_REPL to the command that starts the Aside REPL}"

if [ -n "${ASIDE_HOST:-}" ]; then
  exec ssh -o BatchMode=yes -o ConnectTimeout=15 -- "$ASIDE_HOST" "$ASIDE_REPL" < "$here/get-jwt.aside.js"
fi
exec sh -c "$ASIDE_REPL" < "$here/get-jwt.aside.js"
