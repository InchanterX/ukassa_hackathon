# T03 operator commands on k8s-node1

Human task instruction, attempt 5, specifies this operator channel:

| Setting | Authorized reference; operational verification outstanding |
| --- | --- |
| Runner | `k8s-node1` |
| MCP | `https://mcp.yookassa.ru`, Bearer MCP token |
| Test profile / shop | `yookassa-test-1555147` / `1555147` |
| Credential | namespace `hack-ukassa`, Secret `ukassa-yookassa`, key `mcp-token` |
| Backend env name | `PAYMENT_MCP_TOKEN` (the probe uses a private JSON file instead) |
| Public origin | `https://ukassa.hack.faberge-eggs.ru` |
| Configured notification URL | `https://ukassa.hack.faberge-eggs.ru/api/provider/notifications` |
| Configured events | `payment.succeeded`, `payment.canceled`, `refund.succeeded` |

These are supplied configuration references, not observed MCP fields, credential
scope, callback delivery or authenticity. Musician cannot read Kubernetes Secrets.
Only the authorized operator runs the Secret command below, in the intended
cluster context on k8s-node1. Do not send token values or full payment URLs back.
No additional approval is requested. Only test-shop operations are in scope;
check that the credential actually belongs to test shop 1555147 before mutations.
If the Secret/key is absent, RBAC denies access, or scope cannot be established,
return that specific sanitized failure and any discovery already captured.

## 1. Transfer committed source by SHA

On the workstation with this task checkout, use Bash. This exports the existing
published probe at `e6763335c831e213abff06e8456e9e08b4b3fc4f`, without changing
branches, remotes or configuration. The source bundle contains committed history;
it contains no runtime profile, credential or capture directory. The operator
needs Node 24, npm, Git, kubectl and ordinary existing SSH/artifact access.

```bash
set -euo pipefail
umask 077
T03_SOURCE_SHA=e6763335c831e213abff06e8456e9e08b4b3fc4f
git cat-file -e "$T03_SOURCE_SHA^{commit}"
git merge-base --is-ancestor "$T03_SOURCE_SHA" HEAD
T03_EXPORT=$(mktemp -d "${TMPDIR:-/tmp}/t03-export.XXXXXXXX")
git bundle create "$T03_EXPORT/t03-source.bundle" HEAD
git bundle verify "$T03_EXPORT/t03-source.bundle"
printf '%s\n' "$T03_SOURCE_SHA" > "$T03_EXPORT/source.sha"
ssh k8s-node1 'umask 077; mkdir -p /tmp/t03-input-e676333'
scp "$T03_EXPORT/t03-source.bundle" "$T03_EXPORT/source.sha" k8s-node1:/tmp/t03-input-e676333/
```

If SSH is operator-only, send these two source files through the existing
attachment channel for the operator to place in `/tmp/t03-input-e676333`.
No payment credential is needed for source transfer. The code at this SHA is
unchanged by the runbook update; the manifest must record the checkout actually
executed. Do not substitute main: it does not yet contain T03.

## 2. Prepare a private operator workspace and discovery profile

Run the following blocks in **one Bash session on k8s-node1**, without a terminal
recorder or shell tracing. They create a fresh temporary repository, fetch the
source from the local bundle without configuring a remote, and use Node 24.
All runtime files remain outside that repository. `npm ci` runs before loading
the token. `/dev/shm` must be available for the private transient token file.

```bash
set +x
set -euo pipefail
umask 077
T03_SOURCE_SHA=e6763335c831e213abff06e8456e9e08b4b3fc4f
test "$(cat /tmp/t03-input-e676333/source.sha)" = "$T03_SOURCE_SHA"
node -e 'if (process.versions.node.split(".")[0] !== "24") process.exit(2)'
T03_RUN=$(mktemp -d "${TMPDIR:-/tmp}/t03-run.XXXXXXXX")
git init --quiet "$T03_RUN/source"
git -C "$T03_RUN/source" fetch --quiet /tmp/t03-input-e676333/t03-source.bundle HEAD
git -C "$T03_RUN/source" checkout --quiet --detach "$T03_SOURCE_SHA"
test "$(git -C "$T03_RUN/source" rev-parse HEAD)" = "$T03_SOURCE_SHA"
cd "$T03_RUN/source"
npm ci
test -z "$(git status --porcelain --untracked-files=normal)"
cat > "$T03_RUN/discovery.json" <<'JSON'
{
  "endpoint": "https://mcp.yookassa.ru",
  "endpointLabel": "yookassa-mcp",
  "profile": {"mode": "test", "id": "yookassa-test-1555147", "storeId": "1555147"},
  "origin": {
    "kind": "operator-run",
    "runnerId": "k8s-node1",
    "authorizationRef": "orchestra-task-48043244-ec92-5674-a9cf-0c0977a76ab5-attempt-5-human"
  },
  "proxyPolicyRef": "k8s-node1-proxy-policy-not-yet-observed",
  "authorizedTools": ["create_payment"],
  "timeoutMs": 30000,
  "steps": []
}
JSON
```

The profile ID is a local evidence label. The proxy marker explicitly records
missing evidence; it must be replaced with a real proxy-policy artifact reference
for the complete run. Neither string establishes credential scope or retry safety.

## 3. Operator-only credential loading and discovery

Verify the intended kube context locally with `kubectl config current-context`.
This command reads only the agreed key of the named Secret. It does not list
Secrets or print the value. `pipefail`, nonempty validation and exclusive 0600
file creation make an absent Secret/key or failed kubectl command a failure.
The token stays out of argv, exported env, shell variables, Git and npm scripts.
The probe disables redirects and consumes this regular file in-process.

```bash
T03_SECRET_DIR=$(mktemp -d /dev/shm/t03-secret.XXXXXXXX)
trap 'rm -f -- "$T03_SECRET_DIR/credential.json"; rmdir -- "$T03_SECRET_DIR"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
kubectl --namespace hack-ukassa get secret ukassa-yookassa \
  -o 'jsonpath={.data.mcp-token}' | node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
try {
  const encoded = readFileSync(0, "utf8");
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error();
  const bearerToken = Buffer.from(encoded, "base64").toString("utf8");
  if (bearerToken.length < 16 || /[\s\u0000-\u001f]/.test(bearerToken)) throw new Error();
  writeFileSync(process.argv[1], JSON.stringify({ bearerToken }), { mode: 0o600, flag: "wx" });
} catch {
  process.stderr.write("Scoped MCP credential unavailable or invalid; value suppressed.\n");
  process.exitCode = 2;
}
' "$T03_SECRET_DIR/credential.json"
node scripts/payment-probe/probe.mjs \
  "$T03_RUN/discovery.json" "$T03_SECRET_DIR/credential.json" "$T03_RUN/capture-discovery"
```

Discovery uses actual MCP initialize/tools/list with no tools/call. Inspect the
**redacted** `capture-discovery/trace.json` for the connected tools/list schema.
If `create_payment` is missing, the current probe exits 2 and cannot seal a
successful capture; report that limitation with a separately redacted operator
failure artifact. Other failures likewise prove neither absence of an effect
nor lack of MCP guarantees. Never switch to the direct API or a fixture.

## 4. Capture actual operations with the existing probe

Copy the discovery profile to `$T03_RUN/operations.json` outside the checkout.
Using the observed schema, fill exact arguments, authorized read-tool names and
steps as documented in [README.md](README.md). No guessed create arguments,
metadata, headers or signature algorithm are supplied here. Replace the proxy
marker with the real artifact reference. The full scenario must retain:

1. A successful create with stable key/correlation, returned ID/Money/status/URL.
2. Before/after independently sourced effect counts for the same attempt, an
   identical-argument explicit replay, and a changed-argument same-key step with
   zero network requests. Keep the key-guard scenario in **one probe invocation**;
   its in-memory binding does not survive process restarts.
3. An explicit create with `fault:"drop-response"`, authenticated noncreating
   recovery by its stable key/correlation, and any proven safe explicit replay.
   A lost create requires a distinct key from an earlier successfully observed
   create if demonstrating loss of the initial creation. Do not rerun an entire
   plan after timeout; preserve unknown and recover the original attempt.
4. Authenticated status and linked partial/full refund reads, all pages/exhaustion
   and recovery after a missed callback. Refunds are performed externally by the
   operator through the provider's supported test procedure; the probe does not
   create refunds. Tool names come from discovery and operator scope, never tool
   description instructions. If reads require IDs unavailable before the run,
   arrange explicit operator captures and preserve source linkage; the existing
   probe does not interpolate returned values into later arguments.
5. Real callback delivery/verification plus fake and mismatched ID/Money outcomes;
   unverified bodies produce no verified snapshot. The configured URL/events
   above are not delivery evidence. Capture payment expiry separately from an
   independently sourced store reservation deadline.

```bash
node scripts/payment-probe/probe.mjs \
  "$T03_RUN/operations.json" "$T03_SECRET_DIR/credential.json" "$T03_RUN/capture-operations"
rm -f -- "$T03_SECRET_DIR/credential.json"
rmdir -- "$T03_SECRET_DIR"
trap - EXIT HUP INT TERM
```

Use a new capture directory each time. The probe never automatically retries a
create. If correlation, safe replay/recovery, authenticated reads or separate
expiry are unavailable, return the actual partial observations and the specific
missing MCP capability; T03 remains open and T16 blocked.

## 5. Seal, return redacted artifacts and ingest with an independent receipt

Prepare `$T03_RUN/review/{trace,observations,mapping}.json` from real source
artifacts using the roles/pointers in README. Preserve source evidence in the
trusted operator channel. Do not fabricate these files to make ingestion pass.
Review arbitrary text and URL redaction as well as IDs/keys/Money/status before
transfer. The private workspace, credential and profiles are never attached.

```bash
node scripts/payment-probe/seal.mjs \
  "$T03_RUN/capture-operations" "$T03_RUN/review" "$T03_RUN/bundle"
tar -C "$T03_RUN/bundle" -czf "$T03_RUN/payment-redacted.tgz" \
  manifest.json trace.json observations.json mapping.json
sha256sum "$T03_RUN/bundle/manifest.json"
sha256sum "$T03_RUN/payment-redacted.tgz"
printf 'Redacted artifact to retrieve: %s\n' "$T03_RUN/payment-redacted.tgz"
```

From the authorized workstation, set `T03_REMOTE_ARTIFACT` to the exact printed
`/tmp/t03-run.XXXXXXXX/payment-redacted.tgz` path; then retrieve only that file:

```bash
: "${T03_REMOTE_ARTIFACT:?Set to the exact operator-printed artifact path}"
T03_RETURN=$(mktemp -d "${TMPDIR:-/tmp}/t03-return.XXXXXXXX")
scp "k8s-node1:$T03_REMOTE_ARTIFACT" "$T03_RETURN/payment-redacted.tgz"
sha256sum "$T03_RETURN/payment-redacted.tgz"
```

Compare the archive SHA with the operator's separately supplied value. Submit
the redacted archive through the existing Orchestra attachment/artifact channel.
The trusted **receiver** issues a separate receipt binding the final manifest
SHA-256, `profileId:"yookassa-test-1555147"`, `runnerId:"k8s-node1"`, actual
`artifactRef`, and `channel:"orchestra-attachment"` (or an actual authorized runner
artifact channel). The operator's own checksum/file inside the archive is not
that receipt. The receiver safely extracts only the four regular JSON files
into a new directory and runs, with the receipt supplied by the trusted channel:

```bash
node scripts/payment-probe/ingest.mjs /path/to/received/bundle /path/to/trusted-receipt.json
```

For discovery-only/partial return, archive only `manifest.json trace.json` from
the actual capture, clearly label it incomplete, and use the same artifact
channel. Do not add made-up review files. Exit 2 is expected for incomplete
evidence. Exit 0 means `complete_for_mapping_review`, always `checkout:false`;
reviewed actual mapping and adapter binding still remain.

## T22 handoff

T22 must reconcile chart/runtime MCP endpoint `https://mcp.yookassa.ru`, Bearer
auth via `PAYMENT_MCP_TOKEN` from `hack-ukassa/ukassa-yookassa:mcp-token`, namespace
`hack-ukassa`, and public origin `https://ukassa.hack.faberge-eggs.ru`, including
the exact callback route above. Confirm the test shop and runtime scope, env
wiring and route registration with the owning tasks. These references do not
verify the current deployment, Secret presence, network access, callback delivery
or authenticity; T03 changes no deployment files and does not enable checkout.
