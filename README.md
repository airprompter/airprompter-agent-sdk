# AirPrompter Agent SDK

**Progressive delivery for agents.** Add AirPrompter to the agent you already
built, in the framework you already use, and it runs the prompt, model and
settings your team approved in AirPrompter, keeps each run on one version
while a new one ramps up, and reports tokens, latency, errors and feedback per
run. This repository is the client side of **AirPrompter Team Agents**: the
SDKs, framework adapters, CLI, telemetry daemon and wire protocol that let an
application owned by you (or by a company you work with) run approved prompts
and workflows behind your own firewall, on your own model keys, with a local
copy that survives restarts and works offline.

AirPrompter holds approved versions, seals them into signed releases, and
decides what a target *may* run. Your runtime pulls, verifies, stores
encrypted, decides *when* a release goes live, calls the model, and reports
content-free measurements.
Nothing in AirPrompter can open a connection to you, read your end-user
content, or make bytes live on a locked runtime.

> Status: beta, numbered 0.x. **protocol 0.4.8** (`protocol/v0.4.8`) and **SDK 0.4.8**; a breaking change takes a new
> 0.MINOR line ([docs/stability.md](docs/stability.md)).
> One SDK release publishes five lockstep npm packages and five lockstep
> PyPI distributions through the repository release workflow.

## Layout

| Path | What it is |
|---|---|
| [`protocol/`](protocol/) | The wire contract: JSON Schemas for manifests, bundles, key-sets, directives and telemetry windows; the **spool format** any instrumentation can write; the assignment-hash specification; conformance vectors; OpenAPI for the customer routes. Versioned independently of the SDKs. |
| [`sdk-typescript/`](sdk-typescript/) | One package for Node 22+, `@airprompter/agent-sdk`: the agent (`AirPrompterAgent`) at the root and its parts behind subpaths, `/core` (the protocol, pure), `/sync` (pull, the encrypted A/B slot store, the apply policy, the daemon client), `/runtime` (render and assign over a release you hold, the provider wrappers), `/telemetry` (the spool and its uploader), `/testing` (the CI kit), and the framework adapters under `/frameworks/` (`openai`, `anthropic`, `ai-sdk`, `openai-agents`, `langchain`, `langgraph`, `mastra`; `steps`, the no-code core) on the adapter contract at `/frameworks/contract`. Optional beside it, one version, each taking the SDK as a peer: `@airprompter/agent-otel`, and `@airprompter/datastore-s3`, `-postgres`, `-redis` — your own datastore carrying releases to your runtimes ([docs/datastore.md](docs/datastore.md)). |
| [`sdk-python/`](sdk-python/) | The same for Python 3.11+: one distribution, `airprompter-agent`, with `airprompter_agent.core`, `.sync`, `.runtime` and `.telemetry`, plus the optional `airprompter-agent-otel` and `airprompter-datastore-s3`, `-postgres` and `-redis` (the same tables, keys and objects as the TypeScript adapters). Same protocol, same conformance vectors; framework adapters in `airprompter_agent.frameworks` (`openai`, `anthropic`, `litellm`, `langchain`, `langgraph`, `openai_agents`, `pydantic_ai`) on the contract at `airprompter_agent.frameworks.contract`, each behind its extra. |
| [`cli/`](cli/) | `airprompter` — `pull`, `verify`, `apply`, `status`, `diff`, `unlock`, `rollback`, `keygen`, `export-telemetry`, `import-telemetry`, `login` + `import` (your prompts become reviewable versions), `dev` (a directory served as a registry: live sync while you edit, and the conformance target), and `airprompter daemon` (`airprompterd`). Shipped as signed single-file executables for macOS, Linux and Windows. |
| [`mcp/`](mcp/) | `@airprompter/agent-sdk-mcp` — an open, read-only MCP server for the coding agent (Claude Code, Codex, Cursor, Gemini CLI…) adding this SDK to your app: integration plans, a guide per framework, project structure, a heuristic integration review and these docs, all for the SDK version it ships with. stdio by default; nothing leaves the machine. Not yet published. |
| [`conformance/`](conformance/) | Runner that executes `protocol/vectors` against every SDK, and `live.mjs` — the same schemas and trust chain over HTTP against a running registry (`airprompter dev`, Hangar, or the hosted service). The hosted service runs the same vectors. |
| [`docs/`](docs/) | Customer documentation over the contract: the [threat model as written](docs/threat-model.md) with every claim mapped to a row and a vector, [key handling](docs/key-handling.md), [change-control recipes](docs/change-control.md), the [spool contract and OpenTelemetry mapping](docs/telemetry.md), [ingest — your prompts become approved versions](docs/ingest.md), [operator tooling — doctor, healthz, validate, the verify action, the conformance harness](docs/operator-tooling.md), [change notification — the pointer-first pull and the proposed nudge](docs/change-notification.md), [variables from your system](docs/variables.md), and the conformance suite read as narrative. Link-checked in CI. |
| [`deploy/`](deploy/) | systemd unit, launchd plist, Windows service wrapper, Docker sidecar and Kubernetes DaemonSet manifests for the telemetry daemon (`airprompterd` ships the spool SDK processes write; it serves no release — [`protocol/daemon.md`](protocol/daemon.md)). |
| [`integrations/zapier/`](integrations/zapier/) | A Zapier app over the SDK: **Get Prompt** serves one approved slot per Zap step (A/B and dial-up as approved in AirPrompter, sticky by Subject), **Report Run** files tokens and quality, **Rate Run** a later thumbs up or down, **Rollout Changed** triggers on a new version, dial-up step, A/B start/end or rollback. The signed copy is kept in Zapier's `z.cache` and served while AirPrompter is unreachable, until the lease runs out. Not yet in the Zapier directory. |
| [`integrations/n8n/`](integrations/n8n/) | n8n community nodes over the SDK (`n8n-nodes-airprompter`): **AirPrompter** › Get Prompt serves one approved slot per step (A/B and dial-up as approved in AirPrompter, sticky by Subject) for n8n's own model nodes, › Report Run files tokens (read from the model node's output) and quality, › Rate Run a later thumbs up or down; **AirPrompter Trigger** fires on a new version, dial-up step, A/B start/end or rollback. The signed copy is kept in the n8n user folder (or workflow static data) and served while AirPrompter is unreachable, until the lease runs out. Self-hosted n8n; on npm as [`n8n-nodes-airprompter`](https://www.npmjs.com/package/n8n-nodes-airprompter): install it from **Settings › Community Nodes › Install**. |
| [`examples/`](examples/) | One runnable agent per framework, starting with [LangChain](examples/langchain-typescript/), each run in CI against a local registry and a fake provider; a Python worker; and [`spool-writer/`](examples/spool-writer/) — telemetry windows written to the spool **without** the SDK, in TypeScript and Python, for teams instrumenting the provider SDKs themselves (checked by the conformance runner). |

## How the pieces fit

```
your application ──(render / wrap)──▶ SDK ──▶ encrypted slot store (A/B, restart-safe, offline)
        │                              │
        │  metrics: tokens, latency,   ▼
        │  error class, output checks,  spool/  ◀── any instrumentation may write here (protocol/spool-format.md)
        │  feedback (numbers only)      │
        ▼                               ▼
   your model provider          airprompterd ──PUT under a 15-minute presigned grant──▶ your prefix in AirPrompter's S3
```

- **Pull only.** Every connection is opened by your side over outbound HTTPS.
- **Verified before staged.** Offline root of trust → signing key → signed manifest → content-addressed payloads → monotonic generation.
- **You decide when it goes live.** `unlock_required` targets stage a release and activate only on your operator's command, in your update window, or through your change-control hook. The policy itself is yours too: a host pins it on first use, the console can tighten it and never loosen it, and only an operator on the host can loosen it (`airprompter policy set`).
- **Content-free telemetry.** Minute windows of counts, latency histograms and token sums. No prompt text, no outputs, no end-user identifiers — by schema, not by policy.

## Protocol

This SDK speaks protocol 0.4.x. The hosted service vendors the same tag
(manifest, payload and key routes shipped). The `airprompter` CLI on `main` — pull, verify, apply,
status, diff, keygen, daemon — is built and smoke-tested on three
platforms in CI (release tag pending signing identities).

## Supply chain

Every release is built on GitHub Actions from a tag: npm packages publish
with provenance, PyPI packages through trusted publishing, binaries are
signed keyless with cosign, and every artifact ships an SPDX SBOM
(`.github/workflows/release.yml`). No token that can publish lives in this
repository. The platform root public keys are pinned in SDK source, so a
key change is a visible commit.

## Licence

BSD-3-Clause. See [LICENSE](LICENSE). "AirPrompter" is a trademark; see [TRADEMARKS.md](TRADEMARKS.md).

## Security

See [SECURITY.md](SECURITY.md) for how to report a vulnerability and for the threat model this software is built against.

## Contributing and support

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) (set-up, what a change needs, the DCO sign-off) and the [Code of Conduct](CODE_OF_CONDUCT.md). Versions and what changed in each: [CHANGELOG.md](CHANGELOG.md) for the SDKs and CLI, [protocol/CHANGELOG.md](protocol/CHANGELOG.md) for the wire. Where to ask what: [SUPPORT.md](SUPPORT.md).
