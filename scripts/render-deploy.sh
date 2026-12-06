#!/bin/sh
set -eu
[ "$#" -le 2 ] || { echo 'Usage: render-deploy.sh [image-ref] [base|demo]' >&2; exit 2; }
image=${1:-}
profile=${2:-base}
case "$image" in *[!a-zA-Z0-9._:/@-]*) echo 'Invalid image reference' >&2; exit 2;; esac
case "$profile" in base|demo) ;; *) echo 'Unknown render profile; use base|demo' >&2; exit 2;; esac
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
# Chart is the sole template authority; no host Helm or daemon bind mount needed.
tar -C "$root/charts" -cf - ukassa | docker run --rm -i --entrypoint sh alpine/helm:3.17.3@sha256:d899e6316789fec04ee95300a18e454b7942539cbb3d89bde3e0655d6ca2e895 -ec '
  mkdir -p /tmp/charts
  tar -xf - -C /tmp/charts
  chart=/tmp/charts/ukassa
  if [ "$2" = demo ]; then
    set -- "$1" --namespace ukassa-demo -f "$chart/demo-values.yaml"
  else
    set -- "$1"
  fi
  image=$1
  shift
  if [ -n "$image" ]; then
    set -- "$@" --set-string "image=$image"
  fi
  exec helm template ukassa "$chart" "$@"
' sh "$image" "$profile"
