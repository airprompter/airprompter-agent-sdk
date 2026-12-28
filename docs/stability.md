# What the SDK promises

AirPrompter Agents is in beta, and the SDK is numbered 0.x. It follows
[semantic versioning](https://semver.org/) as it applies before 1.0, over the
names on this page and nothing else: the **line** is `0.MINOR`. A name on a
promised specifier is removed or changed incompatibly only on a new line
(0.4 → 0.7, say: 0.5 and 0.6 were spent on earlier releases, so the next
breaking line is 0.7). A patch release (0.4.8 → 0.4.9) may add names and
subpaths, and fixes; it never removes or narrows one. Every breaking line says
so in the [changelog](../CHANGELOG.md).

The SDK and the protocol share the `0.MINOR` line; their patches move
independently. A protocol version equals the SDK release that first speaks it
(SDK 0.4.8 first speaks protocol 0.4.8), and an SDK-only fix takes the next
0.4.N while still speaking the older protocol. So 0.5 and 0.6 are spent for
both, and the next breaking line for both is 0.7. A host reads one protocol
line, `0.4`.

The 0.4 promise starts at 0.4.8. 0.4.0 and 0.4.1 (October 2026) predate it and
are superseded; a `^0.4.0` (npm) or `~=0.4.0` (Python) range jumps from them to
0.4.8, which is breaking. Pin 0.4.8 or later exactly.

The pinned lists are the promise, name by name. Each list is one name per
line in a test, so a change to the promise is a reviewed diff:

| Language | The pins |
|---|---|
| TypeScript | [`sdk-typescript/test/publicSurface.test.ts`](../sdk-typescript/test/publicSurface.test.ts) |
| Python | `PROMISE` in [`sdk-python/tests/test_package_shape.py`](../sdk-python/tests/test_package_shape.py): each module's `__all__` |

## The promised names

TypeScript, one package and six beside it, each on the same version:

| Specifier | What it is for |
|---|---|
| `@airprompter/agent-sdk` | The agent: `AirPrompterAgent`, its options, results and errors, and the run's types (`RunSession`, `Placement`, `AgentRuntime`, `RunInput`). |
| `@airprompter/agent-sdk/core` | The protocol with no I/O: verify a root and a manifest, canonical JSON, arm assignment and the ramp walk (with the live step under rollout holds), render a template, output checks and golden sets, write and open a bundle and hold it as a release (`BundleRelease`), the telemetry row schemas, the control-plane client, the port interfaces. |
| `@airprompter/agent-sdk/sync` | Pulling and holding releases: the encrypted slot store and its key providers, the sync pass, the pointer-first pull, the apply windows, your datastore (`KvStore` and the release rows over it). |
| `@airprompter/agent-sdk/runtime` | Serving a release you already hold: `ReleaseResolver`, the slot's sealed settings (`applyInference`), the run's types, `observeCall`, the `ap.attribute` scope, variable sources. |
| `@airprompter/agent-sdk/telemetry` | The content-free spool (`SpoolWriter`, `DirectorySink`, `MemorySink`) and its uploader (`SpoolUploader`). |
| `@airprompter/agent-sdk/testing` | The CI kit: `FakeControlPlane`, `MemoryFs`, `FakeClock`, `serveOverHttp`, and `testing(ap).run` (a run forced to a version under test; no production entry point exports a way to force one). |
| `@airprompter/agent-sdk/frameworks/openai` | The OpenAI client adapter. |
| `@airprompter/agent-sdk/frameworks/anthropic` | The Anthropic client adapter. |
| `@airprompter/agent-sdk/frameworks/ai-sdk` | The AI SDK middleware. |
| `@airprompter/agent-sdk/frameworks/langchain` | The LangChain middleware, and prompts as tools (`PromptTool`). |
| `@airprompter/agent-sdk/frameworks/mastra` | The Mastra processor. |
| `@airprompter/agent-otel/exporter` | The spool as OTLP metrics, to any collector. |
| `@airprompter/datastore-s3` | A `KvStore` over S3. |
| `@airprompter/datastore-postgres` | A `KvStore` over Postgres. |
| `@airprompter/datastore-redis` | A `KvStore` over Redis. |
| `@airprompter/datastore-azure-blob` | A `KvStore` over Azure Blob Storage. |
| `@airprompter/datastore-gcs` | A `KvStore` over Google Cloud Storage. |

Python, one distribution and six beside it, each on the same version. A
module's promise is its `__all__`; a layer's package carries other names as
attributes, for the layers above it, and they are not public. The names
differ where the languages do (`snake_case`, classes where TypeScript has
object literals and unions); each language's pins are its own. The
distributions ship `py.typed`, so type checkers read the annotations:

| Module | What it is for |
|---|---|
| `airprompter_agent` | The agent, its options and results, and the run's types: the Python counterpart of the TypeScript root. It loads on first use, so importing a layer never loads the agent. |
| `airprompter_agent.core` | As `@airprompter/agent-sdk/core`. |
| `airprompter_agent.sync` | As `@airprompter/agent-sdk/sync`, with the `kms`, `vault` and `os_keystore` key providers. |
| `airprompter_agent.runtime` | As `@airprompter/agent-sdk/runtime`. |
| `airprompter_agent.telemetry` | As `@airprompter/agent-sdk/telemetry`. |
| `airprompter_agent.testing` | The CI kit: `MemoryFs`, `FakeClock`, and `testing(ap).run` / `arun` (a run forced to a version under test; no production entry point exports a way to force one). |
| `airprompter_agent.frameworks.openai` | The openai client adapter, sync and async. |
| `airprompter_agent.frameworks.anthropic` | The anthropic client adapter, sync and async. |
| `airprompter_agent.frameworks.litellm` | LiteLLM as an adapter (`instrument`), and its callback for calls outside a run. |
| `airprompter_agent.frameworks.langchain` | The LangChain middleware, sync and async, and prompts as tools (`PromptTool`). |
| `airprompter_agent_otel.exporter` | The spool as OTLP metrics, to any collector. |
| `airprompter_datastore_s3` | A `KvStore` over S3. |
| `airprompter_datastore_postgres` | A `KvStore` over Postgres. |
| `airprompter_datastore_redis` | A `KvStore` over Redis. |
| `airprompter_datastore_azure_blob` | A `KvStore` over Azure Blob Storage. |
| `airprompter_datastore_gcs` | A `KvStore` over Google Cloud Storage. |

What the promise covers, for every name on those lists:

- **The name and its kind.** A value stays a value, a class stays a class,
  a type stays a type, under the same specifier.
- **Its types.** A parameter does not narrow in a patch release, and an
  option may be added only as an optional one. Every type a promised
  signature reaches is one a promised specifier exports, so you can name it
  (the TypeScript pins check this); a member marked `@internal` is not in the
  declarations and not in the promise.
- **A promised framework adapter's argument order and slot option** (those
  on the lists above). Its entry point keeps the positional order and the
  `slot` or `slots` option its row in
  `conformance/frameworks/adapter-signatures.json` pins. The table also lists
  adapters outside the promise; their rows may change in any release.
- **Open unions.** A string-literal union that names a kind, a reason or a
  code, or whose values come from the wire (`Placement["kind"]`,
  `UnavailableReason`, `RequestKind`, `InferenceUnsupportedReason`,
  `ErrorClass`, `RefusalCode`, `UsageSource`, `StoreErrorCode`, the keys of
  `SlotInference`), and the discriminant of a result union (`kind`, `status`:
  `BundleOutcome`, `FlushOutcome`, `HydrateOutcome`, …), may gain a member in
  a patch release. Give a `switch` (TypeScript) or an `if`/`match` chain
  (Python) a default branch that treats an unknown member as the safe case.
- **Interfaces the SDK hands you** (`RunSession`, `AgentRuntime`,
  `Placement`, a result or a status) may gain members in a patch release, so
  do not implement them yourself. **Interfaces you implement** (`KvStore`,
  `ReleaseDatastore`, `VariableSource`, `UploadSink`, `SpoolSink`, `FsPort`,
  `ClockPort`, `KeyProvider`, `FetchLike`, `ModelResolver`) never gain a
  required member before a new line.
- **Its documented behaviour**: what the READMEs and the pages under `docs/`
  say a listed name does. Loosening a start-time refusal (starting with a
  configuration that start used to refuse) is an additive change.
- **Error identity.** An error is recognised by its `name` and `code`
  (`errorNamed`, `isStoreError`, …), never by `instanceof`, so two copies of
  the SDK in one process agree. In Python an error is a class per name,
  caught with `except`, and its `code` is the contract.
- **Both module systems** (TypeScript). Every specifier resolves from
  `import` and from `require`, each with its own declarations; dropping
  either takes a new line.

A name leaves only on a new line, with a changelog line. A subpath may ship
outside the promise first (below) and move inside in a patch release; it never
moves back out before a new line.

The wire is versioned apart from the SDK: the protocol in
[`protocol/VERSION`](../protocol/VERSION), the store in
[`store-format.md`](../protocol/store-format.md), the spool in
[`spool-format.md`](../protocol/spool-format.md), each with its own rules.

## Outside the promise

These resolve, and may change in any release:

- `@airprompter/agent-sdk/frameworks/contract` and
  `airprompter_agent.frameworks.contract`: the adapter contract (AIR-2231).
  It is what the adapters above are built on, and it keeps moving while new
  frameworks prove it. Write an adapter on it, and pin the SDK exactly.
- `@airprompter/agent-sdk/frameworks/langgraph` and
  `airprompter_agent.frameworks.langgraph`: the chat model for a hand-built
  LangGraph graph (AIR-2244), until AIR-2245 takes it into the promise.
- `@airprompter/agent-sdk/frameworks/openai-agents` and
  `airprompter_agent.frameworks.openai_agents`: the OpenAI Agents SDK adapter
  (AIR-2235), while `@openai/agents` and `openai-agents` are still 0.x.
  AIR-2245 decides whether it moves into the promise.
- `airprompter_agent.frameworks.pydantic_ai`: the Pydantic AI capability
  (AIR-2236), new after the promise was drawn; AIR-2245 decides whether it
  moves into the promise. Python only: Pydantic AI has no TypeScript package.
- `@airprompter/agent-sdk/frameworks/steps`: the no-code automation core
  under the Zapier and n8n integrations, until they pass the shared adapter
  suite.
- Any name a promised specifier does not list. Each TypeScript layer has a
  barrel the other layers import (`core/index.ts` and its kin), and its names
  are not public: the subpath is the curated `public.ts` beside it. A Python
  layer's attributes outside its `__all__` are the same, and a module inside a
  layer (`airprompter_agent.core.protocol`, `airprompter_agent.core._util`)
  is never public.
- Any path past the exports map (`@airprompter/agent-sdk/dist/…`): Node
  refuses it with `ERR_PACKAGE_PATH_NOT_EXPORTED`.
- The text of a log line or an error message: an error's `code` is the
  contract, and the words may improve.
- The CLI's internals, and the source tree. The CLI's own commands and flags
  are described in [`cli/README.md`](../cli/README.md).

## Support floors

- **Node.js 22 or later** for the TypeScript packages (`engines`). Node 20 is
  not supported: it reached its end of life in April 2026, and the frameworks
  the adapters serve (`ai` 7, `@mastra/core`, `openai`) need 22.
- **Python 3.11 or later** for the Python distributions (`requires-python`).
  Python 3.10 is not supported: it reached its end of life in October 2026,
  and `pydantic-ai-slim` refuses it.
- **Frameworks** are optional peers (npm) and extras (Python), each with the
  floor its `package.json` or `pyproject.toml` declares.

Raising the Node.js or Python floor past that runtime's end of life is a patch
release, announced in the changelog one release ahead; raising it sooner takes
a new line. A framework's floor may rise in a patch release once the adapter
supports the framework's newer major and the changelog has said so a release
ahead.

## Installing a set

The install lines in the READMEs pin exactly (`--save-exact`, `==`). The seven
packages move in lockstep, and the satellites (`@airprompter/agent-otel`,
`@airprompter/datastore-*`, `airprompter-agent-otel`, `airprompter-datastore-*`)
take the SDK at exactly their own version, which `version-lockstep --set`
writes:

| The release | A satellite's range on the SDK | So it installs beside |
|---|---|---|
| A 0.x version, e.g. `0.4.8` | exactly `0.4.8` (Python `airprompter-agent==0.4.8`) | the SDK of the same version, and no other |
| A candidate, e.g. `0.7.0-rc.1` (Python `0.7.0rc1`) | exactly `0.7.0-rc.1` (Python `airprompter-agent==0.7.0rc1`) | the SDK of the same candidate, and no other |
| A version from 1.0.0 on, e.g. `1.0.0` | `^1.0.0` (Python `airprompter-agent>=1.0.0,<2`) | 1.0.0 and every later 1.x SDK, never a candidate |

So every release installs as a set:
`npm install --save-exact @airprompter/agent-sdk@0.4.10 @airprompter/datastore-s3@0.4.10`.
