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

Recorded on 1.0.0-rc.6 and run unchanged on 0.4.8 and on 0.4.9, the SDK the app pins now
(the rc line is retired by the beta renumber). The passthrough case's empty required variable writes
no row (AIR-2559; on rc.5 it wrote an error run row), and a root that does not
verify is refused (`AppError refused`), not a `ThrottledError` (AIR-2565).
`feedback-rate-run-ts.json` is the app's Rate Run (AIR-2318) in the minute
Report Run counted: this driver reads the wall clock, so the later minute is
held by
[`../steps/feedback-rate-run-later-ts.json`](../steps/feedback-rate-run-later-ts.json).
