# Attempt 9: verified rebased checkout

The received clean checkout is exactly the human-provided rebased T13 revision
`a041f897e90b51d42f1967be81fa8d6c7d5943ea`. The dependency isolation fix
`6d72d914fae54b1daaf2b5a3e43e9b94735797a5` is an ancestor; the runner and Compose
files match that commit. [source.txt](source.txt) records source identities and
checks. No fetch, reset, rebase, previous-HEAD restoration or runner patch was
needed or performed.

Both standard commands ran sequentially against that checkout on 2026-12-04:

| Command | Actual exit | Result |
| --- | --- | --- |
| `sh scripts/checks/run.sh validate` | 0 | Contract generation, typecheck, workspace builds and schema compilation passed. |
| `sh scripts/checks/run.sh component` | 0 | 37 files and all 921 tests passed; 230.81 seconds. |

Each command redirected complete stdout/stderr to its own `/tmp/agent-attempt9-*.log`.
The shell captured `$?` immediately, saved it and exited with the same code;
there was no output pipeline. The adjacent `.exit` files retain those values.
The `.stdout-stderr.log.gz` files preserve every original byte, with raw hashes
in `raw-logs.sha256` and artifact hashes in `checksums.sha256`.

[component.summary.txt](component.summary.txt) records the compact extraction:
no FAIL/Failed Tests section, failure assertion/stack trace, or Unhandled Errors
section was emitted. All 64 production-dialogue regressions passed, as did the
remaining agent, executor and fixture tests. No prior failure was reproduced.
Fastify deprecation warnings remain in the complete log and are not failures.

[observed-volumes.txt](observed-volumes.txt) records Docker inspect output while
other runners were present: this validate and component invocation each mounted
a different anonymous volume at `/workspace/node_modules`, independently of the
concurrent external runner's named volume. The upstream isolation patch was
used as received, without further modification.

Only verification artifacts were added after checks. Agent business logic,
request/quantity/composition regressions, Q16 OrdersService guards, assertions,
timeouts and all shared files remain unchanged. The prepared Live dialogue
scenario remains `not_verified`; controlled model/store dependencies do not
establish Live compatibility. This evidence is ready for standard checks and
review; Conductor retains acceptance and publication.
