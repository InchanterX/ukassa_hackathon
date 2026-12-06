#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
tar -C "$root" -cf - charts/ukassa deploy/base deploy/overlays/demo dev/checks/chart.sh | docker run --rm -i --entrypoint sh alpine/helm:3.17.3@sha256:d899e6316789fec04ee95300a18e454b7942539cbb3d89bde3e0655d6ca2e895 -ec 'mkdir -p /workspace && tar -xf - -C /workspace && exec sh /workspace/dev/checks/chart.sh'
