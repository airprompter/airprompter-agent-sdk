# @airprompter/agent-sdk-mcp

An open, read-only [MCP](https://modelcontextprotocol.io) server for the coding
agent that adds the AirPrompter Agent SDK to **your** app or agent: Claude
Code, Codex, Cursor, Gemini CLI or any other MCP host, working in your
codebase. Ask it to "add AirPrompter to my LangGraph agent" and it answers
with a plan for the SDK version it ships with: the install line, the one
module that starts `ap`, the framework wiring before and after, a test, the
local dev loop and what changes for production.

It is **not** for saving, finding, sharing or running prompts in an
AirPrompter account. That is the AirPrompter MCP server. It does nothing for
work you want kept local or done in another product.

> Status: in this repository, versioned with the SDK packages here, not yet
> published to npm. Its content is for the SDK release named by
> `airprompter.knowledgeFor` in package.json, which release prep's
> `version-lockstep --set` moves with the packages. `build-knowledge.mjs --check
> --release`, in the release gates, fails if that field names an earlier
> published release than the one being released; elsewhere `--check` warns when
> it names a release this tree has moved past. Every SDK version the server
> names comes from that block (`knowledgeFor`, `signatureChange`); rule texts
> use `{{sdkVersion}}` and `{{signatureChange}}`, so a renumber edits only it.

## Tools

| Tool | Ask it | It returns |
| --- | --- | --- |
| `plan_integration` (first) | "Add AirPrompter to my LangChain agent" | The detected stack from the manifests you paste, the exact-pinned install line, the composition-root module and its dev twin, the framework wiring as before and after, a test, the `airprompter dev` loop, the production swaps, the next calls. With no framework named anywhere it asks which one first. A manifest on an older SDK gets the upgrade line; one on a newer SDK keeps its pin and is pointed at the matching server. |
| `list_frameworks` | "Which frameworks does the SDK support?" | Every framework with a guide: import, entry, hook point, where the run reference comes back, streaming, inside or outside the 1.0 promise. |
| `get_framework_guide` | "How does AirPrompter fit into LangGraph in Python?" | The framework's seam, the steps, the traps, the adapter's options (read from its source), the rules that apply, before/after code and a test. |
| `get_project_structure` | "How should I structure an app that uses the SDK?" | For a new app, an existing codebase, serverless or a worker: the SDK-required invariants, each with the docs section that states it, apart from the recommended layout. |
| `review_integration` | "Check my AirPrompter integration" | Findings by rule (id, severity, SDK-required or recommended, line, why, fix), at most 3 per rule and 50 in all with the counts beside them, the rules it could not check, and a note that it is heuristic. Comments are ignored. |
| `search_sdk_docs` | "How does rollback work?" | Ranked sections of this repository's docs and READMEs. |
| `read_sdk_doc` | "Show me that section" | One section in full, with related ids. |
| `get_adapter_contract` | "My framework has no adapter" | The adapter contract, the contribution checklist and the fallback that works today. |

Every tool is annotated read-only, non-destructive, idempotent and
closed-world; every answer has a text block and structured content, and
names the SDK version it is for. [`tool-inventory.json`](tool-inventory.json)
lists them by what a customer asks for; a test holds it equal to the
registry.

Guides exist for every adapter the SDK ships (TypeScript: OpenAI, Anthropic,
AI SDK, OpenAI Agents, LangChain, LangGraph, Mastra, the no-code steps core;
Python: OpenAI, Anthropic, LiteLLM, LangChain, LangGraph, OpenAI Agents,
Pydantic AI). The Claude Agent SDK, CrewAI, Google ADK, LlamaIndex and
Microsoft Agent Framework have no adapter yet: their guides give the
client-level fallback and point at the adapter contract, and never invent an
adapter API.

## Use it from a clone

```sh
git clone https://github.com/airprompter/airprompter-agent-sdk
cd airprompter-agent-sdk/mcp && npm ci && npm run build
node dist/main.js --version
```

Over stdio a line that is not JSON is answered with a JSON-RPC parse error
(`-32700`); nothing but MCP messages is written to stdout.

Then point your host at `node /path/to/airprompter-agent-sdk/mcp/dist/main.js`.
Once the package is on npm the command is `npx -y @airprompter/agent-sdk-mcp@<SDK version>`;
pin the version your app pins, so the answers match your SDK.

**Claude Code**

```sh
claude mcp add airprompter-sdk -- node /path/to/airprompter-agent-sdk/mcp/dist/main.js
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.airprompter_sdk]
command = "node"
args = ["/path/to/airprompter-agent-sdk/mcp/dist/main.js"]
```

**Cursor** (`.cursor/mcp.json`) and **Gemini CLI** (`~/.gemini/settings.json`)

```json
{ "mcpServers": { "airprompter-sdk": { "command": "node", "args": ["/path/to/airprompter-agent-sdk/mcp/dist/main.js"] } } }
```

## Hosting it (`--http`)

```sh
node dist/main.js --http --port 8787 --host 0.0.0.0
```

Stateless Streamable HTTP in JSON-response mode, no sessions, no auth:

- `POST /mcp`: MCP. Each request builds a fresh server and answers.
- `GET /healthz`: `200 {"status":"ok","version":"<version>"}`.
- `GET` or `DELETE /mcp`: `405` (no SSE stream, no session to end).
- Everything else, `/.well-known/*` included: `404`, so no client starts a
  sign-in.
- CORS is open (including the `MCP-Method` and `MCP-Name` headers). A body over 128 KiB (`DEFAULT_MAX_BODY_BYTES`: 64 Ki characters of code
  or manifests per call, JSON-escaped, plus a 16 Ki-character manifest beside reviewed
  code; the tool caps count characters, the body cap bytes) is refused with
  `413`, and a JSON array (a batch) with `400`.
- Bound to a loopback address (the default), `--http` refuses a request whose
  `Origin` is not a loopback page (`403`): another site's page cannot reach it
  through DNS rebinding.

To embed it, the package root exports `createHttpHandler({ maxBodyBytes,
onRequest })`, a web-standard `(Request) => Promise<Response>`, and
`createSdkMcpServer()` (an `McpServer` from `@modelcontextprotocol/server`) for any other MCP transport, with `SDK_MCP_VERSION`,
`KNOWLEDGE_SDK_VERSION`, `TOOL_NAMES` and `FRAMEWORK_IDS`. `onRequest` receives
closed sets and numbers only: the MCP method (else `other`), the tool name
(only one of ours), the client's name (lower-cased, of a plain shape, else
`other`), the protocol version (a known one, else `other`), a framework id and
a language (only ours), the status, the latency and the byte counts; never a
body, code, a query, a header's other values or an address. The knowledge is imported as JSON modules, so the package works
bundled into one file (a test bundles it with esbuild).

### Protocol versions

The server runs on `@modelcontextprotocol/server` 2.x. It speaks MCP
2026-07-28 (stateless, `server/discover`) and the 2025 `initialize` handshake
(2025-11-25, 2025-06-18, and still 2025-03-26 and 2024-11-05), over stdio and
HTTP alike; any other `MCP-Protocol-Version` is answered `400 Unsupported
protocol version`, and the log records the version negotiated; every request (and
every `server/discover` probe) gets a fresh server from one factory. Tests run
the SDK's own 2.x client in both eras against the binary and the handler.

## Privacy

- **stdio:** nothing leaves your machine. The server makes no network call
  of its own, keeps nothing between calls and writes nothing to disk.
- **Review excerpts** come from the code with comments blanked, and Agent keys
  or key literals in them are replaced with `apa_…redacted`.
- **It never reads a path.** Your coding agent pastes the code and manifests
  into the call; the server answers from the knowledge bundled with it.
- **Hosted:** request and response bodies are never logged or stored; the
  log line is what `onRequest` receives, above.

## What it does not do

- Save, find, share or run prompts, workflows or skills in an AirPrompter
  account (that is the AirPrompter MCP server).
- Write files, run commands, or call AirPrompter, your model provider or any
  other service.
- Prove an integration correct: `review_integration` is a set of text
  heuristics, and says which rules it could not check.

## How the content stays true

- `node ../scripts/build-knowledge.mjs` generates `src/generated/sdk-facts.json`
  from this repository: the exports of every TypeScript subpath, every Python
  module's `__all__`, every adapter's options, peers, extras and floors, the
  1.0 promise, the CLI's commands and the adapter contract. It is checked in as
  the drift contract; CI runs it with `--check` and fails on any difference.
- `npm run generate` (run by typecheck, test, build and prepack) bundles the
  curated `knowledge/` (guides and project structures as Markdown with YAML
  front matter, review rules as YAML with fixtures, the snippets) and this
  repository's docs split into sections. Those two files are not checked in,
  so a docs change never touches `mcp/`.
- The tests fail when a cited path or anchor is missing, an adapter has no
  guide (or a guide no adapter), a snippet imports a name its subpath or
  module does not export, a TypeScript snippet does not type-check against
  the SDK built from this commit, a Python snippet does not import (or its
  test fails) with the framework versions CI pins, or a rule's failing
  fixture passes or its passing fixture fails.
- Upstream framework facts in the guides (hook names, defaults) were checked
  against the framework versions CI tests, or, for frameworks with no
  adapter, against the published packages read without running them; each
  guide lists what it was checked against. Anything not checked is not served.

## Develop

```sh
cd ../sdk-typescript && npm ci && npm run build && cd ../mcp   # the snippets type-check against this build
npm ci && npm run typecheck && npm test
MCP_SNIPPETS=1 MCP_PYTHON=../sdk-python/.venv/bin/python npm run test:snippets   # a relative MCP_PYTHON is resolved from mcp/
UPDATE_SNAPSHOT=1 npm test             # after a deliberate change to a tool's schemas
npm start -- --version                 # the sources through tsx
```
