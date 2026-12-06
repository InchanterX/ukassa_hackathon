# Shared persistence dependency — resolved in main

Attempt 6 verified the instructed checkout `bb8c62869b508ec6ac866d6319626d34e9190408`
is based on main `2f847aa06d5db64f7aeba7d33638303d900423aa`, which already contains
the provider-time fix. The shared persistence file is identical to main, and all
seven net changed paths are owned outbox files. Do not apply the historical patch
below again. Technical ownership remains `server/src/modules/outbox/**`.

Earlier attempts removed the inherited shared-file change as instructed and
preserved this exact proposal for its authorized owner. Their six failing refund
timestamp cases describe the old base, not evidence against the updated checkout.
Fresh attempt-6 checks passed: `validate` exit 0 and unfiltered `component`
exit 0 (34 files / 846 tests, zero skips), including all six previously failing
provider-time scenarios and both atomic refund enqueue rollback cases. Full
results and environment are recorded in README.md and excluded HANDOFF.md.

## Historical minimal proposed patch — already supplied by main

Captured before removal from commit `6fe07bd`. At removal, the entire shared-file
diff against the then-current task base `bf2c0e8` equaled this patch. It is
preserved as historical evidence only; no shared-file change is needed now.

```diff
diff --git a/server/src/platform/persistence/repository.ts b/server/src/platform/persistence/repository.ts
index 7d812df..bf2c542 100644
--- a/server/src/platform/persistence/repository.ts
+++ b/server/src/platform/persistence/repository.ts
@@ -218,13 +218,14 @@ export class PostgresPersistence implements PersistencePort {
       if (attempt.status !== 'succeeded') throw new DomainError('state_conflict');
       amount.sameCurrency(Money.fromMinor(attempt.expected_minor, attempt.currency));
       const previous = (await client.query(`SELECT * FROM refunds WHERE store_id=$1 AND provider=$2 AND provider_refund_id=$3 FOR UPDATE`, [ctx.storeId, attempt.provider, verified.providerRefundId])).rows[0];
+      const providerOccurredAt: Date | undefined = verified.providerOccurredAt ?? previous?.provider_occurred_at;
       if (previous) {
         if (previous.logical_order_id !== orderId || previous.payment_attempt_id !== attempt.id || previous.amount_minor !== amount.minor.toString() || previous.currency !== amount.currency) throw new DomainError('idempotency_conflict');
         if (previous.status === verified.status) return;
-        await client.query('UPDATE refunds SET status=$2,evidence_ref=$3,provider_occurred_at=$4 WHERE id=$1', [previous.id, verified.status, verified.evidenceRef, verified.providerOccurredAt ?? null]);
+        await client.query('UPDATE refunds SET status=$2,evidence_ref=$3,provider_occurred_at=$4 WHERE id=$1', [previous.id, verified.status, verified.evidenceRef, providerOccurredAt ?? null]);
       } else {
         await client.query(`INSERT INTO refunds(id,logical_order_id,payment_attempt_id,store_id,provider,provider_refund_id,amount_minor,currency,status,evidence_ref,provider_occurred_at)
-          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [verified.id, orderId, attempt.id, ctx.storeId, attempt.provider, verified.providerRefundId, amount.minor.toString(), amount.currency, verified.status, verified.evidenceRef, verified.providerOccurredAt ?? null]);
+          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [verified.id, orderId, attempt.id, ctx.storeId, attempt.provider, verified.providerRefundId, amount.minor.toString(), amount.currency, verified.status, verified.evidenceRef, providerOccurredAt ?? null]);
       }
       const refundId = previous?.id ?? verified.id;
       await client.query("INSERT INTO reconciliation_jobs(id,logical_order_id,payment_attempt_id,refund_id,kind) VALUES ($1,$2,$3,$4,'refund') ON CONFLICT DO NOTHING", [randomUUID(), orderId, attempt.id, refundId]);
@@ -233,7 +234,8 @@ export class PostgresPersistence implements PersistencePort {
       const eventId = randomUUID();
       const payload = { event_id: eventId, type: 'refund.succeeded', local_order_id: orderId, logical_order_id: orderId,
         order_version_id: version.id, external_order_id: version.external_order_id, payment_id: attempt.provider_payment_id,
-        refund_id: verified.providerRefundId, amount: amount.toJSON() };
+        refund_id: verified.providerRefundId, amount: amount.toJSON(),
+        ...(providerOccurredAt ? { occurred_at: providerOccurredAt.toISOString() } : {}) };
       await client.query(`INSERT INTO outbox(event_id,logical_order_id,order_version_id,payment_attempt_id,refund_id,type,payload,payload_hash)
         VALUES ($1,$2,$3,$4,$5,'refund.succeeded',$6,$7)`, [eventId, orderId, version.id, attempt.id, refundId, JSON.stringify(payload), fingerprint(payload)]);
     });
```

## Required regression (already present; do not skip or weaken)

`server/src/modules/outbox/outbox.test.ts` contains six real PostgreSQL 17/HTTP
cases named `retains provider time from shared refund settlement`, across both
A/B mappings:

- Direct succeeded refund with provider time.
- Pending -> succeeded with supplied time.
- Pending -> succeeded with omitted time retaining the persisted pending time.

Each compares stored provider time with immutable event `occurred_at`, normalized
from `2026-01-03T06:04:05.123+03:00` to `2026-01-03T03:04:05.123Z`. It checks equal
local/logical IDs, paid A while current B, external order/payment/refund IDs, Money
and hash. Duplicate success with a different time must preserve the refund time,
event ID, payload and hash. Lost HTTP reply and retry must use the same event,
payload and key, return `already_processed`, and produce one business effect and
one successful refund totaling 300. Purchase remains pending and reserve active.

The two A/B cases named `rolls back shared refund settlement and its provider
time if atomic enqueue fails` inject an outbox insert failure and verify refund,
reconciliation job and event rollback with unchanged payment/order/reserve.

After removal on the old base, all six timestamp cases failed: four supplied-time
cases exposed omitted event `occurred_at`; two retained-time cases exposed clearing
the persisted timestamp. The updated base fixes both causes. Run the full
component wrapper without filtering/skipping these cases. No post-insert enrichment
of immutable events and no outbox workaround are appropriate.

## Regression commands

Use the pinned Node 24 Docker check environment and real PostgreSQL 17:

```sh
npx vitest run server/src/modules/outbox/outbox.test.ts server/src/modules/outbox/fixtures.test.ts server/src/platform/persistence/postgres.test.ts
sh scripts/checks/run.sh validate
sh scripts/checks/run.sh component
```

Use a temporary Compose override with a private `check_node_modules` volume
when sharing the Docker daemon. Do not edit Compose or package manifests.
Historical passes with the removed patch do not establish a fresh pass for the
rebased branch; attempt 6 reruns both wrappers.
Attempt-4 results on `2066259`: `validate` passed (exit 0); unfiltered `component`
failed (exit 1) with exactly the six timestamp failures described above, 838 tests
passed, zero skipped. All 14 A/B inventory tests, the other 47 outbox tests and
all 36 shared PostgreSQL persistence tests passed. Both wrappers used pinned
Node 24, real PostgreSQL 17/HTTP and a private dependency volume, removed afterward.
README preserves this historical evidence. The fix is now supplied by main;
this task must not reapply the proposal.
