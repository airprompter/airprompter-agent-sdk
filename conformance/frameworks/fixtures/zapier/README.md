# Zapier fixtures

The Zapier app (`integrations/zapier`), loaded compiled as `zapier-platform
build` loads it, on the SDK version the app pins, through
`zapier-platform-core`'s app tester (`../../drivers/zapier.mjs`). These are the
cases of [`../steps`](../steps/README.md), with the same release and program.
Errors are in Zapier's terms: an app error with its code, or `ThrottledError`
when Zapier should retry the step later. `frameworkVersion` is the
`zapier-platform-core` the app's lockfile installs. `packages` names the SDK
the app pins. `../../../test/frameworks.test.mjs` holds both to the app's
package files.

On 1.0.0-rc.5, the passthrough case's empty required variable still writes an
error run row. The core no longer does (AIR-2559). When the app moves past
rc.5, re-record: that case's `rows` becomes `[]`.
