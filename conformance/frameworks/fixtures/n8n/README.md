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

On 1.0.0-rc.5, the passthrough case's empty required variable still writes an
error run row. The core no longer does (AIR-2559). When the package moves past
rc.5, re-record: that case's `rows` becomes `[]`.
