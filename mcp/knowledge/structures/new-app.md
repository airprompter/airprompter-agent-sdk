---
id: new-app
title: A new app or agent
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
  - invariant: "`stop()` before the process exits (a shutdown handler, a finally block, atexit)."
    why: Telemetry rows are written when runs end; an exit without stop() loses the last ones.
    source: sdk-typescript/README.md#runs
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
    - path: src/agent.ts
      role: "createSupportAgent(ap): the framework agent with the adapter wired"
      why: where the approved text, model and settings go on
    - path: src/app.ts
      role: the HTTP app built from the agent; keeps each run reference server-side
      why: testable without a process
    - path: src/main.ts
      role: "production entry: startAirPrompter(), the app, stop on SIGTERM"
      why: one process, one ap
    - path: src/dev.ts
      role: "dev entry: startDevAirPrompter(), the same app"
      why: the only importer of airprompter.dev.ts
    - path: src/lifecycle.ts
      role: close the server, `await ap.stop()`, exit
      why: one shutdown path
    - path: test/agent.test.ts
      role: FakeControlPlane + startAirPrompter(overrides) + testing(ap).run({ force })
      why: the agent on a version before it serves anyone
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
    - path: app/agent.py
      role: "create_support_agent(ap): the framework agent with the adapter wired"
      why: where the approved text goes on
    - path: app/main.py
      role: "production entry: start_airprompter(), the agent, atexit ap.stop"
      why: one process, one ap
    - path: app/dev.py
      role: "dev entry: start_dev_airprompter()"
      why: the only importer of airprompter_dev
    - path: tests/test_agent.py
      role: "the agent offline: nothing served, your own prompt runs"
      why: the integration never breaks a request
files:
  typescript:
    - role: root
      path: ts/root/airprompter.ts
      title: src/airprompter.ts
    - role: root
      path: ts/root/airprompter.dev.ts
      title: src/airprompter.dev.ts
    - role: after
      path: ts/langchain-ts/agent.ts
      title: src/agent.ts (LangChain shown)
    - role: after
      path: ts/langchain-ts/app.ts
      title: src/app.ts
    - role: main
      path: ts/langchain-ts/main.ts
      title: src/main.ts
    - role: main
      path: ts/langchain-ts/dev.ts
      title: src/dev.ts
    - role: main
      path: ts/root/lifecycle.ts
      title: src/lifecycle.ts
    - role: test
      path: ts/langchain-ts/agent.test.ts
      title: test/agent.test.ts
  python:
    - role: root
      path: py/root/airprompter_root.py
      title: app/airprompter_root.py
    - role: root
      path: py/root/airprompter_dev.py
      title: app/airprompter_dev.py
    - role: after
      path: py/langchain-py/agent.py
      title: app/agent.py (LangChain shown)
    - role: main
      path: py/langchain-py/main.py
      title: app/main.py
    - role: main
      path: py/langchain-py/dev.py
      title: app/dev.py
    - role: test
      path: py/langchain-py/test_agent.py
      title: tests/test_agent.py
citations:
  - examples/README.md#adding-an-example
  - docs/change-control.md#8-live-sync-while-you-edit-airprompter-dev-s12
  - sdk-typescript/README.md#runs
---

## Summary

A long-running service built around one agent: the composition root and its dev twin, an agent factory, an app built from the agent, a production entry and a dev entry, and tests through the same factory.

## Principles

- One composition-root module owns `ap`; a separate dev module (only the dev entry imports it) starts it on the local registry, so no setting swaps the production trust anchor.
- Code that needs AirPrompter is given it: agent, graph and client factories take `ap` (or the AgentRuntime it implements) as a parameter, or read it from the framework's context or dependency injection.
- Prompts are never built inline: the adapter places the approved text at the framework's instructions seam, and request data travels as variables.
- Tests build the agent through the same factory: on @airprompter/agent-sdk/testing (FakeControlPlane, testing(ap).run) in TypeScript, offline in Python.
