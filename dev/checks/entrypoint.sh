#!/bin/sh
set -eu
npm ci
case "${1:-}" in
  validate|component) npm run "$1" ;;
  *) echo 'Usage: validate|component' >&2; exit 2 ;;
esac
