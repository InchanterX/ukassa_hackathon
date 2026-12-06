# Attempt 8: current-branch component setup failure

On 2026-12-04 the exact `sh scripts/checks/run.sh component` ran from the
current branch at HEAD `e69d576335a296628c9b86c8bad0bdc6d9e48bbb`, tree
`0e95a314578fcd77d6d3911e1649bda42bd61a8b`. The worktree was clean at launch.
No fetch, merge, alternate source snapshot, runner override, test filter, timeout
change or retry was used. This is a different source identity from the merged-tree
attempt 7 result; that earlier pass is not the result of this run.

The command redirected complete stdout/stderr to
`/tmp/agent-attempt8-component.log`. The shell saved `$?` immediately to
`/tmp/agent-attempt8-component.exit` and exited with the same code, **217**.
There was no output pipeline. [component.exit](component.exit) retains that value;
[component.stdout-stderr.log.gz](component.stdout-stderr.log.gz) preserves every
original output byte. `raw-log.sha256` records the decompressed byte hash.

## FAIL / Failed Tests

No test names or Vitest FAIL/Failed Tests section were emitted. The runner failed
in `npm ci`, before invoking the component script. Tests did **not** pass or run.

## Error / assertion / stack trace

```text
npm error code ENOTEMPTY
npm error syscall rmdir
npm error path /workspace/node_modules/fastify/lib
npm error errno -39
npm error ENOTEMPTY: directory not empty, rmdir '/workspace/node_modules/fastify/lib'
npm error A complete log of this run can be found in: /root/.npm/_logs/2026-12-04T22_03_18_081Z-debug-0.log
```

No assertion failure or stack trace was emitted. The referenced npm debug log
was inside the automatically removed runner container and was not recovered.
Compose volume-label warnings are retained in the complete log; they are not
classified as the failure. No Fastify warning was emitted in this run.

## Unhandled Errors

No Unhandled Errors section was emitted. Vitest never started, so this is not
evidence of an application run free of unhandled errors.

## Final summary

```text
Command: sh scripts/checks/run.sh component
Actual exit code: 217
Runner container start: 2026-12-04T22:03:17Z
Runner container die:   2026-12-04T22:03:19Z
Failed stage: npm ci (ENOTEMPTY removing fastify/lib)
Test files/tests: not executed; no Vitest summary emitted
Historical dialogue/executor failures: not evaluated by this run
```

## Observed runner overlap and external correction

[volume-events.txt](volume-events.txt) and
[container-events.txt](container-events.txt) retain Docker daemon events for the
reproduction interval. They establish the following overlap:

- Other runner `bbb8bd1b76b2…` / `ukassa-check-checks-run-79c6977b1b6f` started at
  22:03:10Z, mounted `ukassa-check_check_node_modules` read/write at
  `/workspace/node_modules`, and exited at 22:03:24Z.
- This task's runner `85b448f7d33a…` / `ukassa-check-checks-run-6bae56058e30`
  mounted the same volume read/write at 22:03:17Z and exited 217 at 22:03:19Z.
- Another runner `a0f90cf0a9a5…` also unmounted that same volume at 22:03:31Z.

[runner.txt](runner.txt) captures the unchanged runner contract:
`scripts/checks/run.sh:10` fixes the Compose project to `ukassa-check`,
`compose.yaml:123` mounts `check_node_modules`, and
`dev/checks/entrypoint.sh:3` runs `npm ci` on that mount before test dispatch.
Concurrent installers can therefore remove or populate each other's dependencies.
The observed failure is a dependency-installation failure with confirmed shared
volume overlap; events do not identify which process wrote each individual file.
This evidence does not establish a cause for any historical assertion or timeout.

Required external patch, owned by check/scaffold orchestration: give each check
invocation its own Compose project and dependency volume, or hold a shared lock
for the entire lifecycle of every check using that volume. Serializing only
`npm ci` is insufficient if another check can install while tests use the mount.
Then rerun the unchanged standard component check. No specific failed test can
be named in this run because execution stopped before tests started.

No application code, test, timeout, dependency volume, shared runner or forbidden
file was modified. Earlier dialogue parsing and Q16 OrdersService behavior remain
unchanged. Live remains prepared / `not_verified`. Validate was not run: this
attempt changed only verification artifacts, and the shared installation boundary
was already demonstrably unsafe during this run. Acceptance remains external.
