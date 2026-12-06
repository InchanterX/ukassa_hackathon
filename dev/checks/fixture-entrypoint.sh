#!/bin/sh
set -eu
if [ -f dev/fixtures/dist/index.js ]; then
  exec node dev/fixtures/dist/index.js
fi
exec node dev/checks/fixture-runtime.mjs
