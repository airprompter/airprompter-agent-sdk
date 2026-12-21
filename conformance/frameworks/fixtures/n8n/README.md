# n8n fixtures

The AirPrompter node (`integrations/n8n`), loaded compiled as n8n loads a
community package, on the SDK version the package pins, with `execute` called
on an execution context (`../../drivers/n8n.mjs`). The credential keeps the
stored copy in workflow static data. These are the cases of
[`../steps`](../steps/README.md), with the same release and program. Errors
are what n8n shows: the node error's message, marked retryable when its
description says retrying may help. `frameworkVersion` is the `n8n-workflow`
the package's lockfile installs. `packages` names the SDK the package pins.
`../../../test/frameworks.test.mjs` holds both to the package files.

Recorded on 1.0.0-rc.6 and run unchanged on 0.4.8 and on 0.4.9, the SDK the
package pins now (the rc line is retired by the beta renumber). The passthrough case's empty required variable writes
no row (AIR-2559; on rc.5 it wrote an error run row), and a root that does not
verify is refused, not retryable (AIR-2565). `feedback-rate-run-ts.json` is the
node's Rate Run (AIR-2318) in the minute Report Run counted: this driver reads
the wall clock, so the later minute is held by
[`../steps/feedback-rate-run-later-ts.json`](../steps/feedback-rate-run-later-ts.json).
