# Attempt 11: rebased checkout verification

Checked clean source HEAD `f132d12bf4fc4194d1866722aa78bbb39e49892a`, tree
`b267c11d82eb6f298584bcf0f836c4305991f5cf`, on 2026-12-05 UTC. The supplied remote T13
tracking ref matched HEAD. Local main and origin/main are
`736151c406a5b82df422379632f6732109d77175`, an ancestor of HEAD.
Its targeted store-a fixture timeouts and the earlier isolated dependency-volume
runner fix are present unchanged. No fetch/reset/rebase, duplicate fixture patch,
business-logic or test changes were made.

The agent implementation, tests and README match the previous checked SHA
`bcbc7c168b9f831a380e2600909571f9dc220302` byte-for-byte. The supplied
attempt 10 check failed on that older SHA, outside ownership, in
`dev/fixtures/src/runtime.test.ts:65` (store-a estimate/key/replay/event/stock/restart)
and `:91` (store-a refusal/expiry/RefundAck/lost acknowledgement), both with
TestTimeoutError at 5000ms. Its bounded downloaded archive is incomplete
(1048576 bytes), so missing sections cannot establish absence of other errors.
The human identified CPU shortage and published the targeted patch now present
in main. Those two tests passed here in 794ms and 360ms respectively; no new
failure or agent defect was observed.

Exact commands ran sequentially from the clean checkout, with full stdout/stderr
redirected to `/tmp/agent-attempt11-{component,validate}.stdout-stderr.log`.
The shell captured `$?` immediately, saved each `.exit` file and exited with that
value. No filters, timeout overrides or changed assertions were used.

| Command | Actual exit | Result |
| --- | --- | --- |
| `sh scripts/checks/run.sh component` | 0 | 37 files / 921 tests passed; start 05:56:07 UTC, duration 212.75s. |
| `sh scripts/checks/run.sh validate` | 0 | Contract generation, typechecks, workspace builds and schema compilation passed. |

Failure extraction from the complete component log:

- FAIL / Failed Tests / Failed Suites: none emitted.
- Failure assertion / stack trace: none emitted.
- Unhandled Errors / Unhandled Rejection / Uncaught Exception: none emitted.
- Summary: 37 passed files; 921 passed tests; actual exit 0.

All 64 production-dialogue regressions passed, along with nine request and two
input tests. Prior request/composition/quantity/short-answer behavior and Q16
remain unchanged. Fastify warnings are preserved in the full log, not classified
as failures. These are component results; Live dialogue remains prepared /
`not_verified`. Conductor retains standard checks, review, acceptance and publication.

The gzip archives preserve full original stdout/stderr bytes, verified by
lossless decompression comparison. `raw-logs.sha256` records uncompressed log
hashes; `checksums.sha256` checks the committed artifacts. This evidence-only
addition follows the tested source SHA and does not change application behavior.
