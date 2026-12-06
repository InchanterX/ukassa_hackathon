#!/bin/sh
set -eu
case "${1:-}" in validate|component) ;; packaging) echo 'Packaging checks are reserved for T22; not yet implemented.' >&2; exit 2;; *) echo 'Usage: run.sh validate|component|packaging' >&2; exit 2;; esac
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
cd "$root"
# Streaming works with a remote Docker daemon; no host Node or bind mount required.
archive=$(mktemp)
volume=
cleanup() {
  result=$?
  trap - EXIT
  if ! rm -f "$archive" && [ "$result" -eq 0 ]; then
    result=1
  fi
  if [ -n "$volume" ]; then
    if ! docker volume rm "$volume" >/dev/null && [ "$result" -eq 0 ]; then
      result=1
    fi
  fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
tar --exclude=.git --exclude=.orchestra --exclude=node_modules --exclude=dist --exclude='.env*' --exclude=HANDOFF.md -cf "$archive" .
# Keep the volume ID so cleanup also works when Compose fails to remove the container normally.
volume=$(docker volume create)
MSYS_NO_PATHCONV=1 docker compose -p ukassa-check --profile check run -T --rm --no-deps \
  --volume "$volume:/workspace/node_modules" --entrypoint sh checks \
  -c 'tar -xf - -C /workspace && exec sh dev/checks/entrypoint.sh "$1"' sh "$1" < "$archive"
