---
id: serverless
title: Serverless (Lambda, Cloud Functions, Vercel)
sdkRequired:
  - invariant: The root of trust is pinned in source (`root.pinned`), never read from configuration or the network.
    why: A release is served only if it verifies under that key; a key in source is a reviewed commit.
    source: sdk-typescript/README.md#quick-start
  - invariant: One process starts the agent once and passes it to the code that needs it.
    why: Each start opens a store, a sync loop and a spool; two race on one state directory.
    source: sdk-typescript/README.md#what-happens-at-start
  - invariant: "The Agent key comes from your secret store: never in source, a log line or argv."
    why: The CLI reads it from the environment; the SDK takes it only as an option.
    source: cli/README.md#the-contract-scripts-can-rely-on
  - invariant: Every AirPrompter package is pinned exactly, all on one version.
    why: The packages install as a set only when pinned exactly, each on the same version.
    source: docs/stability.md#installing-a-set
  - invariant: One request is one run, and a stream is read inside its run.
    why: Records after a run ends are dropped; a request split across runs counts twice.
    source: sdk-typescript/README.md#runs
  - invariant: The run reference stays on your server; feedback is a thumbs up or down sent from there.
    why: The reference names the version and arm a run used.
    source: docs/telemetry.md#rate-a-run
  - invariant: The local registry's dev keys (prompts/.airprompter-dev/) stay out of git.
    why: keys.json there is a private signing key.
    source: examples/README.md#before-you-start-the-airprompter-cli
  - invariant: 'Serverless syncs with `sync.mode: "on_invoke"` and wraps each invocation in `ap.invoke`.'
    why: A frozen function uploads nothing between invocations; invoke writes the invocation's rows before it returns.
    source: sdk-typescript/README.md#what-happens-at-start
recommended:
  typescript:
    - path: src/airprompter.ts
      role: "the composition root: the pinned production root, ids from the environment (it throws when they are unset), startAirPrompter()"
      why: one place starts ap
    - path: src/airprompter.dev.ts
      role: "the local loop's root: the `airprompter dev` registry, found from this file's own path"
      why: only the dev entry imports it
    - path: prompts/
      role: "your prompt files for `airprompter dev` (front matter: model, variables)"
      why: the local loop with no account
    - path: prompts/.gitignore
      role: "`.airprompter-dev/`"
      why: keeps the dev signing key out of git
    - path: src/handler.ts
      role: 'module scope: startAirPrompter({ sync: { mode: "on_invoke" } }); the handler returns ap.invoke(() => ap.run(...))'
      why: a frozen function uploads nothing between invocations
  python:
    - path: app/airprompter_root.py
      role: "the composition root: the pinned production root, ids from the environment (it raises when they are unset), start_airprompter()"
      why: one place starts ap
    - path: app/airprompter_dev.py
      role: the local loop's root, found from this file's own path
      why: only the dev entry imports it
    - path: prompts/
      role: your prompt files for `airprompter dev`
      why: the local loop with no account
    - path: prompts/.gitignore
      role: "`.airprompter-dev/`"
      why: keeps the dev signing key out of git
    - path: app/handler.py
      role: 'module scope: start_airprompter(sync={"mode": "on_invoke"}); the handler returns ap.invoke(work)'
      why: a frozen function uploads nothing between invocations
files:
  typescript:
    - role: root
      path: ts/root/airprompter.ts
      title: src/airprompter.ts
    - role: main
      path: ts/structure-ts/handler.serverless.ts
      title: src/handler.ts
  python:
    - role: root
      path: py/root/airprompter_root.py
      title: app/airprompter_root.py
    - role: main
      path: py/structure-py/handler.py
      title: app/handler.py
citations:
  - examples/README.md#adding-an-example
  - docs/change-control.md#8-live-sync-while-you-edit-airprompter-dev-s12
  - sdk-typescript/README.md#runs
---

## Summary

Start once per cold start at module scope with sync mode on_invoke, and wrap each invocation in ap.invoke. One invocation is one run.

## Principles

- One composition-root module owns `ap`; a separate dev module (only the dev entry imports it) starts it on the local registry, so no setting swaps the production trust anchor.
- Code that needs AirPrompter is given it: agent, graph and client factories take `ap` (or the AgentRuntime it implements) as a parameter, or read it from the framework's context or dependency injection.
- Prompts are never built inline: the adapter places the approved text at the framework's instructions seam, and request data travels as variables.
- Tests build the agent through the same factory: on @airprompter/agent-sdk/testing (FakeControlPlane, testing(ap).run) in TypeScript, offline in Python.
- Never start inside the handler: start at module scope and reuse it while warm.
