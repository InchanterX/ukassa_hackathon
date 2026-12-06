#!/bin/sh
set -eu
[ -f package-lock.json ] || { echo 'Missing package-lock.json' >&2; exit 1; }
[ -d tests/e2e ] || { echo 'Missing tests/e2e directory' >&2; exit 1; }
find tests/e2e -type f \( -name '*.spec.*' -o -name '*.test.*' \) | grep -q . || { echo 'Empty tests/e2e suite' >&2; exit 1; }
node -e "const p=require('./package-lock.json'); if(p.packages?.['node_modules/@playwright/test']?.version !== '1.57.0') { console.error('Lockfile must pin @playwright/test 1.57.0'); process.exit(1) }"
npm ci
node --input-type=module -e "import {waitForCA} from './dev/checks/wait-https.mjs'; await waitForCA('/ca/root.crt');"
export NODE_EXTRA_CA_CERTS=/ca/root.crt
cp /ca/root.crt /usr/local/share/ca-certificates/ukassa-local.crt
update-ca-certificates
# Chromium on Linux also uses the user NSS trust store.
if ! command -v certutil >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y --no-install-recommends libnss3-tools
fi
mkdir -p "$HOME/.pki/nssdb"
[ -f "$HOME/.pki/nssdb/cert9.db" ] || certutil -d "sql:$HOME/.pki/nssdb" -N --empty-password
certutil -d "sql:$HOME/.pki/nssdb" -A -t 'C,,' -n ukassa-local -i /ca/root.crt
node --input-type=module -e "import {waitForHTTPS} from './dev/checks/wait-https.mjs'; await waitForHTTPS('https://app.ukassa.test:8443/health/ready');"
exec npx --no-install playwright test tests/e2e
