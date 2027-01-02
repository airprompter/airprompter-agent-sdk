# Changelog

The SDKs and the CLI, by version. The seven npm packages and the seven Python
distributions move in lockstep: one version number, released together by
tag (`sdk-typescript/vX.Y.Z`, `sdk-python/vX.Y.Z`). The wire protocol has
its own version and its own [changelog](protocol/CHANGELOG.md); each SDK
entry names the protocol it speaks. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [SemVer](https://semver.org/) — before 1.0, a minor bump
may change a public shape and says so here.

Numbering (2026-12-07): AirPrompter Agents is in beta, so the SDKs, the CLI and
the protocol are renumbered 0.x. The SDK and the protocol share the 0.MINOR
line; their patches move independently: a protocol version equals the SDK
release that first speaks it, and an SDK-only fix takes the next 0.4.N while
still speaking the older protocol. 0.4.8 supersedes every `1.0.0-rc.*` release.
0.5 and 0.6 are spent for both (the SDK published 0.5.0 and 0.6.0 earlier), so
the next breaking line for both is 0.7. The protocol's 4.Y.0 is now written
0.4.Y. The 0.4 promise starts at 0.4.8: the 0.4.0 and 0.4.1 below (October
2026, protocol 1.1.x) predate it and are superseded, and a `^0.4.0` or
`~=0.4.0` range jumps from them to 0.4.8, which is breaking. The headings below
0.4.8 keep the numbers they were released under.

## Unreleased

### Your own LangChain tools on the agent's Settings page (off by default)

- **`start(report_tools=True)` / `start({ reportTools: true })`, new in both SDKs.** The LangChain middleware notes the
  tools of your own that the agent offers its model, and the check-in carries them as `catalog.tools` (protocol
  [changelog](protocol/CHANGELOG.md)): each tool's name, description and input names. Never what a tool receives or
  returns. Prompts offered as tools are left out: AirPrompter already has those. The tools you give a prompt tool are in.
- **Off, which is the default, nothing is read or sent.**
- **Kept current.** A new or renamed tool brings the next check-in forward to a few seconds after the model call that
  offered it; an `on_invoke` host sends it as the invocation ends. At most once a minute, and never on the model call. A
  changed description goes with the next regular check-in. One the agent no longer offers leaves after a day of calls without it, or after a restart once the old process
  has missed three check-ins.
- `ap.note_tools(slot=, step=, read=)` / `ap.noteTools({ slot, step, read })` is what an adapter calls. Only LangChain
  calls it today. A tool that cannot be described never fails a call and is left out alone: `tool_not_described` is
  logged once.
- New public type `ExternalTool` (`@airprompter/agent-sdk/runtime`). Publish size budgets: `.` 395,000 bytes (was
  389,000), `/runtime` 325,000 (was 315,000), `/frameworks/langchain` 88,000 (was 82,000).
- AirPrompter shows the list once its own release reads it; until then the field is ignored.

### A/B tests split by run

- **A third split kind, `subjectKey: "run"`, in both languages** (protocol [changelog](protocol/CHANGELOG.md),
  [`assignment-hash.md`](protocol/assignment-hash.md) › Split by run). Under it the SDK hashes the run's
  `conversationId` (Python `conversation_id`), else its run id, and never the `subject`: two runs of one customer land
  on arms independently, and runs that name one conversation land on one version while the test's weights and arms
  stay as they are. A later run of the conversation that does not resume an earlier one is hashed on the weights in
  force, so a weight change or a disabled arm can move it; a run an older SDK serves stays out, and so does,
  in a resumed run, each prompt slot its reference recorded as in no test. A run still keeps the version it started on. Tests split by `"request"` or `"instance"` hash what they always
  hashed, on every adapter and on resume too: nothing below reaches the subject. This SDK reads all three kinds;
  AirPrompter creates tests split by run only once its own release adds them; until then its tests are split by customer
  (the default) or by host.
- **A run with no conversation id is assigned on its own.** Name the conversation where the run opens
  (`ap.run({ conversationId })`, `ap.run(conversation_id=...)`); an empty string names nothing. The SDK logs a new
  event, `run_split_unnamed` (`tag`, `experimentId`), once per slot when a test split by run assigns a run that named
  none. A render outside any run logs nothing.
- **Outside a run, name the conversation on the call.** `ap.prompt(tag, { conversationId })` and
  `ap.workflow(tag, { conversationId })` (Python `conversation_id=`), and `getPrompt({ conversationId })` in
  `@airprompter/agent-sdk/frameworks/steps`, are new: a test split by run hashes that id, so calls that name one
  conversation share an arm, the arm a run of that conversation takes. No run is opened and no row is written. With none
  (or an empty string) each call takes a fresh arm, one per `prompt()` handle. A test split by `"request"` or
  `"instance"` never reads it, and inside a run the run's own conversation stands.
- **Three more adapters give a test split by run the conversation, and nothing else changes for them.** LangGraph
  (`configurable.thread_id`; an integer, or in Python a `UUID`, is read as its text), OpenAI Agents (the Runner's `conversationId` / `conversation_id`) and the OpenAI
  client (a Responses call's `conversation`), in both languages, pass the framework's own id as a new `RunInput`
  field, `runSplitId` (Python `run_split_id`), when they open the run. Only a test split by run reads it, after
  `conversationId`: it is never the subject and no variable source sees it, so on these adapters a test split by
  `"request"` with no subject still hashes the run id, per run. LangChain, Mastra and Pydantic AI named the
  conversation before this change and are untouched (LangChain still needs a string `thread_id`: it ignores any other). A prompt offered as a LangChain tool joins its
  agent's run, so it takes the arm of the same conversation. The AI SDK, Anthropic and LiteLLM adapters are given no such id:
  open the run yourself. A run the caller opened is never renamed. The id is hashed in the process and is never
  logged, written to a row or put in a reference.
- **A resume keeps the run's place, under the same test only.** A run split writes its experiment's id on the slot's
  run reference entry (`experimentId`, a new optional key; older SDKs keep it). A run reopened from its reference
  (after the idle sweep, a restart, or on another host) takes the arm that entry recorded while the same experiment is
  running, the arm is not disabled and its weight is above 0, even if the weights changed since (else it lands by its
  recorded bucket on the weights in force); a prompt slot it recorded as sat out stays out (an
  entry with arm `none`, which is also what an SDK without `run_split` writes); under another experiment, or after a
  test changed from another split kind, it is assigned again. A run that is live on a host takes what a resume
  reference recorded on another host, for slots it has not placed yet, one placement per test, so the test now running
  finds its own whichever reference came first. A workflow slot (`ap.workflow` inside a run) and a prompt the run
  declined keep their arm on a resume too. What the reference does not hold is assigned when the resumed run places it, even if the run
  began before the test: a workflow slot that was in no test, a slot the run had not reached, and a slot past the
  limit below.
- **A run reference can carry more than its entries.** Under a test split by run, any run's reference also carries the
  arm of a workflow slot or a declined prompt. And the reference of a **resumed** run carries what the earlier one
  recorded for slots it has not placed again: run-split placements, and slots that sat out (arm `none`). A slot in no
  test is recorded as sat out, so a resumed run's reference can be longer than before **even if you have no test split by
  run**. All of it rides outside the reference's entries: `feedback`, `reportRun` and `explain` ignore it and see only
  the slots that open placed, as before. A reference holds eight placements in all: its entries first, then slots in a
  test split by run, then sat-out ones. A slot past the eighth is not remembered, so a later resume assigns it as new.
- **A new capability on the heartbeat, `run_split`.** It is advisory: no manifest asks for it. An SDK without it
  (0.4.10 and older) sits a test split by run out: base text, arm `none`, no evidence. AirPrompter does not yet hold
  such a test back from hosts that do not report the capability. Before it creates one, its sample-ratio check must also
  allow for resumed runs, which keep the arm they started on after a weight change and still count as runs
  (`assignment-hash.md` › What one conversation is promised).
- **The READMEs describe this unreleased SDK.** Their text on tests split by run holds for the release that carries this
  section, not for 0.4.10. They name no version: a host reads such tests when its heartbeat's `capabilities` lists
  `run_split`.
- **Zapier and n8n sit a test split by run out until their pin moves.** Both pin SDK 0.4.9, which does not split by
  run, and the pins are not moved here (the owner publishes). Owed with that move: their field help, which says the
  same subject always gets the same A/B arm, and a Conversation field on Get Prompt, handed to `getPrompt` as
  `conversationId`: that step renders outside any run, so nothing else can name the conversation.
- **Public shape:** `ReleaseResolver.resolve` takes an optional fourth argument, `split` (`RunSplit`, exported from
  `@airprompter/agent-sdk/runtime` and `airprompter_agent.runtime`): `{ value, named?, recorded? }` (Python
  `RunSplit(value, named=None, recorded=())`; `recorded` is a list, at most one placement per test), read only by a test split by run; `named` is `false` / `False` for a
  run that named no conversation and absent / `None` when no run supplied the split. Existing calls are unchanged.
  `RunInput` gains optional `runSplitId` (Python `run_split_id`, the dataclass's last field). A
  served `ResolveOutcome` gains `experimentId` (Python `experiment_id` on its slot) under a run split, the
  `RunRefEntry` type gains optional `experimentId`, and the `Experiment` type's `subjectKey` gains `"run"`. The
  provider-client core's `instrumentClient` / `instrument_client` takes an optional `conversationOf` /
  `conversation_of`. Python's `RunRegistry.resolve_through` (internal, on no promised specifier) hands its `resolve`
  callable the run split as a third argument when the callable has three positional parameters without a default (or
  `*args`), and still calls any other with two.
- **Public shape, more:** `ap.prompt` and `ap.workflow` take an optional `conversationId` (Python `conversation_id`), and so
  does the steps client's `getPrompt`.
- **Publish size budgets:** `@airprompter/agent-sdk/runtime` 315,000 bytes (was 302,000) for the resume rules, and
  `@airprompter/agent-sdk` 389,000 (was 388,000). Each is the smallest step of 500 that holds the build.

## 0.4.10 — 2026-12-28 (protocol 0.4.8)

Prompts of your agent as LangChain tools, far fewer API requests from idle hosts, and datastore adapters for Azure Blob
Storage and Google Cloud Storage. It still speaks protocol 0.4.8, so 0.4.8, 0.4.9 and 0.4.10 hosts read the same releases
and the same stores, and can run side by side.

**Before you upgrade a resident host:** it now also calls `edge.airprompter.com` (port 443, no key sent). Allow it to get
the saving; a host that cannot reach it polls the API as before. A revoked key shows in `healthz` within one heartbeat
(5 to 6 minutes, was about 90 seconds; the API refuses the key at once), and a new root document alone can take up to 30
minutes. `sync_failing` for an API outage takes up to 10 minutes (was about 90 seconds), and up to 34 when only the
manifest route fails. Three failed heartbeats now also make `healthz` say `degraded` (it still answers 200): check alerts
that read it. `edgePointerUrl: false` / `edge_pointer_url=False` keeps the old polling.

**One code change, if you pass LangChain's `ownPrompt` / `own_prompt` a plain message object or a text block:** pass its
text or a `SystemMessage` instead. It did nothing before and now fails at `airprompter(...)`. Nothing else needs a change.

The seven npm packages, the seven Python distributions and the CLI are 0.4.10, in lockstep. The CLI's only change is the
pointer read in `airprompter doctor` (no redirect followed, 5 seconds at most).
Install it pinned:
`npm install --save-exact @airprompter/agent-sdk@0.4.10`, `pip install "airprompter-agent==0.4.10"`.

### An idle resident host polls the CDN, not the API

- **New outbound destination: `edge.airprompter.com`** (AirPrompter's dev: `edge.airprompter.dev`), port 443, no key sent.
  Add it to an egress allow-list. A host that cannot reach it keeps polling the API.
- **The timer uses the edge pointer the heartbeat names** (`edgePointerUrl`), in both languages. An unchanged poll was
  two API requests (the root document and the manifest); it is now one CDN request and none to the API. The API is read
  when the pointer names a newer generation, and otherwise once in at most half the lease. With heartbeats, an
  idle host makes about 17 API requests an hour instead of 252. A host that sets
  `edgePointerUrl` / `edge_pointer_url` itself gets the same: its polls no longer read the root document each time.
- **`edgePointerUrl: false` / `edge_pointer_url=False`** turns the pointer off. A URL you set still wins. A
  heartbeat that names a `latestGeneration` and no pointer sends the host back to the API; one that names neither changes
  nothing. While a host's heartbeats are refused or not answered, the manifest answer's `x-agent-edge-pointer-url` counts
  instead.
- **A CDN that stops answering no longer moves a fleet to the API**: each host reads the manifest there at most every 5
  minutes, starting at a random moment. A host that could never reach the CDN polls the API as before.
- **A stuck CDN never undoes a rollout hold the API answered**: the pointer document that answer superseded is ignored until
  the pointer changes. A host that cannot tell which is newer (a restart, or an earlier document that comes back from a
  lagging CDN location) asks the API. A new hold behind a stuck CDN can wait for the refresh, up to 30 minutes. To stop
  sooner, use Freeze, which arrives with the next heartbeat.
- **A quiet CDN never hides an API that fails.** Only an answer from the API clears `consecutiveSyncFailures` and a failed
  `lastSyncOutcome`. `healthz` has two new reasons: `heartbeat_refused` (the last heartbeat got a 401, or a 403 while the
  manifest API refuses the key too: a revoked key shows within one heartbeat) and `heartbeat_failing` (three failed in a
  row). A 403 from the heartbeat alone (`scope_missing`, `instance_cap_reached`) is no reason; `lastRefusal` shows it. `status().heartbeat` gains
  `consecutiveFailures` / `consecutive_failures` and `keyRefused` / `key_refused`.
- **A new root document alone** arrives with the next generation or the refresh (up to 30 minutes by default), not at the next
  poll.
- **An API that fails is asked with a backoff** on a host whose pointer has answered: after 30 seconds, then 1, 2 and 4
  minutes, then every 5, also when a heartbeat named the new generation. A Freeze still lands with the first heartbeat after
  the API answers again.
- `syncNow()` / `sync_now()` and `on_invoke` hosts read the API unless you set a pointer URL, as before. With one, they now
  go past it while the API's last pass failed, or when a heartbeat was refused (not a 401) or not answered, so `healthz`
  recovers with the API's first answer.
- The pointer read (also in `pullBundle` / `pull_bundle` and `airprompter doctor`) follows no redirect and gives up after
  5 seconds. New log events: `edge_pointer_adopted`, `_unavailable`, `_restored`, `_withdrawn`, `_refused`
  ([docs/change-notification.md](docs/change-notification.md) › A resident host).
- For tests, `FakeControlPlane` (`@airprompter/agent-sdk/testing`) gains `heartbeatEdgePointerUrl`, the pointer its
  heartbeat answers name.

### Prompts as LangChain tools

- **`airprompter(ap, slots=..., tools={"billing_help": PromptTool("billing-reply", description="...")})`**, and in
  TypeScript `airprompter(ap, { slots, tools: { billing_help: { slot, description } } })`: a prompt of your agent is a tool
  the model calls, with no tool function and no second agent in your code. Each call runs the slot's approved prompt, model
  and settings, read at the call, inside the request's run: the same subject, tags and arm, a row of its own with the
  tool's name as its step.
- `arguments` names the prompt variables the model fills. Your own values and the registered sources win over the model's
  unless `model_wins` / `modelWins` names them, and a model's value always renders fenced.
- A prompt that cannot be served never reaches a model without its text: the agent reads an error result, and
  `adapter_prompt_tool_failed` says why, and in `acted` whether one of the prompt's own tools may have run.
- A call runs on `tool_model` / `toolModel` when given, else on the model that asked for it, held in the process for an
  hour at most: an approval that may take longer, outlive a restart or be answered by another replica needs the option.
  A call in progress always finds its model; of the calls waiting on an approval a process keeps the newest 1,000. With none
  to run on, the prompt's model is not asked and the agent reads an error result.
- An approval that waits inside a prompt gets its own answer whatever changed meanwhile (no model, new arguments, a
  disabled slot): the approved action runs, once, and the answer never counts for another action.
- The agent's own middleware does not see inside a prompt tool: give the tool its approval, PII or limit middleware in
  `middleware`.
- With `tools`, each prompt of the run takes the variables it declares. Without `tools` nothing changes: a variable the
  prompt does not declare is still refused.

### `stop()` (TypeScript)

- **An agent stopped while it was checking for updates now stays stopped.** The check set the next one when it ended, so
  the stopped agent went on polling, and could activate a release, for as long as the process ran. Python was not affected.
- **`stop()` releases the agent's run scope.** On Node 22 every scope a process has used adds a field to each later promise
  in it, also for an agent that was stopped. A process that starts and stops many agents, such as a test suite, used many
  times the memory it needed. Node 24 was not affected. A run after `stop()` brings the field back until the next `stop()`.

### Azure Blob Storage and Google Cloud Storage datastores

- **Two new optional adapters, in both languages**, for keeping sealed releases in your own store
  ([docs/datastore.md](docs/datastore.md)). Like the S3 one, each bundles no client library and takes your own configured
  client:
  - `@airprompter/datastore-azure-blob` → `azureBlobKvStore({ containerClient })`, and `airprompter-datastore-azure-blob`
    → `azure_blob_kv_store(container_client=)`. The version is the blob's ETag; writes use `If-None-Match: *` and
    `If-Match`.
  - `@airprompter/datastore-gcs` → `gcsKvStore({ bucket })`, and `airprompter-datastore-gcs` → `gcs_kv_store(bucket=)`.
    The version is the object's generation; writes use `ifGenerationMatch`.
- Object names match across the two languages, so a Python puller and a TypeScript runtime share a container or a
  bucket. A container that does not exist is an error, never an empty store; so is a
  bucket, as far as Cloud Storage's answer says so (it gives a missing bucket and a missing object the same status, so
  the adapter goes by the message).
- Checked with `checkKvStore` / `check_kv_store` through the real client libraries, in both languages and in CI: Azure
  Blob against the Azurite emulator, Cloud Storage against Google's storage-testbench. Neither has been run against
  the live service.
- The Python Cloud Storage adapter refuses a value over 8 MiB, where its client library would switch to a resumable
  upload.
- One release now publishes seven npm packages and seven PyPI distributions. The two new names on each registry need
  setting up before the first tag that includes them (the steps are at the top of `.github/workflows/release.yml`).

### LangChain: `ownPrompt` / `own_prompt` refuses a plain message object

- **LangChain `ownPrompt` / `own_prompt` refuses a plain message object.** `{ role: "system", content: "…" }` was read as a
  map of agents named `role` and `content`, so the option did nothing and nothing was logged. It now fails at
  `airprompter(...)` with a `TypeError`: pass the string or the `SystemMessage`. A text block (`{ type: "text", text }`) is
  refused too, and in TypeScript a spread copy of a `SystemMessage`. A map of agents works as before, whatever their names.
  The option's doc comment now says the prompt must be one text block.

### Zapier and n8n move to SDK 0.4.9

- **`@airprompter/zapier` and `n8n-nodes-airprompter` pin `@airprompter/agent-sdk` 0.4.9** (was 0.4.8), exactly, from npm.
  No app code change: both typecheck and pass their tests and framework fixtures, where only the SDK version they name
  changes.
- **`n8n-nodes-airprompter` is 0.2.1** ([its changelog](integrations/n8n/CHANGELOG.md)). It replaces 0.2.0, which was
  tagged but never reached npm. The Zapier app keeps 0.1.0, which is private.

## 0.4.9 — 2026-12-21 (protocol 0.4.8)

Fixes lost telemetry, and adds the LangChain `ownPrompt` / `own_prompt` option. It still speaks protocol 0.4.8, so 0.4.8
and 0.4.9 hosts read the same releases and the same stores, and can run side by side.

**Who should upgrade:** every 0.4.8 host, first those that write a spool folder (the default outside serverless). Until a host is upgraded it can replace one telemetry segment with the next one
of the same minute (› Fixed, below); runs lost that way cannot be recovered. No code change is needed, unless you wire
`DirectorySink` and `SpoolUploader` yourself.

The five npm packages, the five Python distributions and the CLI are 0.4.9, in lockstep. The CLI's only
change is the uploader fix below, for `airprompter daemon`.
Install it pinned:
`npm install --save-exact @airprompter/agent-sdk@0.4.9`, `pip install "airprompter-agent==0.4.9"`. The older PyPI
releases, 0.5.0 included, were yanked on 2026-12-21.

### Fixed: telemetry lost when two segments closed in one minute (TypeScript and Python)

- **A segment no longer reuses the name of one already sent.** The writer looked for a free name in the spool folder only,
  and a sent segment is deleted from it. So a second segment closed in the same minute took the first one's name, which is
  also its object key, and replaced it in AirPrompter's bucket. Runs in the first were missing from Metrics unless they had
  already been read, and nothing was logged. Most likely at `stop()` within a minute of an upload. The writer now remembers
  the names it used, across a change of spool folder and a clock that steps back.
- **The uploader's own `dropped` rows** (spool over budget) take their names from the same memory in an agent's process, so
  neither replaces the other. If you wire `DirectorySink` and `SpoolUploader` yourself under one instance id, pass the
  sink's names on: `segmentNames: sink.segmentNames` (`segment_names=sink.segment_names`), a new option (type
  `SegmentNames`).
- **A serverless flush** no longer reuses a name when the clock steps back into a minute it already flushed.
- No row or wire change. Runs already replaced cannot be recovered.

### LangChain: `ownPrompt` / `own_prompt` keeps what middleware before it adds to the system message

- **By default nothing changes:** the approved text replaces the whole system message the LangChain middleware receives,
  including what a middleware listed before it added. In LangSmith Managed Agents (managed-deepagents 0.11.0) that drops
  the Slack file-transfer block, which tells the model to treat file contents as data, not instructions.
- **With `airprompter(ap, { slots, ownPrompt })` (Python `own_prompt=`) only your own prompt is replaced.** Everything
  around it reaches the model as received. Pass the whole prompt you give the agent: the `systemPrompt` string or
  `SystemMessage` given to `createAgent`, or in Managed Agents the text of `instructions.md`, which stays deployed.
- **Only the approved text is reviewed in AirPrompter.** Text kept around it is not, your own included.
- **The prompt must appear exactly once, inside one text block.** Otherwise the whole message is replaced, as without the
  option, and the new `adapter_own_prompt_not_found` event is logged once per slot and reason, with `reason` `blank`,
  `not_found` or `ambiguous`. A `SystemMessage` with several text blocks is never matched; give the prompt as one block.
- **Several agents on one middleware** take a map keyed like `slots`; an agent the map does not name is as unset. A value
  that is not text fails at construction.
- The block the prompt sat in keeps its own fields (`cache_control`), and the message handed on is built fresh, with no
  copy of the `ownPrompt` text.
- For adapter authors, TypeScript's `frameworks/contract` (outside the stability promise) also exports `swapOwnPrompt` and its
  `OwnPromptMiss` type.

### Zapier and n8n move to SDK 0.4.8

- **`@airprompter/zapier` and `n8n-nodes-airprompter` pin `@airprompter/agent-sdk` 0.4.8** (was 1.0.0-rc.6), exactly,
  from npm. rc.6 spoke protocol 4.5.0, the retired numbering, so it refuses (`protocol_unsupported`) every release
  from a deployment that serves the 0.4 protocol line, as AirPrompter's hosted production now does; on 0.4.8 both read protocol 0.4 releases. No code change was needed: both typecheck and pass their tests on 0.4.8.
- **Nothing is held:** `HELD_PINS` in `conformance/frameworks/heldPins.mjs` is empty, so the conformance harness runs
  the ten Zapier and n8n fixtures again (they name SDK 0.4.8 in `packages`, and pass unchanged), Zapier's
  registry tests run, and `heldPins.mjs --refuse` passes for both. The mechanism stays for the next line (0.7);
  `heldPin` takes `pins` and `until` options so its test checks it with a map of its own.
- **`n8n-nodes-airprompter` 0.2.0** ([its changelog](integrations/n8n/CHANGELOG.md)), tagged
  `n8n/v0.2.0` but never published; 0.2.1 replaced it on npm on 2026-12-21 (› 0.4.10). 0.1.0 cannot
  read 0.4 releases. The Zapier app keeps 0.1.0.

### Zapier: connection checks and zapier-platform-core 19.4.0

- **The API base URL is limited to AirPrompter's two APIs:** an https origin on `api.airprompter.com` or
  `api.airprompter.dev`, on the default port, with no path, query or credentials. Anything else is refused before the
  Update key is sent (Zapier check D026).
- **http on localhost only with `AIRPROMPTER_ZAPIER_LOCAL_REGISTRY=1`** in a developer's own shell (`zapier invoke`, the
  tests, an `airprompter dev` registry). A connection's user cannot set it; before, any loopback http URL was accepted.
- **The signing root is chosen by the API host, not the environment:** `api.airprompter.com` verifies against the prod
  root and `api.airprompter.dev` against the dev root, whatever the environment slug (AIR-2695). Before, the dev API
  with environment `prod` picked the prod root, and a slug named `staging` picked a root that has no pin.
- **A Root key is refused on AirPrompter's hosted APIs** ("Root key must be left empty"), before any request, so whoever
  edits the connection cannot make the app trust another root. It is honoured only with
  `AIRPROMPTER_ZAPIER_LOCAL_REGISTRY=1` in the app's own process (a local development registry; the conformance
  harness's Zapier driver sets it for its run).
- **Every connection field's help links to the public docs** (`/docs/integrations`, `/docs/integrations/typescript#the-root`;
  Zapier check D002).
- **`zapier-platform-core` 19.4.0** (was 19.3.0; check D027), and `zapier-platform-cli` 19.4.0 in the `validate` and
  `push` scripts and `examples/zapier`; the Zapier fixtures' `frameworkVersion` follows. The app keeps 0.1.0.

## 0.4.8 — 2026-12-07 (protocol 0.4.8)

The first release under the beta numbering (› Numbering, above): it supersedes 1.0.0-rc.8, and speaks protocol 0.4.8 (`PROTOCOL_VERSION`; protocol changelog › 0.4.8), the release proposed as 4.8.0. 1.0.0-rc.8 spoke 4.6.0, now read 0.4.6. `rubric_slots` and the sealed judge, added during this cycle, were withdrawn before release (AIR-2687): judge with a criteria list or `"prompt"`.

### Beta renumber: 0.4.8, and readers of the protocol's 0.4 line only

- **The 0.4 promise starts at 0.4.8.** 0.4.0 and 0.4.1 (October 2026) predate it and are superseded; a `^0.4.0` or `~=0.4.0` range jumps from them to 0.4.8, which is breaking. Pin 0.4.8 exactly.
- **Every package is 0.4.8**: the five npm packages, the five Python distributions and the CLI, in lockstep, published to npm's `latest` and to PyPI. PyPI's default stays 0.5.0 until the older releases are yanked (CONTRIBUTING.md › Releasing), so install it pinned: `npm install --save-exact @airprompter/agent-sdk@0.4.8`, `pip install "airprompter-agent==0.4.8"`. The satellites pin the SDK exactly while the version is 0.x (`version-lockstep` on both sides, which also refuses a burned number in every mode and checks that README.md's status line names the protocol in `protocol/VERSION`; CI now runs the npm side's check too), and the Python classifier is `Development Status :: 4 - Beta`. [`docs/stability.md`](docs/stability.md) states the 0.x promise: `0.MINOR` is the breaking line, and a patch adds or fixes.
- **Breaking: a host reads protocol 0.4.x only**, with no compatibility path (owner, 2026-12-07). `verifyManifest` / `verify_manifest` refuse every 4.x release, and 0.3.x and 0.5.x, `protocol_unsupported`; any 0.4.x loads. A release sealed under the retired 4.x numbering is resealed (AirPrompter re-seals each environment's release after the cut); an rc.* host refuses every 0.4 release. `SUPPORTED_PROTOCOL_MAJORS` is now `SUPPORTED_PROTOCOL_LINES` (`{"0.4"}`, derived from `PROTOCOL_VERSION`) in both SDKs (Python `airprompter_agent.core.protocol`; TypeScript `core/protocol/trust.ts`, beside `protocolLine`), none of them on a promised specifier. A release refused at the line check logs `protocol` and `reads` beside the reason (`sync_refused`, `vendored_bundle_refused`, `applied_bundle_refused`, `datastore_refused`, `datastore_rollback_refused`) and a message by direction: an older 0.x line asks you to promote it again in AirPrompter, a newer line (or a major of 5 or more) to upgrade the SDK, and a major of 1 to 4 (the retired numbering, or a future major) names both remedies; a malformed or missing protocol is never echoed and asks you to contact AirPrompter support. The sync loop's `onRefusal` / `on_refusal` takes that as an optional third argument, `detail` (additive: TypeScript passes it positionally; Python passes `detail=` by keyword only to a callback with a `detail` parameter or `**kwargs`, and calls any other with two), and Python's `sync_once` result carries `detail` as TypeScript's does.
- **`@airprompter/protocol-conformance` 0.2.0 certifies protocol 0.4** (0.1.0 checked the retired 4.x numbering); it keeps its own version.
- **Zapier and n8n move to 0.4.8 right after it is published.** Until then they pin `1.0.0-rc.6`, which reads only the retired numbering, so while each pin is exactly that string (`conformance/frameworks/heldPins.mjs`) the conformance harness holds their framework fixtures and Zapier's tests against the local registry ("held", with the reason, never a failure), and the n8n release job and Zapier's `npm run push` refuse. The bump (the integration's pin and its fixtures' `packages["@airprompter/agent-sdk"]`) ends the hold; a hold still standing once the SDK is past 0.4.8 fails.

**Who should upgrade, and by when:** upgrade every host to 0.4.8; an rc.* host takes no release sealed after the cut, disables included. Second, AirPrompter's production root expires on **2027-02-25**: a host that starts from a shared datastore or a vendored bundle (each Zapier and n8n step, each serverless or container host on an empty disk) needs 0.4.8 before then to keep serving its release (`airprompter status` shows `root days left`).

### Added

- **`rootExpiry` on `verifyManifest` / `VerifyManifestInput`, and the `RootExpiry` type** (`@airprompter/agent-sdk/core`, AIR-2673), additive: `"enforce"`, the default and the rule until now, or `"held"`, which reads the root's expiry and the signing key's window at the release's `issuedAt` (strict RFC 3339), for the release a host keeps. Python: `verify_manifest(root_expiry=...)`, and `Verdict.expired` (`True` when a root was kept past its own expiry). `SlotStore.acceptRoot(root, now?)` (`@airprompter/agent-sdk/sync`; Python `SlotStore.accept_root(root, now=None)`) now declines a lower root version or an expired root over a live one and returns whether it wrote; called as before, it reads the wall clock. Python's RFC 3339 reader now takes ASCII digits only, as TypeScript's does.

### Sealed segments (AIR-2694, protocol 0.4.8)

- **A release can carry the environment's segments, and every run is measured in them** (both SDKs). When the served release has a `segments` block, each slot's bucket per attribute (or that attribute's Unknown) is read from the same tags as its variant, and the ids ride `audienceIds` on the run reference and the window rows beside the observation ids (sorted, at most 8, segment ids kept first). Tag values and segment labels never leave the process. A release without a block behaves as before. Capability `segments` is listed on the heartbeat; no manifest requires it.
- **New public names**, additive. `@airprompter/agent-sdk/core`: the types `ManifestSegments` (`ManifestPayload.segments`) and `SegmentMembership` (`{ id, unknown }`), and `releaseDigest(slots, segments?)`: with the manifest's `segments` block the digest covers `{ segments, slots }`; without it, the digest is unchanged. `@airprompter/agent-sdk/runtime`: `ResolveOutcome.segments`, the slot's bucket per sealed attribute key as `SegmentMembership` (ids only), absent when nothing is measured (no block, or none of it readable); read a run's segment through the slot's resolved pin. Python: `release_digest(slots, segments=None)`, `release_digest_input(slots, segments=None)`, `ResolveOutcome.slot.segments` (`airprompter_agent.runtime`), and `SegmentMembership` in `airprompter_agent.core.protocol`.
- **A `segments` block never refuses a manifest** (`verifyManifest` / `verify_manifest`, `validAudienceManifest`): what a host cannot read, the whole block or one attribute, it does not measure, and it logs `segments_unreadable` `{ generation }` once per activation (protocol `audiences.md` › What a reader cannot read).
- **Python: a run whose reference carries an empty `audienceIds` list now writes `audienceIds: []` on its window row**, as TypeScript does; before, Python left the member out. A run carries `audienceIds` only when it was measured (a segment or an observation), so the empty list means measured and in no observed audience.
- The TypeScript CI kit's `FakeControlPlane.promote` takes `segments`.
- **Segment rules: a variant rule names its segment combination, and at most one rule matches** (both SDKs, owner answers 12-07). A rule may carry `segments`, the sorted `aud_` ids of the combination it serves (Enterprise AND EU); its `when` is the AND of those buckets. `resolveVariant` / `resolve_variant` now evaluates every rule: order means nothing, a rule this host cannot read matches nothing, and two or more matching rules (a writer's bug: AirPrompter refuses overlapping rules) serve the slot's own pin and log `variant_rules_overlap` `{ tag, generation }` once per distinct `{ tag, generation }` (a capped memory); no winner is picked. Before, the first matching rule won and an unreadable rule stopped the walk. `ResolvedVariant` gains `servedSegments?` (a frozen copy of the rule's `segments`) and `overlap` (Python: `served_segments`, a tuple, and `overlap`); `ResolveOutcome` / the run's pin gain `servedSegments` (Python: `AudienceReleaseSlot.served_segments`), the served rule's combination, absent for the slot's own pin. A reader checks a rule's `segments` for shape only (1–8 sorted unique `aud_` ids), never against the block: the ids are the block's buckets, never a retired or Unknown one, which the writer keeps. A rule's `segments` is in the release digest when present. A release whose rules carry `segments` lists the new capability `segment_rules` in `requiredCapabilities`, so a 0.4 reader without it refuses the release by that capability (its disables still standing), and AirPrompter can warn before a deploy reaches such a fleet. A host on an rc.* SDK refuses every 0.4 release before reading its directives, disables included: upgrade hosts first. A host on this SDK refuses a manifest whose rule carries `segments` without listing `segment_rules` (`protocol_unsupported`). `SUPPORTED_CAPABILITIES` and the heartbeat's `capabilities` gain `segment_rules`. **Serving changes for rules sealed before 0.4.8**: two rules a run both matches now serve the slot's own pin (before, the first in order), and a rule this host cannot read no longer stops the walk (a later matching rule is served); a release sealed with either must be resealed (none is expected).
- `ReleaseResolver` takes `onVariantRulesOverlap` (Python `on_variant_rules_overlap`), called with the tag when rules overlap; the facade logs from it.

### Branching your code by segment (AIR-2683, protocol 0.4.8)

- **The prompt handle says which segments it is in, and `bySegment` / `by_segment` picks a value** (both SDKs), for code that must branch on a segment (a tool, a model, a flow); a value that only goes into the prompt stays a variable. `servedSegments` / `served_segments` is the segment combination of the rule that served the slot, read from the slot's pin (a frozen copy: TS a frozen array, Python a tuple; empty when no segment rule served the slot: its own version, an overlap, a forced run, or a rule without `segments`), for logging which rule served. `segments` is the slot's sealed segment per attribute, Unknown included, sorted ids (empty with no block, a block none of which is readable, and on a forced run). `bySegment` never picks the prompt: the slot's segment rules do. `bySegment(values, { default })` / `by_segment(values, default=...)` takes keys that are canonical `aud_` ids joined by `&`, matched with AND (Enterprise AND EU): every key names the same attributes, so at most one matches, and order never matters. A key the code alone shows is wrong is refused with `segment_key_invalid`; a key the deploy made stale (a retired id, two ids of one attribute, keys naming different attributes) or naming an attribute's Unknown (`unknown_segment`: a run in Unknown always gets `default`) is set aside, never thrown; the call answers from the remaining keys, else `default`, and `by_segment_ignored` `{ tag, generation, keys, reasons }` is logged once per distinct generation, tag and keys (an `OnceLog`, capped as `variant_rules_overlap`'s is). All of it reads the slot's placed pin, never the tags again, and reading it places the prompt as `render` does (so a disabled slot refuses it as it refuses a render). A refusal is a `TypeError` whose `code` is `segment_key_invalid`; its message names the rule, never the key text (protocol `audiences.md` › Segments).
- Conformance: the harness section `by-segment` (operation `bySegment`) runs `protocol/vectors/segments.json` › `bySegment` against an adapter.

### Scenario repeats and whole-agent scenarios (AIR-2227, protocol 0.4.7)

- **A golden set can repeat each case up to five times** (`repeats`), in both SDKs and the CLI: a case passes only when every repeat passes (pass^k), so a lucky pass does not count, against the same `minPassBps` floor. A case stops at its first failed repeat. `GoldenReport`, `status().golden` and the `golden_set_run` / `golden_set_failed` log lines gain `repeats`; `goldenPass` stays one per case. Capability `scenario_repeats`.
- **A case can carry the user's message (`input`) and run the whole agent.** `GoldenInvocation` gains `input`, `versionId`, `repeat` and `run(fn)` (Python: `input`, `version_id`, `repeat`, `run(fn)`): `run` opens a run forced to the version under test, staged or active, so framework middleware placing the slot inside gets the candidate; it writes no run row. Build the agent with tool stand-ins: an `invoke` that runs real tools runs them for real. Capability `scenario_input`.
- **`testing(ap).run({ force: { [slot]: versionId } }, fn)`** from `@airprompter/agent-sdk/testing` (Python `airprompter_agent.testing`, with `arun` for async code) does the same in CI. A version neither the active nor the staged release pins for that slot throws `ForceVersionUnknownError` (`force_version_unknown`). No production entry point exports a way to force a version.
- **A forced run files nothing**, on any instance of the agent: every reference it hands out (the run's, a rendered prompt's, each workflow step's) carries a `{"forced": true}` body element past the fourth, so `feedback` and `reportRun` (Python `report_run`) refuse it wherever it is sent (`run_report_rejected` reason `forced_run`), and a judge given it returns its result without filing (`judged` with `notFiled: "forced_run"`). An rc.8 or older instance does not know the mark and would file it. Inside a forced run, `ap.workflow()` serves the release under test's steps (a staged candidate's too), and a resume (a framework's checkpoint) gets the forced run; outside one, a forced reference never resumes (`run_resume_refused`), and the adapter lookup does not find a forced run. A forced run's render or step observed outside the run (another thread, after it ended, or inside a production run, whose row it never joins), directly or through `ap.attribute` and an instrumented client, writes no run, check or error row (`observation_dropped`, reason `forced_run`); an attribution from a forced render carries `forced: true`, which `observe`, `checks` and a nested `attribute` honour. The LiteLLM callback never counts a forced run's reference.
- **`runGoldenSet` / `run_golden_set` now require the slot's `versionId`** (a manifest pin always has one): TypeScript by its type, Python with `ValueError`.
- **CLI:** `verify --golden --run <cmd>` runs the command once per case and repeat; the case's JSON on stdin gains `input` (when present), `versionId` and `repeat`, and `--json` reports `repeats`.

### Fixed

- **`stop()` no longer leaves a closed segment behind when an earlier upload failed or was retried** (AIR-2677), in both SDKs and the telemetry daemon. The cause, as reproduced in the SDKs: an upload that failed just before or during `stop()` (a lost answer, a 503) put the uploader in backoff, and the pass at `stop()` honoured that backoff and sent nothing; and a failed segment ended the pass, so the segments after it were not offered either. The segment `stop()` had just closed, and every other one, waited in the spool for a next start that a short-lived or ephemeral host never has. (QA's report on rc.4 matches this cause; it has not been confirmed against QA's own run.) In Python a slow upload in flight also held `stop()` past `stop_upload_timeout_ms`; in TypeScript a timer pass's request through a custom `uploadSink` was not aborted at the bound (the built-in sink's request already was). Now `stop()` drains the spool inside its bound: it waits for the pass in flight, lists the folder again, and offers every segment once whatever a failure's backoff. One failed segment no longer keeps the next one back; two failures in a row end the drain, and so does a hold or a hold's retry-after still running, so a short-lived host still honours the throttle. A re-sent segment lands on the same object key. What does not go stays beside its manifest for the next start, logged as `stop_upload_left` with the count (`docs/telemetry.md`). At the bound, TypeScript aborts the request in flight; Python returns at the bound and abandons the drain, which ships nothing after it and gives its last request only the time left. A request the bound cuts short counts as no failure. The built-in AirPrompter and OTLP sinks honour the bound (TypeScript's `OtlpExporter.export` gains an optional `{ signal }`, Python's `http_json_exporter` an optional `time_left`); a custom sink or exporter that ignores it is only no longer waited for. `airprompterd` drains the same way at SIGTERM, bounded at 2 s. In Python, a timer pass can no longer start after `stop()` has returned, and with `stop_upload_timeout_ms=0` (or upload off) `stop()` waits for a pass in flight before it closes the client, as TypeScript's does. `protocol/vectors/stop-upload.json` pins it (protocol changelog › Unreleased).
- **A host that loads its release from a shared datastore or a vendored bundle keeps serving it after the root document expires** (AIR-2673), in both SDKs: the case rc.8 left open, which includes every Zapier and n8n step (each starts a fresh host on the datastore). Before, a host with nothing in its own store kept no expired root from the bundle, so it verified the release against your pinned key alone, which names no signing key, and passed your own prompt and model through (`no_verified_release`). Now store.json, the datastore and the vendored bundle follow one rule: a root whose only failure is its own expiry is kept, over your pinned key or an older expired root but never over a live one, and the release in hand (a store's own slot, or the first release a host holding nothing loads) is verified with the root's expiry and its signing key's `notAfter` read **when it was issued** (its `issuedAt`, read as strict RFC 3339 in both SDKs; anything looser lifts nothing). A release issued at or after its root's expiry (`root_expired`) or its key's `notAfter` (`signing_key_expired`), signed by a key the root does not list, with a tampered payload, for another scope or without a required countersignature is still refused. A host that holds a release, active or staged, takes an update, a datastore rollback or an `airprompter apply` only under a live root (`root_expired`). A restart after the release's own signing key passed its `notAfter` now keeps serving it too (open in rc.8; a key removed from the root still strands it, still open). The disables in a refused manifest stand under an expired root only when issued before it expired, verified under the root the manifest carried when that root chains (never persisted). The store writes a root only at the same or a higher version, and never an expired root over a live one; `airprompter apply` checks a bundle's root against store.json's, as the runtime does at start. `BundleRelease.load` and `airprompter apply` on an empty host give a bundle the runtime's verdict. `airprompter verify <bundle>` gives an update's verdict (what a host that already holds a release would do) and, when that refuses only for expiry, adds `an empty host would hold it (N days of grace left)` or `an empty host would not hold it: past grace`; `verify <state-dir>` prints `root: expired root, held (N days of grace left)` or `expired root, past grace` once its root has expired; `--json` gains `root.held`. A key's `notBefore` is always read now, so one set after the release was issued strands nothing. The no-stranding vector pins it (`sdkSince: 0.4.8`). The hold is bounded at 60 days (› Changed).

### Security

- **A store load under an expired root checks the countersignature in full** (AIR-2673), in both SDKs. rc.8's relaxed re-check under an expired root dropped the countersign root: a release whose manifest requires a countersignature was refused at the next start (`countersign_missing`, stranded), and a host's own `requireCountersign` / `require_countersign` was not applied. Both now hold as they do under a live root.

### Changed

- **Every framework adapter takes `ap` first, then the object it wraps, then its options, in both SDKs.** **Breaking for the rc line**, with no alias:
  - `instrument(client, ap, { slot })` is now `instrument(ap, client, { slot })` (OpenAI, Anthropic); Python `instrument(client, ap, slot=...)` is now `instrument(ap, client, slot=...)` (openai, anthropic, LiteLLM's `instrument(ap, litellm, slot=...)`). Swap the first two arguments.
  - LangGraph (TypeScript): `airprompterChatModel(ap, { slots }, model)` is now `airprompterChatModel(ap, model, { slots })`, the order Python's `airprompter_chat_model(ap, model, slots=...)` already had. Move the chat model to the second argument.
  - The old order no longer type-checks, and at run time throws a `TypeError` naming the new order when the adapter is built (Python: when `instrument` is called), never at the first model call.
  - Option names did not change. They now follow one documented rule (CONTRIBUTING › Adding a framework adapter): `slot`, one slot name, when the framework gives the adapter no name to route by (`instrument`, `airprompterMiddleware`); `slots`, one slot or a map from agent, node or step name to slot, when it names the step (LangChain, LangGraph, Mastra, OpenAI Agents, Pydantic AI). `conformance/frameworks/adapter-signatures.json` pins every adapter's order and option in both languages, and both test suites check it. LangChain's `modelFor` is typed `ModelResolver<unknown>`, as every other adapter's is.
- **`ap.judge` takes a bare criteria list** (AIR-2687), in both SDKs: `ap.judge(runRef, output, ["Answers the question asked"], invoke)` (Python a list or tuple of strings) grades against 1 to 7 criteria of 1 to 300 UTF-16 code units each, not blank and without control or format characters, with the protection lens after them as `"prompt"` has; an empty or out-of-bounds list rejects (TypeScript) or raises (Python) `TypeError`. A `{ name, criteria }` rubric is graded exactly as given. `"prompt"` (and `rubricFromPrompt` / `rubric_from_prompt`) now cut a criterion at 300 UTF-16 code units in both SDKs, never splitting a character (Python counted code points). `{ name, criteria }` (`JudgeRubric`) still works. An unknown rubric name rejects (TypeScript) or raises (Python) `TypeError` before the model is asked. `"prompt"` inside a forced or golden run reads the version under test's `## Success criteria`; a forced run whose release under test is no longer held has no criteria (`judge_prompt_unavailable`), never the active release's. `"prompt"` grades each arm against its own prompt's criteria: to compare arms, or gate a rollout, pass one fixed list.
- **A host stops serving a release 60 days past its root's expiry, or its signing key's `notAfter`** (AIR-2673, owner decision; `HELD_ROOT_GRACE_DAYS`), in both SDKs. This tightens rc.8, whose hosts restarted on their own store.json kept serving under an expired root with no end. Exactly 60 days past either bound the release in hand still loads; a moment later it is refused (`root_expired`, `signing_key_expired`). A host that starts after that, from its store, the datastore or a vendored bundle, comes up with no verified release and passes your own prompt and model through; a host already running stops on its next tick (a sync pass, a datastore read, or a resident host's minute timer; an `on_invoke` host's sync on its next invocation), logs `release_past_grace` once, and passes through from then on. Either way `/healthz` says `grace_expired` (`root_expired` within the grace, so day 1 and day 61 differ). `place` answers `passthrough` with a new reason, `release_past_grace`, while the host holds that release (its own store, at a restart or running), and `no_verified_release` when a new host took nothing from the datastore or a bundle; `UnavailableReason`, `UNAVAILABLE_REASONS` (both SDKs) and `conformance/frameworks/vectors/placement-reasons.json` gain it (additive: the union is open to a minor). The release stays in the store and is still the one in hand: its own disables stand beneath any taken while it is dark. A renewed root serves it again on the next tick, whether it arrives in a sync or in a bundle or datastore row of any generation (the root is taken before the generation is compared, so the held generation republished with the renewed root renews a host, active or dark; the manifest's own generation and rollback rules are unchanged). The host tries the release again once each time its trusted root or its active slot changes; a refusal (a renewed root that no longer lists the release's key, say) keeps it dark, logged `release_reload_refused` once per distinct refusal. A staged release refused only for expiry is kept staged, not discarded. The disables already in force stand; disables waive the root's grace but not the key's, so a retired key cannot backdate disables more than 60 days past its own `notAfter`. **Migration:** an air-gapped host restarted more than 60 days past its root's expiry now goes dark. Renew the root, and get it to every host, before `expires` + 60 days (for AirPrompter's production root, 2027-02-25T20:19:21Z, about 2027-04-26; `docs/key-handling.md` › Rotation). Residual exposure: `issuedAt` is signed by the release's own key, so a key stolen before its root expired, or before its `notAfter`, can backdate a release that a host with nothing held accepts if it starts within those 60 days; after them it is refused.
- **`status().graceDaysLeft`** (Python `status().grace_days_left`, the last field of `AgentStatus`) (AIR-2673), additive: the days left in the 60-day grace of the release the host holds, the least of its root's `expires` and its signing key's `notAfter` + 60 days, counted up so the last day reads 1, negative once past, never positive while nothing is served (-1 at most), `null` / `None` while the host holds no release. `/healthz` gains the reason `grace_expired`, in place of `root_expired`, once that is negative. The expiry warnings are logged once each time a threshold is crossed, at start and again on a sync pass or timer tick, each with `daysLeft` and `graceDaysLeft`: `root_expiring_soon`, `root_past_expires`, and, new, `grace_ending_soon` (inside the grace's last 30 days) and `grace_expired`. A store slot past its grace is refused with `StoreError` code `root_expired` or `signing_key_expired` (new `StoreErrorCode` values), not `slot_corrupt`, so a local rollback or an unlock past the grace raises that code. `rootDaysLeft` now counts a root as expired from its `expires` itself (-1 there, not 0). Python's `airprompter_agent.core` exports `RootExpiry`. `airprompter apply` notes when the store keeps its own root over the update file's.
- **`SpoolUploader.drain()`** (AIR-2677), additive: the last pass before the process goes, `drain({ signal })` in TypeScript and `drain(deadline=…)` (a `time.monotonic()` instant) in Python. `runOnce` / `run_once` keep their meaning. `PassResult` gains `left` (the segments the pass left in the spool), and Python's `UploadSegment` gains `timeout` (the seconds left before a drain's deadline, the twin of TypeScript's `signal`). `SpoolUploader.stop({ signal })` in TypeScript aborts a pass in flight; `SpoolUploader.stop(wait=False)` in Python returns without waiting for one. All optional; the defaults keep the old behaviour.
- **`status().rootDaysLeft`** (Python `status().root_days_left`) (AIR-2673), additive: whole days until the root document the host trusts expires, negative once it has, `null` / `None` while it trusts only your pinned key. `airprompter status` prints it as `root days left` (`rootDaysLeft` in `--json`; `null` for a malformed `expires`). `/healthz` gains the reason `root_expired`, after `lease_expired`, while that root is past its expiry; the lease, the heartbeat and store.json are unchanged. The runtime logs `root_expiring_soon` once (`rootVersion`, `expires`, `daysLeft`) inside 30 days of that expiry, the window AirPrompter's own root check warns at, and `root_past_expires` once it has passed, with `graceDaysLeft` (above). The testing kit's `rootDocument` / `root_document` now defaults `expires` to 2099-12-31 (it was 2027-12-11). For third-party conformance runners that match no-stranding cases by name: two of rc.8's cases are renamed, as they now expect healthz `root_expired` beside `lease_expired` and carry `sdkSince: 0.4.8`. "…in this process: still serving, degraded lease_expired" ends "…degraded lease_expired and root_expired", and "an offline host restarted after its root expired: the store serves the release it verified (D39)" gains ", degraded lease_expired and root_expired". The open case "open: restart while the service is down after the release's signing key passed its notAfter…" is now met, as "restart while the service is down after the release's signing key passed its notAfter: the store serves the release it verified". The open case "open: a rotation retired the copy's signing key, both roots expired, and that key, stolen, re-signs the fleet's copy…" is replaced by two met cases on either side of the 60-day grace, and cases past the grace carry a new field, `pastGrace` (protocol changelog › Unreleased).
- **Opening a run no longer reads every open run** (AIR-2618), in both SDKs. The registry keeps open runs in the order of their last activity, and a run moves to the end when it is touched or a `withRun` scope enters it. The idle sweep at each `openRun` / `open_run` skips held runs and stops at the first live one, and at the cap the eviction takes the first run no scope holds. Before, at the 10,000 cap an open cost about 0.4 ms in TypeScript and 2.7 ms in Python. Now it costs a few microseconds whatever the number of idle or live runs. It still grows with the runs that are held in a scope and sit ahead of the first live run, about 2 µs per thousand in TypeScript and 70 µs per thousand in Python. Which runs end, and when, is unchanged as long as the clock only moves forward and, in Python, no two threads touch runs at the same moment. If either happens, the order of touches can differ from the order of last activity, with two effects. First, the sweep may end an idle run later than before, never earlier. The extra delay is at most the size of the step back, or the gap between the two threads' touches, not a whole timeout. Second, at the cap the eviction ends the first run no scope holds in touch order, and that run may still be live by its own last activity. The code before this change ended the run with the oldest last activity. Two orders change. One sweep now ends idle runs in last-activity order rather than open order, which shows in end callbacks and in the order of telemetry rows. At the cap, of runs last active in the same millisecond, the one whose activity came first goes, not the one opened first.

### Outside the published packages: a release opens the hosted service's pin pull request (AIR-2668)

- **`release.yml` gains a `prompt-haven-sync` job** after the npm publish, and the npm and pypi jobs now refuse to publish when this version's heading does not name exactly the protocol the built SDK speaks (`scripts/release-heading.mjs`; the hosted service reads it from there). The job waits, ten tries 30 seconds apart, until the registry serves the version and its channel's dist-tag (`next` for a prerelease) names it or a later one, reading the dist-tag rather than trusting it (registry lag left `next` on rc.6 after rc.7 went out). It then runs the hosted service's `protocol-sync.mjs --sdk-release <version>`, which records the pinned release and moves the pinned constants without re-vendoring the protocol, and opens a draft pull request from `sdk-sync/<version>` against the `PROMPT_HAVEN_SYNC_BASE` variable's branch (default `main`). It fails, naming the tag to vendor first, when the release speaks a protocol the service has not vendored; it never force-pushes, and when the branch exists it only opens the draft pull request from it if none is open. Without the `PROMPT_HAVEN_SYNC_TOKEN` secret it stays green with a notice.

## 1.0.0-rc.8 — 2026-12-01 (protocol 4.6.0)

The eighth release candidate. It ships one runtime fix, in both SDKs (AIR-2002, below).

**Who should upgrade, and by when:** upgrade every host that may be offline when it restarts (air-gapped, fed only by update files, or unable to reach AirPrompter) before **2027-02-25**, when AirPrompter's production root expires. `airprompter status` shows the date as `root expires`. On 1.0.0-rc.7 or earlier, such a host restarted after that date comes up with no verified release and passes your own prompt and model through, unchanged (`/healthz` reports `degraded`, reason `no_verified_release`). On rc.8, a host that restarts on its own state directory (`store.json`) keeps serving the release it last verified, and takes new releases once it receives the newer root. Not yet covered: a host that loads its release from a shared datastore or a vendored bundle, which includes every Zapier and n8n step; a fix follows before 2027-02-25 (AIR-2673). A host that stays connected and accepts the newer root before the date is not affected. Protocol unchanged (4.6.0): no wire, schema, capability or store-format change, so rc.8 and rc.7 read and write the same `store.json`, and a rollback to rc.7 needs no step (it brings the root-expiry stranding back). Python moves in lockstep (`1.0.0rc8`).

**The CLI's version moves with it (lockstep):** `cli/src` uses nothing changed here (it takes only `PROTOCOL_VERSION` from the SDK's entry module, not the start path the fix is in), and `cli/v1.0.0-rc.8` is tagged with the SDKs so the versions stay in step.

**Zapier and n8n** still pin `1.0.0-rc.6` (the rc.7 entry below); they move in a later release.

**Also on main since rc.7, outside the published packages:**
- **No-stranding conformance** (AIR-2002): `protocol/vectors/no-stranding.json` (34 cases, four `open`), a repository-only `no-stranding` harness section with a `serveAfter` operation, unit tests in both SDKs, and a cross-version test that runs the published 1.0.0-rc.6 and pins that it still strands on the root-expiry restart. The protocol changelog carries the vector under Unreleased; `protocol/VERSION` stays 4.6.0.
- **Fork compat tags** (AIR-2314): the release's `compat-tags` job tags the Python forks too (pins from `conformance/frameworks/pins.mjs py`), reads every fork back after `--apply`, and fails when a tag it owes is missing; until the owner adds `FORK_SYNC_TOKEN` it stays green with a `::warning` listing the tags still owed (`forks/README.md`).
- The `sdk` entry's size budget moves from 330000 to 331000 bytes for the fix.
- `sdk-typescript/README.md`: the format-3 note says again that an SDK or CLI of 1.0.0-rc.6 or older refuses such a store (the rc.7 version bump had changed it to rc.7, which reads format 3).

### Fixed

- **An offline host restarted after its root document expired keeps serving the release it verified** (AIR-2002), in both SDKs. Before, the SDK threw the expired stored root away at start and fell back to a root built from your pinned key, which names no signing key, so it loaded no release and passed the customer's own prompt and model through. Now it keeps an expired root whose signatures still check out, serves the release that root verified, and refuses new releases (`root_expired`) until a newer root arrives, as `protocol/trust-chain.md` › "Expiry degrades, it never bricks" says. The no-stranding vector pins it (`sdkSince: 1.0.0-rc.8`).

## 1.0.0-rc.7 — 2026-12-01 (protocol 4.6.0)

The seventh release candidate. Both SDKs move from protocol 4.5.0 to 4.6.0 (major unchanged, additive): a run row says how many of its runs left a sealed setting off (`settingsLeftOffRuns`), a disable the puller verified but could not carry reaches every host through the customer's datastore (`disables.json`), and the telemetry row schemas refuse a lone UTF-16 surrogate in `step`, `versionId`, `model` and `sdk` (the service already did, and the SDKs already wrote `other` for such a step). A refused or held-back release's Freeze now holds across a restart: store.json format 3 is read (AIR-2610) and written by default (`persistRefusedDisables`, AIR-2631), and a lift waits until its release is staged. New: Pydantic AI as an agent capability, in Python. Python moves in lockstep (`1.0.0rc7`).

**Store format 3 readers and writer ship together in this release** (owner waiver 2026-12-01, this release only and not a precedent): an SDK or `airprompter` CLI of 1.0.0-rc.6 or older refuses a store.json holding the record. Upgrade the CLI before or with the SDK, and roll the SDK back first (the `persistRefusedDisables` entry below says how).

**Changes to check when upgrading:**
- `AgentStartError.code` gains `datastore_unavailable`: an exhaustive TypeScript `switch` over it needs the new case (the datastore entry below).
- `onDirectives` / `on_directives` is called twice for a manifest that gets staged, first with `pending: true` (and `reduceOnly: true`) when its envelope verifies, then without options once it is staged: treat a `pending: true` call as disables-only (the AIR-2610 entry below).
- A lift now waits until its release is staged: a refused, held-back or unstaged release contributes its disables only (the AIR-2610 entry below).
- `persistRefusedDisables` / `persist_refused_disables` is on by default, so a host's store.json can become format 3, which 1.0.0-rc.6 and older refuse (the AIR-2631 entry below).

**The CLI moves with it (`cli/v1.0.0-rc.7`):** it reads store.json format 3, and `airprompter status` shows a kept Freeze (`keptFreeze`).

**Zapier and n8n** pin `1.0.0-rc.6` in this release (their entries below); they move to rc.7 in a later release. They keep their release in their own datastore (a `KvStore` over Zapier's cache, n8n's user folder or workflow static data), not store.json, so format 3 does not affect them; until they move, they do not report `settingsLeftOffRuns` and do not read `disables.json`.

### A held-back or expired bundle still delivers its Freeze; a failed stage no longer loses a staged one (AIR-2610 follow-ups)
- **`applyBundle` / `apply_bundle`, a vendored bundle and a datastore row** that this host holds back (a fleet or local rollback) or refuses as past its `notAfter` now contribute their disables, never a lift, when the manifest's envelope verifies against this host's trusted root, as a sync pass already did (`protocol/trust-chain.md` rule 6). Before, both returned before any check, so a Freeze carried only in such a bundle never reached the host. A manifest that does not verify contributes nothing.
- **A stage that fails part-way** (`store.stage` clears the staged slot's payloads first) no longer loses the staged release's Freeze at restart: when the staged slot cannot load, the disables of the manifest left in it stand as a refused release's would, if its envelope verifies, and the slot is discarded as before; they last past the next restart only through the `persistRefusedDisables` record. The slot's `manifest.json` is now replaced atomically, so it is the old signed manifest or the new one, never half, and a failed atomic write removes its temp file. The envelope is checked against the host's trusted root, or a newer root in the bundle that root chain-verifies; the bundle never vouches for itself. New log events: `refused_disables_unverified` (with the reason) and `refused_disables_unusable`.

### A run row says how many of its runs left a sealed setting off (AIR-2576)
- **`settingsLeftOffRuns` on window rows** (protocol 4.6.0). Both SDKs count, per row, the runs that made a model call without a sealed setting its release carries, so the platform can flag rows measured at other settings, or leave them out of a comparison (an agent on an older client, or one that sends an API version that refuses sampling). It counts every such run; the `adapter_inference_unsupported` log stays once per slot, model and settings. Written only above 0: a row where nothing was left off is unchanged. A service before 4.6.0 strips the field and keeps the row.
- **Set at every adapter that leaves a setting off**: the direct `openai`, `anthropic` and LiteLLM `instrument` clients (in a slot and in `ap.attribute`), Vercel AI SDK, Mastra, OpenAI Agents and LangGraph's structured output in TypeScript; OpenAI Agents, Pydantic AI and LangGraph's structured output in Python.
- **LiteLLM, placing calls yourself (AIR-2648):** to have a left-off setting counted, pass `placed = run.place(slot)` to both `litellm_params(placed)` and `litellm_metadata((run, placed))`; outside a run, `litellm_params(rendered)` with `litellm_metadata(rendered)`. `(run, slot)` counts only on the SDK's own run session, not on a `RunSession` of your own; a prompt or workflow step rendered inside the run counts from what its metadata carries. The mark `litellm_metadata` adds is unsigned, so the callback honours it only where the signed run reference names a Claude model, and a call LiteLLM sent with both `temperature` and `top_p` is never counted (when LiteLLM does not say what it sent, the placement or the mark decides). A `RunSession` or runtime of your own is handed `settings_left_off` by the LiteLLM callback too, only when it is set (the `RunSession` protocol's `record_model_call` now lists it).
- **New optional members** for an adapter of your own: `ModelCallRecord.settingsLeftOff`, `MeasureOptions.settingsLeftOff`, `ObserveOptions.settingsLeftOff`, `Observation.settingsLeftOff`, `RunTotals.settingsLeftOff`, `WindowRow.settingsLeftOffRuns`; Python `record_model_call(..., settings_left_off=)`, `begin_measure` / `measure_call` / `measure_call_async(..., settings_left_off=)`, `ap.observe` / `observe_async(..., settings_left_off=)`, `Observation.settings_left_off`, `RunTotals.settings_left_off`. A `RunSession` of your own is handed the keyword only when it is set.

### `persistRefusedDisables` is on by default (AIR-2631, store.json format 3 writer)
- **`persistRefusedDisables` / `persist_refused_disables` now defaults to on** (owner ruling 2026-11-30, "save and re-check at boot"), in both SDKs. With no option set, the disables of a verified release this host has not activated are kept in `store.json` (format 3) and re-verified against the trusted root at start, so a Freeze from a refused or held-back release, or from the datastore's `disables.json`, survives a restart during an outage. `false` writes no new record, and clears a kept one only when a newer release replaces it (that release's disables stand in memory); the same refused release seen again on a later pass leaves the record alone, and a kept record is honoured at start whatever the option.
- **Migration:** nothing to do. A store is rewritten as format 3 only while it holds the record, and as format 2 again once a release at or above the record's generation activates.
- **Rollback to 1.0.0-rc.6 or older** (readers of formats 1 and 2 only): an SDK **or the `airprompter` CLI** of 1.0.0-rc.6 or older refuses a `store.json` in format 3 with `store_newer`: the runtime does not start, and the CLI's `status`, `apply`, `unlock`, `rollback` and `policy set` refuse the store. That fails closed because the record is a standing Freeze. Only hosts whose store is format 3 are affected (`jq .version store.json`). Roll back once the store is format 2 again (the release carrying the disable activated), or, with every process on the host that uses the store stopped, edit `store.json` by hand: remove `refusedDisables` and set `"version": 2` (rc.6 refuses on the version alone), then start the older release; this drops that Freeze on purpose. Setting the option to `false` before a rollback stops new records but does not clear a kept one (unless a newer refused release replaces it). `airprompter status` (1.0.0-rc.7) shows a kept Freeze as `keptFreeze` (its generation and `recordedAt`).
- **Upgrade order:** upgrade the `airprompter` CLI to 1.0.0-rc.7 before or with the SDK; when rolling back, roll the SDK back first and the CLI last.
- **Readers and writers ship in the same release here** (the format-3 readers below, AIR-2610, ship in this release too), which waives the readers-first rule of `protocol/store-format.md` for this one release (owner approved 2026-12-01: both ship in 1.0.0-rc.7). The waiver is for rc.7 only and is not a precedent: a later format bump goes back to readers first (`protocol/store-format.md`, rule 2).

### A disable reaches every host through the customer's datastore (AIR-2632)
- **`disables.json` in the release datastore** (protocol 4.6.0; datastore format 1). When `pullToDatastore` / `pull_to_datastore` verifies a release's envelope but cannot carry it (a payload missing or refused), it writes the signed manifest to `disables.json` when the manifest has a `disable`, forward only; the result says `disablesShared` / `disables_shared`. `pullBundle` / `pull_bundle` refusals after the envelope verified carry the manifest (`verifiedManifest` / `verified_manifest`). The record carries the refusal as `reason`.
- **`ReleaseDatastore` gains optional `disables` and `putDisables` / `put_disables`** (true when the call wrote the record); `KvReleaseDatastore` implements both, so the Postgres, Redis and S3 adapters carry the record with no change. New type `DisablesRecord`. `HydrationPlan` gains `disables` and `disablesUnreadable` / `disables_unreadable`.
- **A hydrating runtime re-verifies the record against its own pinned root and scope** and applies its disables only, above the generation it has staged or activated; with `persistRefusedDisables` they are kept in `store.json` too. Logged: `datastore_disables_applied`, `datastore_disables_rejected`, `datastore_disables_unreadable`, `datastore_disables_unusable`. A shared disable survives a restart during an outage of both the datastore and the control plane through `persistRefusedDisables` (on by default, AIR-2631).
- **A datastore that cannot be read is read again** (5 s doubling to 5 min) (or its `disables.json` cannot) when `pollSeconds` / `poll_seconds` is not set, with ±20 % jitter; the host keeps serving the last verified release with `datastore.lastOutcome` `"unavailable"`. **`datastore.requireAtBoot` / `require_at_boot`** (opt-in, default off) makes `start()` throw `AgentStartError("datastore_unavailable")` when the first read fails, `disables.json` included. **Shape change:** `AgentStartError.code` gains `datastore_unavailable`; an exhaustive switch over it needs the new case. Known gap: a fresh host with an empty disk during an outage of both the datastore and the control plane has nothing that tells it about a shared disable.

### Pydantic AI: AirPrompter as an agent capability (AIR-2236)
- **New `airprompter_agent.frameworks.pydantic_ai`** (extra `[pydantic-ai]`, `pydantic-ai-slim>=2.65,<3`): `Agent(..., capabilities=[AirPrompter(ap, slots=..., input=..., model_for=...)])`. Each `agent.run` (`run_sync`, `run_stream`, `run_stream_events`, `iter`) is one run on the slot's approved instructions, model and sealed settings, however many model and tool calls it makes; an agent run from a tool, or inside `ap.run`, joins that run. The approved text replaces the agent's literal and function instructions, run instructions and `system_prompt`; toolset and capability instructions with an id stay. A `ModelFallback` candidate gets the caller's own request, unmeasured. A tool that raises `ModelRetry` counts as a failed call. The run reference rides on each response's `metadata` (`airprompter_run_ref`); a run that ends on deferred tools is parked and continued by the run whose history ends in that response. A sealed setting the model will not send is logged as left off (`adapter_inference_unsupported`, AIR-2567). Durable execution is not supported: the caller's prompt runs and `durable_execution_unsupported` is logged once. No OpenTelemetry. Outside the 1.0 promise for now (`docs/stability.md`).
- **Conformance:** `conformance/frameworks/fixtures/pydantic-ai/`, 17 fixtures over every kind the framework owes, recorded from `pydantic-ai-slim` 2.65.0 (`FRAMEWORK_PACKAGES` names `pydantic-ai-slim`), and the Python driver `drivers/pydantic_ai.py`. **Example:** `examples/pydantic-ai-python/`, run by the `examples` job.

### The synthetic pinned root names this SDK's protocol (AIR-2607)
- **`trustedRootFromPinnedKey` / `trusted_root_from_pinned_key` return `signed.protocol` set to the protocol the SDK speaks** (`PROTOCOL_VERSION`), not `"0.0.0"`. No verification rule reads it, and the document is never stored. Protocol hygiene in protocol 4.6.0 rides along (protocol changelog › 4.6.0): telemetry row schemas refuse unpaired UTF-16 surrogates in `step`, `versionId`, `model` and `sdk`, and `manifest-verify.json` seals real arm digests.

### A staged release's disables hold across a restart, a later refusal and an older activation (AIR-2610)
Owner ruling a1 is unchanged (a lift lands once its release is staged). Four fail-open gaps close, in both SDKs:
- **At start, a release left staged has its directives taken** before any sync, whatever `persistRefusedDisables` says: a staged Freeze survives an offline restart. A kept refused-disables record at or below the staged generation is superseded and cleared.
- **A refused generation builds on the release staged above the active one** when there is one, not only on the active one, so it cannot drop a staged Freeze.
- **An older release activated under a newer generation that was never staged keeps its own disables** (`applyBundle`, a datastore row): its directives join that generation's disables, and nothing of the refused generation is lifted.
- **A datastore rollback that discards a staged release** discards its directives too (a signed operator act; the same as after a restart), and the target's own directives stand with a newer refused generation's disables on top. Before, the discarded release's directives, lifts included, stayed in force over the target.
- `protocol/trust-chain.md` rule 6, `store-format.md` and `capabilities.md` say which release's disables a host keeps. `persistRefusedDisables` on by default is AIR-2631, above.

### A lift waits for its release to be staged, and refused disables can survive a restart (AIR-2610, store.json format 3)
- **A lift takes effect only once its release is staged** (owner ruling 2026-11-30, both SDKs, sync and bundle paths alike). A verified manifest contributes its `disable` directives at once; every other directive, a lift included, waits until its release is staged in the store. A release refused (a capability, a payload missing or not matching, a required model, the store refusing the stage), held back, or not yet staged contributes disables only, never a lift; the next pass that stages it applies the lift. The last verified release keeps serving throughout. **Behaviour change:** before, a sync pass and `applyBundle` / `apply_bundle` took every directive of a verified envelope before the stage, so a lift landed from a release the host never staged. `protocol/trust-chain.md` › rule 6.
- **`persistRefusedDisables` / `persist_refused_disables`** (start option; on by default, AIR-2631 above): the disables of a verified release this host has not activated are kept in `store.json` as the signed manifest, and at start the record is re-verified against the trusted root before they apply again. A record that does not verify (tampered, another agent's, unreadable) is dropped and logged as `refused_disables_rejected` with its reason; the release in hand keeps serving. Also logged: `refused_disables_restored`, `refused_disables_superseded`, `refused_disables_unsaved` (a store that cannot be written never stops a disable in memory).
- **store.json format 3** (`protocol/store-format.md`): adds `refusedDisables`. Every reader in this release (both SDKs, and the CLI through the TypeScript SDK's store) opens formats 1, 2 and 3 and refuses 4 with `store_newer`. A writer writes format 3 only while the file holds the record and format 2 otherwise, so a rolled-back reader still opens every store without one. A reader honours (and clears, once superseded) a record a newer writer left. `STORE_FORMAT_VERSION` is 3 and `STORE_FORMATS_READ` is `{1, 2, 3}`; the `store_newer` message lists the formats as `1, 2, 3`.
- **`onDirectives` (sync loop, `/sync`)** is called twice for a manifest that gets staged: with `{ reduceOnly: true, pending: true, manifest }` when its envelope verifies, and without options once it is staged. Python's `on_directives` takes the same keywords. A caller that honoured `reduceOnly` already gets disables-only for an unstaged release.
- Size budget for `.` 297 000 → 307 000 bytes; `agent.ts` and `agent.py` line pins move with the change.

### `HOSTED_ROOTS` and `hostedEnvironmentOfRoot` are back in `@airprompter/agent-sdk/core` (AIR-2630)
- **`HOSTED_ROOTS` and `hostedEnvironmentOfRoot` are exported from `/core` again**, as in rc.5 and as the TypeScript README says. rc.6's curated `/core` entry (AIR-2313) left them out by mistake, so `import { HOSTED_ROOTS } from "@airprompter/agent-sdk/core"` failed and only the Steps subpath, which is outside the 1.0 promise, had them. Python's `airprompter_agent.core` exported `HOSTED_ROOTS` and `hosted_environment_of_root` but kept them outside `__all__`, though its README names `HOSTED_ROOTS` there; both are now in `__all__`, so the two SDKs promise the same names. `test/publicSurface.test.ts` and `tests/test_package_shape.py` pin them, and the TypeScript README test imports `HOSTED_ROOTS` from the promised entry, not the layer's barrel.

### Zapier: the app moves to SDK 1.0.0-rc.6 and gains Rate Run (AIR-2392, AIR-2318)
- **`@airprompter/zapier` pins `@airprompter/agent-sdk` 1.0.0-rc.6** (was rc.5), from npm. It already needed Node.js 22 or later.
- **Get Prompt with a required variable left empty writes no run row** (AIR-2559, from the Steps core). It still fails the step, now with "Slot <slot> needs the required variable <name>." `test/zapier.test.ts` checks that nothing reaches the bucket, and fails on rc.5.
- **A root that does not verify is refused, not retryable** (AIR-2565): the step stops with an app error (`refused`) instead of a `ThrottledError` Zapier would retry.
- **New Rate Run action** (`rate_run`): a thumbs up or down for a run Report Run already counted, with the same Run Reference and a required Up or Down. It files a feedback-only row on the run's minute with no second count; a forged reference and a missing thumbs are refused. Get Prompt's typed variable fields (protocol 4.5.0) take effect with this pin.
- **Conformance:** the Zapier fixtures are re-recorded on rc.6 (`passthrough-reasons-ts.json`'s `rows` are `[]`; `root-pin-prod-ts.json`'s `AppError refused`), and `zapier/feedback-rate-run-ts.json` drives Rate Run through the app (`drivers/zapier.mjs` gains `rateRun`). Not pushed to Zapier.

### n8n: the node moves to SDK 1.0.0-rc.6 and gains Rate Run (AIR-2393, AIR-2318)
- **`n8n-nodes-airprompter` pins `@airprompter/agent-sdk` 1.0.0-rc.6** (was rc.5), from npm, and needs Node.js 22 or later, as the SDK does.
- **Get Prompt with a required variable left empty writes no run row** (AIR-2559, from the Steps core). It still fails the step, now with "Slot <slot> needs the required variable <name>." `test/n8n/nodes.test.ts` checks that nothing reaches the bucket, and fails on rc.5.
- **A root that does not verify is refused, not retryable** (AIR-2565): the node error no longer says AirPrompter could not be reached.
- **New Rate Run operation:** a thumbs up or down for a run Report Run already counted, with the same Run Reference. It files a feedback-only row on the run's minute with no second count; a forged reference and a missing thumbs are refused. The node's typed Variables fields (protocol 4.5.0) take effect with this pin.
- **Conformance:** the n8n fixtures are re-recorded on rc.6 (`passthrough-reasons-ts.json`'s `rows` are `[]`; `root-pin-prod-ts.json`'s refusal), and `n8n/feedback-rate-run-ts.json` drives Rate Run through the node (`drivers/n8n.mjs` gains `rateRun`).

### n8n: on npm, released from GitHub Actions
- **`n8n-nodes-airprompter` 0.1.0 is on npm** ([npmjs.com](https://www.npmjs.com/package/n8n-nodes-airprompter)), published by hand on 2026-11-30 so npm could take its trusted publisher. Install it from n8n's **Settings › Community Nodes › Install**; the READMEs no longer say it is unpublished.
- **`release.yml` gains an `n8n` job** on tags `n8n/vX.Y.Z`: CI's gates, the tag against `package.json`, an entry in the new `integrations/n8n/CHANGELOG.md`, an SBOM, `npm publish --provenance --access public` by trusted publishing (no environment; `next` for a prerelease, `latest` otherwise, a version already on npm skipped) and a GitHub release. `tag-release.yml` accepts and dispatches `n8n/` tags. Steps: [integrations/n8n/README.md › Releasing](integrations/n8n/README.md#releasing).

## 1.0.0-rc.6 — 2026-11-30 (protocol 4.5.0)

The sixth release candidate. Both SDKs move from protocol 4.0.0 to 4.5.0 (major unchanged): a row says how many of its runs were measured (`callsReportedRuns`, 4.1.0), a rollout waits at each step until AirPrompter clears it (rollout holds and `autoAdvance`, 4.2.0), a refused root document is its own heartbeat field (`rootRefusal`, 4.3.0) instead of a refused release, signed per-slot variant rules by segment tags (4.4.0), and typed slot variables (4.5.0). New framework adapters: the OpenAI Agents SDK with handoffs (`RunSession.hold()`), LangGraph, Mastra, and LangChain middleware in Python. LiteLLM calls are placed and measured inside `ap.run` at call time. The 1.0 promise is written down (curated layer subpaths, [docs/stability.md](docs/stability.md)), and the Python SDK's HTTP client is its own `Transport` seam. Python moves in lockstep (`1.0.0rc6`).

**Breaking for the rc line:** a run is rated thumbs up or down only (`RunRating`): the 1-to-5 `rating` signal leaves the feedback catalogue in both SDKs and the Steps core, and is refused as `unknown_signal`. Names removed from the layer subpaths, an `httpx.BaseTransport` passed as `transport=`, and `RunTotals`' new required `callsReported` are listed under their entries below.

**The CLI moves with it (`cli/v1.0.0-rc.6`):** `airprompter dev` grants uploads, so Report Run works with no account (AIR-2626); `airprompter import-telemetry` sends a complete heartbeat (AIR-2609); `airprompter verify` reads stored slots as the runtime does; `airprompter dev` no longer misses a save; each release asset's `.sha256` names the bare file.

**Zapier and n8n** still pin `1.0.0-rc.5` in this release. Their Rate Run step, typed variables and the `refused` outcome for a root that does not verify arrive when they move past rc.5; until then their conformance fixtures record rc.5's behaviour.

### Rate a run with a thumbs up or down: `RunRating`, Rate run in the Steps core, and catalogue totals range-checked (AIR-2318, protocol 4.5.0)
- **A run is rated thumbs up or down only** (owner ruling 2026-11-30). **Breaking before 1.0:** `rating` (1 to 5 stars) leaves the feedback catalogue in both SDKs. `ap.feedback(runRef, { rating: 4 })` is now refused as `unknown_signal` and writes nothing; `custom: { rating }` is a reserved name. The Steps core's `ReportRunInput` loses `rating`, and the Zapier and n8n Report Run steps lose their Rating field.
- **Both SDKs, types:** `RunRating` (`{ thumbs?: "up" | "down" }`; Python a `TypedDict`) from the root and `/core`. `ap.feedback(runRef, signals)` takes `RunRating & { rating?: never } & Record<string, unknown>` (Python `RunRating | Mapping[str, Any]`), so TypeScript refuses `{ thumbs: "sideways" }` and `{ rating: 4 }` at compile time.
- **Steps core:** `client.rateRun({ runRef, thumbs })` files a thumbs for a run Report run already counted, with no second count: a late one lands in a feedback-only row on the run's own minute. Refuses a reference that does not verify, and a call with no thumbs (`invalid_input`). Zapier's and n8n's **Rate Run** step need this release: they pin `1.0.0-rc.5`.
- **Both SDKs' uploaders (protocol 4.5.0 reader rule):** a catalogue outcome whose totals its signal cannot reach (a boolean above `n`, `judgeScore` above 1, half a regeneration, …), and any `rating` outcome, is dropped alone and named in `stripped`; the row keeps its runs. `thumbs` above `n` now goes the same way: before, it refused the whole row and its runs. `outcomeTotalsFit` / `outcome_totals_fit` in `/core`.
- **Docs:** `docs/telemetry.md` › *Rate a run*: where each framework hands back the reference, keeping it server-side, the run-reference key across processes, and `stop()` on a short-lived process. Every `handoff` conformance fixture checks the thumbs reaches every slot with no count; the OpenAI Agents handoff fixtures file feedback too. `agent.ts` line pin → 2601, `agent.py` → 2730; size budgets: root 297,000, `/core` 336,000, `/telemetry` 194,000 bytes.

### `airprompter dev` takes uploads: Report Run works with no account (AIR-2626)
- **CLI:** the local registry answers every heartbeat with an upload grant to its own origin (every 10 s at most, the protocol's floor), and takes the presigned POST under the bucket's policy checks. Before, it answered no grant, so `ap.reportRun`, the flush at `stop()` and the n8n and Zapier **Report Run** steps failed against it (`heartbeat_failed`).
- Each uploaded segment is ingested as the hosted processor does: the key must be a segment under this registry's org, agent and target whose name carries the prefix's instance (else `upload_refused key_not_a_segment`); every line goes through the SDK's row reader (`inspectSegment`, held to `spool-rows.schema.json` by the conformance vectors), so unknown fields are stripped, a later writer's rows are skipped and counted, and a corrupt line, a row from another instance or a minute more than 10 minutes off the segment's is quarantined. The rows kept are written to `<dir>/.airprompter-dev/telemetry/<instanceId>/<segment>`, a segment with a quarantined line is copied whole to `telemetry/quarantine/`, and one line is logged per upload: `upload segment=… runs=1 inputTokens=812 outputTokens=96 file=…` (one JSON object with `--json`). The start-up facts add `telemetry`, the folder.
- The grant names the origin the client reached the registry by (its `Host` header), so n8n in Docker, calling it `host.docker.internal` against `--host 0.0.0.0`, posts its report there.
- **`examples/n8n/README.md`:** the no-account section no longer says to deactivate Report Run; it runs and the registry logs the report.
- The registry no longer keeps what a test plane records (requests, heartbeats, lapsed grants, uploaded objects) in memory, so a registry left running does not grow.
- **Examples CI:** `examples/ci/run.mjs` counts the rows each run delivered to the registry (`.airprompter-dev/telemetry/`) as well as any left in the spool; the spool is now empty after `ap.stop()`.
- **Conformance:** `live.mjs` accepts an `http://` upload grant only from a loopback registry, naming that registry's own origin; it is checked as `https://` against `heartbeat.schema.json`. Any other `http://` grant still fails the schema. The protocol is unchanged.

### Zapier and n8n examples (AIR-2316)
- `examples/n8n/` (an importable workflow: AirPrompter Get Prompt, OpenAI's Message a Model, Report Run) and `examples/zapier/` (the Zap, step by step: Get Prompt, AI by Zapier, Report Run) on the new slot `examples/prompts/support/triage.md`. Neither integration is published yet; each README installs it from this repository. `examples/ci/check-automations.mjs` holds both against the integrations built from the same commit, in the n8n and Zapier CI jobs; the `examples` runtime job does not run them.

### The AI SDK middleware is `ai`'s own `LanguageModelMiddleware` type, with no cast (AIR-2625)
- **TypeScript only, types only:** `airprompterMiddleware(ap, { slot })` from `/frameworks/ai-sdk` now type-checks as AI SDK 7's and AI SDK 5's `LanguageModelMiddleware`, and with `version: "v3"` as AI SDK 6's (whose type requires `specificationVersion: "v3"`). Before, each hook resolved to `Promise<unknown>`, which no AI SDK's middleware type accepts, so `wrapLanguageModel` needed `as LanguageModelMiddleware`. The hooks now resolve to `any`, and the result carries the stamps `version` sets (new type `AiSdkMiddlewareFor<V>`); a `version` known only at run time gets `AiSdkMiddleware`. Nothing changes at run time: the stamps, placement and measurement are as before. `examples/ai-sdk` drops its cast.
- A compile-only test, `sdk-typescript/test/types/aiSdkMiddleware.ts`, checks the middleware against `ai` 7, 6 and 5 on every `npm run typecheck` (AI SDK 5 and 6 are dev dependencies under the aliases `ai-v5` and `ai-v6`, for their types).

### Sync edge cases (AIR-2610)
- **Both SDKs:** a first sync whose release carries a golden set, under a pinned root key (`root: { pinned }`), no longer refuses the release with `unknown_signing_key`. The golden run loaded the staged slot against the bare pinned key, not the root document the same pass had just accepted; the agent now trusts that root as soon as the pass accepts it. `agent.ts` line pin → 2599, `agent.py` → 2728.
- **Both SDKs:** `rolloutOf` / `rollout_of` (the content-free rollout summary `pullToDatastore` writes beside each row) never throws. A puller carries releases it cannot read, so an experiment whose `arms` or `ramp` is another shape, and a directive that is not an object, are left out of the summary. Before, `pullToDatastore` failed on such a release and the fleet's datastore stayed on its last row.
- **CLI:** `airprompter verify <state-dir>` reads stored slots the way `store.load` and the runtime at start read them: a payload only a `requires` slot names may be missing. A store holding a release from before the SDK gained a capability now verifies, and the report names what is absent (`absent: { payloads, slots }` in `--json`) instead of `payload_missing`. Any other missing payload is still `slot_corrupt/payload_missing`.
- `CONTRIBUTING.md` gains an *Adding a slot kind* checklist: the capability, the payload walkers, the M9 split between `store.load` and `store.stage`, and the re-stage rule for a host that gains a capability.

### LiteLLM calls are placed and measured inside `ap.run` at call time (AIR-2545)
- **New `instrument(litellm, ap, slot=None, model_for=None, now=None)`** in `airprompter_agent.frameworks.litellm`: the openai adapter's proxy over LiteLLM's `completion` and `acompletion`, streamed or not. Each call gets the approved text in the system position and the release's model and sealed settings, and is measured into the open run (a stream to its end) when it is made; with no run open it is a one-call run. `acompletion` places with `place_async`. In-run calls need no metadata and no `measure_call`, so a run left straight after its call is complete; through the callback, LiteLLM's late log lost that call's tokens and latency. A call naming the release's model bare or provider-prefixed (`openai/gpt-5`), or none, runs on it; another needs `model_for`, or the slot declines (`model_unresolved`). A call with `fallbacks` or `context_window_fallback_dict` declines too (another model could answer it). A Claude model gets one sampling parameter, logged once (`one_sampling_parameter`). A measured call (placed, or observed in `ap.attribute` scope) drops `metadata["airprompter"]`, so the callback never counts it twice. Only `completion` and `acompletion` are wrapped: a `Router`, `text_completion` or `responses` call is not placed. The callback stays, for calls outside any run.
- **Shared runtime, internal:** the Chat Completions placement and stream fold moved to `runtime/chat.py` (the openai adapter uses them, unchanged in behaviour). `instrument_client` takes `one_sampling(model)` (`apply_inference(..., one_sampling=True)`) and `measured(kwargs)`, folds positional arguments into the keywords the method names (`completion("gpt-5", messages)` is placed, not passed through; the provider SDKs take keywords only, so they are unaffected; positional arguments still left are passed through with one `placement_failed` log), and a stream that iterates both ways (LiteLLM's `CustomStreamWrapper`) is tapped the way the call was made.
- **TypeScript:** no twin. LiteLLM is a Python library.
- Conformance: the LiteLLM fixtures run `instrument` against the real `litellm` 1.111.0 over its OpenAI path on a recorded transport (`client=`), with the openai twins' expectations, plus `streaming-async-py.json`; the callback's stream cases are `streaming-callback-in-run`, `streaming-callback-no-run` and `model-mismatch-callback-stream`, and now read the provider's recorded usage. The driver no longer imports the contract, so the known gap in `conformance/test/frameworks.test.mjs` is gone.

### `airprompter import-telemetry` sends a complete heartbeat (AIR-2609)
- **CLI only, a fix:** the heartbeat `import-telemetry` sends for each offline instance now carries every key `heartbeat.schema.json` `$defs/request` requires. It lacked `heartbeatIntervalSeconds`, `catalog.variables`, `unlockRequestsSeen`, `disabled` and `applyPolicy`, so the platform refused it and nothing was imported. It reports a 3600 s cadence (an imported instance has none of its own), no unlock request seen, nothing disabled and an empty catalog.
- `export-telemetry` writes the store's pinned `applyPolicy` (`effective`, `source` `pinned` or `operator`) and its `storageProtection` into the `.aptelemetry` file, and the import reports them. A file written before this, or by a host whose store the CLI could not open, reports `auto` from `manifest` and `custom`, where the import used to claim `file_key`. A value outside the protocol's enums falls back the same way.

### Typed slot variables in the Steps core, Zapier and n8n (protocol 4.5.0)
- **Both SDKs speak protocol 4.5.0 and implement `variable_details`.**
  - `SlotVariable` (and the Python twin) gains optional `type` and `choices`, both in the release digest when present.
  - The heartbeat lists `variable_details`.
  - A slot that `requires` it is absent for a 4.4 reader.
- **Steps core** (`@airprompter/agent-sdk/frameworks/steps`):
  - `slotVariables()` returns each variable's `type` and `choices` (the base pin's when arms disagree).
  - `getPrompt()` checks and normalises every given value with `normalizeVariableValue` (`protocol/variable-values.md`) before rendering. A value that reads is normalised, never refused: `"150 "` is `150`, `true` is `yes`, `29/11/2026` is `2026-11-29`. One that cannot be read fails with `invalid_input` and a plain message naming the variable, never repeating the value.
  - Values are still rendered as text.
  - `getPrompt`'s `variables` also takes numbers and booleans.
  - New exports: `normalizeVariableValue`, `VARIABLE_TYPES`, `VariableType`.
- **Zapier:** Get Prompt's variable fields take their type from the variable (`string`, `text`, `number`, `integer`, `boolean`, `datetime`) and offer its choices as a dropdown.
  - An untyped variable is now a one-line `string` field (it was `text`).
  - Takes effect when the app's SDK pin moves to this release.
- **n8n:** the Variables resource mapper takes each field's type (`string`, `number`, `boolean`, `dateTime`, `url`, or `options` with the choices).
  - A mapped date, number or boolean reaches the SDK as text (a Luxon date as its ISO text, not JSON with quotes).
  - Takes effect when the node's SDK pin moves to this release.
- Size budget `./frameworks/steps` 100 000 → 125 000 bytes (the value reader, ESM and CommonJS).

### A refused key names the host it was sent to (AIR-2623)
- **Both SDKs:** a 401 or 403 from the control plane names the `baseUrl` / `base_url` host it came from, never the key or a user:password: `started_without_release` reads "the control plane at api.airprompter.com refused this key for … (HTTP 401) … (check baseUrl)", and `sync_refused` (reason `unauthorized` / `forbidden`) and `heartbeat_refused` (HTTP 401/403) carry a new `host` field. A dev key sent to the default (production) host now says so. Python's `started_without_release` names a 401 and a 403 for the first time; before, it read "the sync ended unavailable". Size budget `.` 295 000 → 296 000 bytes; `agent.ts` line pin → 2597, `agent.py` → 2726.

### Govern an OpenAI Agents SDK agent and every agent it hands off to (AIR-2235)
- **New adapter, both languages, outside the 1.0 promise while the framework is 0.x:** `@airprompter/agent-sdk/frameworks/openai-agents` (`governAgent(ap, agent, { slots, modelFor?, modelProvider?, now? })`, `heldStream`) and `airprompter_agent.frameworks.openai_agents` (`govern_agent(ap, agent, slots=..., model_for=None, model_provider=None, now=None)`, `held_stream`). It walks the handoff graph once, cycle-safe, and returns a copy of the entry agent; every reachable agent is copied, mapped or not, so no path leads back to an original, and the originals are never changed. Each copy's wrapped `Model` places the agent's slot on every model call, replaces the system text, runs the release's model (built by the provider you give your Runner, or `modelFor`) with the sealed temperature, top-p, output cap and reasoning effort, and measures usage into the run; a stop sequence has no Responses parameter and is reported once. Tool calls are counted from each copy's lifecycle events, which still reach your own listeners and hooks. Nothing reads tracing. The approved text is stripped from response and stream-event provider data, so a stored `RunState` never holds it (a canary fixture checks). A passthrough sends the Runner's request unchanged, the Runner's implicit settings for a named model included (byte for byte against a run without AirPrompter). Limits, in the READMEs: hosted tools are not counted, a custom tool error function counts as a call, a custom model provider is passed to the adapter too, Python's `RunConfig.model` runs ungoverned, and an agent is governed before `asTool`.
- **`RunSession.hold()`** (TypeScript and Python): defers the run's end until the function it returns is called, once, with `{ errorClass }` when the work failed. For work that outlives `ap.run`, such as an Agents SDK stream returned out of it (`heldStream`, Python `held_stream`). A hold is not a scope: the idle sweep still ends a run nothing records on, and a release after that does nothing. `hold` is a new member of the `RunSession` interface: a test double that implements the interface itself needs one.
- **Conformance:** `fixtures/openai-agents/` covers every kind the framework owes in both languages (tool loop, streaming, a stream that leaves `ap.run`, a three-agent handoff with a cycle, node map, passthrough, approvals, model, late tag, slot typo, checkpoint canary, settings), over the real Runner and OpenAI provider with a recorded Responses transport, recorded from `@openai/agents` 0.21.0 and `openai-agents` 0.24.0 (a real Python run). The recorded Responses transport now streams and echoes `instructions`, as OpenAI does. The `frameworks` CI lane also runs the Python adapter's unit tests on the pinned package.
- Size budget: `./frameworks/openai-agents` 40 000 bytes (35 000 built, ESM and CJS). `@openai/agents` is an optional peer; the subpath imports without it and loads it at the first model call.

### Signed per-slot variant rules by segment tags (protocol 4.4.0, AIR-2223)
- **Both SDKs speak protocol 4.4.0 and implement `variant_rules`.** A slot's `variants` are evaluated in order at a run's first `place` of that slot, against the run's merged tags (process tags, then `RunInput.tags`, then `run.setTags`, later winning), and the chosen pin is kept for the run: a later tag never moves a placed slot, a tag set before a later slot's first place reaches that slot's rules. `ap.prompt(tag, { tags })` is a one-call run. A chosen variant serves arm `none`; with no match the slot and its experiment serve as before. Framework adapters evaluate no rule.
- Every walker visits variant pins: the payloads a release fetches and verifies (`referencedPayloads` / `referenced_payloads`), the optional payloads of a store (`optionalPayloads`), required models, golden sets, the variables report, and a variant pin's own output checks (`checksFor` takes the version served).
- New on the core layer: `resolveVariant` / `resolve_variant` and the types `SlotVariant`, `ResolvedVariant`. `ManifestSlot` gains `variants`. A malformed rule set refuses the manifest (`protocol_unsupported`). `ResolveOutcome` gains an optional `variantId` (Python `AudienceReleaseSlot.variant_id`). The heartbeat lists `variant_rules`.
- A run keeps the tags each slot resolved on, so a re-place after a disabled arm reads the same tags as the first place (its experiment audience included), never a later `setTags`.
- A run served by a variant is out of the slot's experiment, so that experiment's freeze does not stop it; a slot or agent disable does. `Rendered` gains an optional `variantId` (Python `variant_id`), local only, never in a row or the run reference; output checks look the pin up by it, so a variant that keeps the slot's version but changes its checks runs its own.
- Size budgets: `./core` 325 000 → 335 000 bytes, `./runtime` 250 000 → 255 000. `agent.ts` line pin 2581 → 2591, `agent.py` 2709 → 2715.

### LangGraph, for a graph wired by hand (AIR-2244, TypeScript)
- **New `@airprompter/agent-sdk/frameworks/langgraph`:** `airprompterChatModel(ap, { slots, modelFor?, now? }, model)`, a real `BaseChatModel`. Each node that calls it runs on the approved prompt, model and sealed settings for its slot (`slots` maps node names; the node is the step), and `ap.run` around `graph.invoke` makes the request one run. `bindTools` and `withStructuredOutput` delegate to the release's model at call time; `messages` stream mode yields the bare model's tokens. With no `ap.run`, each call is a one-call run (`run_scope_missing`, once). Tools are counted from the incoming `ToolMessage`s, once per `tool_call_id`. `@langchain/core` is an optional peer it already had; `langchain` loads only to build another model. Size budget `./frameworks/langgraph` 40 000 bytes. Conformance: every kind LangGraph owes, in TypeScript (`conformance/frameworks/fixtures/langgraph/`). Python follows in its own PR.

### LangGraph, for a graph wired by hand (AIR-2244)
- **New `@airprompter/agent-sdk/frameworks/langgraph`:** `airprompterChatModel(ap, { slots, modelFor?, now? }, model)`, a real `BaseChatModel`. Each node that calls it runs on the approved prompt, model and sealed settings for its slot (`slots` maps node names; the node is the step), and `ap.run` around `graph.invoke` makes the request one run. `bindTools` and `withStructuredOutput` delegate to the release's model at call time; `messages` stream mode yields the bare model's tokens. With no `ap.run`, each call is a one-call run (`run_scope_missing`, once). Tools are counted from the incoming `ToolMessage`s, once per `tool_call_id`. `@langchain/core` is an optional peer it already had; `langchain` loads only to build another model. Size budget `./frameworks/langgraph` 40 000 bytes. Conformance: every kind LangGraph owes, in both languages (`conformance/frameworks/fixtures/langgraph/`).
- **New `airprompter_agent.frameworks.langgraph`** (extra `langgraph`): `airprompter_chat_model(ap, model, slots=, model_for=, now=)`, the same chat model in Python, a pydantic `BaseChatModel` subclass with `_generate`, `_agenerate`, `_stream`, `_astream`, `bind_tools` and `with_structured_output` (a `RunnableLambda` with a sync and an async function). `invoke` and `stream` place with `place`, so a coroutine variable source under sync `invoke` passes through as `variables_unfilled`; `ainvoke` and `astream` use `place_async`. Every fixture was run for real against the pinned packages. Outside the 1.0 promise for now, as the TypeScript subpath.

### Python reads `5.0` as `5`, as TypeScript does (AIR-2611)
- **Python SDK only, a fix:** every document the SDK reads now holds numbers as TypeScript's `JSON.parse` does (`protocol/README.md` › Numbers): the trust root, the manifest, edge pointer, heartbeat answer and rollout holds from the control plane, a bundle (however it was parsed), a datastore record, a run reference, a golden set, a spool line, and a model's output under a `json_schema` check. A number with no fractional part is that integer. Before, a release whose `weightBps` was written `5000.0` was refused (`protocol_unsupported`), a selector bound `18.0` did not match its observation's `18`, `const: 1` failed on a model's `1.0`, and a spool line from another writer with `"count":1.0` was quarantined as corrupt. `NaN` and `Infinity` are refused as not JSON, where Python used to read them (a model output carrying one now fails its `json_schema` check as `not_json`, as in TypeScript). An integer past 2^53 − 1 reads as the nearest double. `verify_manifest` and `valid_audience_manifest` give the same verdict for a manifest a caller parsed with `json.loads`. Nothing changes for a document written with plain integers; a Python host's check pass rate can rise where a model writes `1.0` against `const` or `enum`.
- The last two of AIR-2216's five Python differences; AIR-2233 settled the other three (run-session rules 4, 5 and 9). `protocol/vectors/audiences.json` (`manifestText`), `checks.json` and `spool.json` (`tolerance`) pin them in both languages; the last two also run through the conformance harness.

### Mastra as an adapter (AIR-2237)
- **New subpath `@airprompter/agent-sdk/frameworks/mastra`**: `airprompterProcessor(ap, { slots, modelFor, now })` returns one processor for a Mastra agent's `inputProcessors` and `outputProcessors` (the same object in both, first in the input list). Each step gets the approved system text, the release's model (an object, or a router id Mastra resolves) and its sealed settings; one `generate` or `stream` is one run across every step, tool call and delegated sub-agent; each step's own usage is recorded once; tool calls are counted from the steps, a thrown tool as a failed call; a model error ends the run with its class without `errorProcessors`; a tool waiting for approval parks the run, its tools so far counted, and the resume continues it; an agent a tool calls with the same `requestContext` joins the run. Run input and the run reference ride on `requestContext` (`REQUEST_CONTEXT_KEYS`). `@mastra/core` (>=1.82 <2) is an optional peer and is never imported. Recorded conformance fixtures on `@mastra/core` 1.82.0 cover every kind Mastra owes. Size budget `./frameworks/mastra` 36 000 bytes.

### LangChain middleware in Python, and the TypeScript middleware on the adapter contract (AIR-2234)
- **New `airprompter_agent.frameworks.langchain`** (extra `[langchain]`): `create_agent(model, tools, middleware=[airprompter(ap, slots="support.reply")])`, listed last. One user request is one run however many model and tool calls it makes, on one version; `result["airprompter_run_ref"]` holds the final reference. Sync and async hooks (`before_agent`, `wrap_model_call`/`awrap_model_call`, `after_model`, `wrap_tool_call`/`awrap_tool_call`, `after_agent`). Sync `invoke` runs sync variable sources only (an async one is `variables_unfilled`); use `ainvoke`. Importing it without LangChain names the extra to install.
- **Both languages:** `slots` takes a map from each agent's `name` to its slot (an unmapped agent passes through unmeasured; the name is the step); `input(context, state)` builds the run's input and is read again before each model call, so a tag a classifier step wrote to state reaches a later slot; `modelFor` / `model_for`; `now`; the output text reaches declared checks when the model asked for no tool; `afterModel` / `after_model` saves the grown reference before an approval interrupt. TypeScript's `stateSchema` option names the state keys a custom `input` reads (LangChain hands a middleware only its own keys). The line a TypeScript developer writes does not change.
- **TypeScript:** `frameworks/langchain` imports only `frameworks/contract` and its framework; its lint exemption is gone, and so are its conformance exemptions: LangChain owes every fixture kind in both languages (`conformance/frameworks/fixtures/langchain/`, 15 per language, recorded against `langchain` 1.6.1 / Python 1.4.8). The Python pins (`langchain`, `langchain-core`, `langgraph`, `langgraph-prebuilt`, `langchain-openai`) come from the fixtures, so CI's frameworks lane and the weekly latest run install them.

### The OpenTelemetry exporter tells `toolsReported` rows apart (AIR-2616)
- **`@airprompter/agent-otel` and `airprompter-agent-otel` export `airprompter.tools.reported`** (boolean) on every window point. Two rows of one minute that differ only in `toolsReported` (tool calls seen or not) used to export identical attributes, so a collector saw one series twice. A dashboard that groups by the existing attributes is unchanged; one that matches the full attribute set sees the new key. `protocol/vectors/otel-mapping.json` pins it in both languages.

### A rollout waits at each step until AirPrompter clears it (protocol 4.2.0, AIR-2251)
- **Both SDKs speak protocol 4.2.0 and implement `rollout_hold`.** A hold-gated experiment's plan is walked only as far as the newest rollout hold this process read: the edge pointer's `holds`, the manifest answer's `x-agent-holds`, or the datastore edge record the puller now writes (`holds`, `holdsFetchedAt`). A host moves from step k to k+1 only on a read after step k+1's boundary whose hold allows it; with no read it serves step 0; a silent or unreachable registry keeps it where it is. Datastore holds count at `holdsFetchedAt` and are ignored past the manifest's `leaseSeconds`. An older read never replaces a newer one (one merge in the facade). A run reads its step once, at each slot's first place, so a clear reaches the next run.
- **The local switch:** `autoAdvance: "off"` (TypeScript) / `auto_advance="off"` (Python), at start or while running (`ap.setAutoAdvance` / `ap.set_auto_advance`), freezes each experiment at the step this process was serving and never walks further; one it never served gets its signed arm weights. Switching off never drops a host below a step it served. Default `"on"`. An experiment with `autoAdvance: false` is not walked either: it serves its signed arm weights.
- New on the core layer: `liveRampStep` / `live_ramp_step` (the one live-step function, proven by `protocol/vectors/live-step.json`), `heldRampStep` / `held_ramp_step`, `parseRolloutHolds` / `parse_rollout_holds`, and the types `RolloutHold`, `HoldObservation`, `AutoAdvance`, `HeldRampStep`. `effectiveArms` takes an optional `weightBps` (Python `weight_bps`): the step's weights already chosen. `status().ramps[i]` gains `holdGated`; its `step` is the step served. The heartbeat lists `rollout_hold`.
- The puller (`pullBundle`, `pullToDatastore`) keeps the holds it reads in its edge state on every answer; a pointer 304 re-reads them. `PullEdgeState` gains optional `holds` and `holdsFetchedAt` (Python `holds`, `holds_fetched_at`). `HydrationPlan` gains `edge`. The Steps core shows a hold-gated plan at step 0 (the manifest alone carries no hold).
- Size budgets: `.` 285 000 → 290 000 bytes, `./core` 315 000 → 325 000 (the new module). `agent.ts` line pin 2498 → 2551, `agent.py` 2637 → 2675.

- **Runnable framework examples** (AIR-2316): `examples/langchain-typescript/`, a LangChain support agent on the approved prompt `examples/prompts/support/reply.md`, run in CI unchanged against `airprompter dev` and a fake provider (`examples/ci/run.mjs`). For a release: `version-lockstep --set` now also moves the SDK pin in every `examples/*/package.json`, and the check fails while an example pins another version.

### The Steps core's own conformance vectors, language-neutral for a later Python port (AIR-2406)
- **Four more Steps fixtures**, so a Python Steps core can be held to the TypeScript core's results: `stored-copy` (AirPrompter unreachable: the stored copy serves the same version and arm, `servedFrom: "stored"`; a connection with nothing stored fails `unreachable`), `lease` (the 3600 s lease runs from the last time AirPrompter answered; past it the stored copy refuses with `lease_expired`; a report is never gated by it), `rollout` (the rollout poll's diff: baseline, nothing new, a new version, an A/B split starting, a dial-up step on its signed ramp, the split ending, a rollback, a removed slot, a slot disabled and enabled, each with the sentence a platform shows), and `split-invocation` (a report on another worker that has stored nothing yet, after a new version was published, lands on the version and arm Get prompt served; a report AirPrompter cannot take is refused and its retry lands once). With the existing `passthrough` (Get prompt, the arm chosen by Subject), they cover the vectors the owner named on 2026-11-16.
- **The step program grows host events**: `offline` / `online`, `advance` (the fake clock), `publish` (a later release, named in the fixture's new `releases` and sealed by the harness as the next generations, so every language is handed the same bytes), and `rolloutEvents`. A step can name a `storage`, another worker's platform storage. A driver that cannot give a step what it names fails the case by name. The answers are plain data and the core's error codes. The rollout event id and the cursor's digests are each SDK's own, so no fixture judges them.
- **The coverage rule** makes `stored-copy`, `lease`, `rollout` and `split-invocation` owed by the Steps core in each language it ships in. A Python `frameworks/steps` package owes them the day it lands. Zapier and n8n inherit them from the core they pin: their runtimes read the wall clock, so a lease cannot be run out under them.

### Conformance drivers for the Steps core, Zapier and n8n; a failed Get prompt no longer counts a run (AIR-2559)
- **The framework suite now holds the no-code steps.** `@airprompter/agent-sdk/frameworks/steps`, the Zapier app (`integrations/zapier`) and the n8n node (`integrations/n8n`) each have a `driveRun` driver and fixtures for every kind a step owes: `passthrough` (the placement Get prompt serves and each reason it does not), `report-run` (one run row per Report run, none for Get prompt), `feedback` (thumbs and a rating on the run reference; a forged reference refused), and `root-pin` (the Production root the build pins, read from `<baseUrl>/roots/prod/root.json`). Each integration runs compiled, on the SDK version its own package pins, so moving that pin re-records its fixtures. The coverage rule counts the Steps core and every `integrations/*` package like any shipped adapter, with no exemption. They run on every PR in the `frameworks` lane and the TypeScript SDK job.
- **Get prompt with a required variable left empty fails before the render.** The SDK counts a failed render as an error run row (`render_missing_variable`), so a failed Get prompt counted a run, against the counting ruling (Report run is the run's only count). The Steps client now checks the slot's required variables with `needs()` first and refuses with `invalid_input` as before, writing nothing. The integrations pick this up when they move past 1.0.0-rc.5; until then their `passthrough` fixtures record the row rc.5 writes.

### `airprompter dev` no longer misses a save when fs.watch drops an event (AIR-2268)
- **The served folder is also re-read every 500 ms.** `fs.watch` can drop events: a busy macOS `fseventsd`, network and container mounts. When it did, a save never became a generation and the server logged nothing. A re-read that finds a different release, or a different set of problems, now starts the same debounce a watch event does. A missed event costs at most about 700 ms more than a delivered one (one interval plus the debounce). An unchanged fingerprint still never promotes, and a re-read that finds nothing new logs nothing, so a bad file is reported once, not twice a second. The idle cost is one read of the folder per tick: a readdir per folder, a stat per entry, a read of each prompt file and `release.json`, and the release's SHA-256s.
- **Only settled saves are promoted.** Two reads, one debounce (200 ms) apart, must agree before anything is logged or promoted, on both paths. A save written in bursts is promoted once, whole; before, the reload could read it half-written. A writer that pauses for longer than 200 ms in the middle of a file can still be read half-written.
- **Nothing in the reload stops the server.** If `fs.watch` cannot start (`watch_unavailable`) or fails later (`watch_failed`, for example EPERM on Windows when the folder is deleted), the server keeps serving on re-reads alone. A served folder that is gone is logged once (`read_failed`). A promotion that throws is logged (`promote_failed`). In each case the last generation keeps serving. A file or subfolder that vanishes between the listing and the stat (an editor's temp file) is skipped instead of crashing the server. A prompt file that is a symlink to nothing is reported as a problem.
- `cli/test/devRescan.test.ts` drives the reload loop with the watcher silenced, hand-fired, failing, and unable to start.

### Every sealed setting an adapter leaves off is logged; Claude gets one sampling parameter through LiteLLM and none on API version 2026-10-21 (AIR-2567)
- **Slot mode logs every setting it leaves off.** The direct clients (`openai`, `anthropic`) in slot mode left off sealed settings for request-shape reasons (`shape`, `one_sampling_parameter`, `thinking`) without a log. Each is now in one `adapter_inference_unsupported` log with `settings: [{ setting, reason }]`, once per slot, method, model and settings, in both SDKs. TypeScript's `instrumentClient` now applies the sealed settings itself, as Python's does, so the adapter's `apply` receives a placement with empty `settings`.
- **Anthropic API version `2026-10-21` and later.** From that version the Messages API refuses `temperature`, `top_p` and `top_k` on every model. The `anthropic` adapters read the version the client sends (a call's `extra_headers` / `headers`, the client's `default_headers` / `defaultHeaders`, else the installed release's own default) and leave the sealed sampling settings off with reason `client`, logged once per slot, method and model, in slot and scope mode. Python's `anthropic` 2.14 sends that version by default; TypeScript's `@anthropic-ai/sdk` 0.129 sends `2023-06-01`. `instrument_client` / `instrumentClient` take a `refuses` rule for it; `refused_at_api_version` / `refusedAtApiVersion` are on the adapter contract.
- **`litellm_params` sends a Claude model one sampling parameter**: the temperature, never `top_p` beside it, as the Messages API takes. `litellm_params(placement, *, logger=None)` logs the drop once per slot and model (`{ setting: "topPBps", reason: "one_sampling_parameter" }`, with `model`) through `logger` (`ap.log`), else through the `AirPrompterLiteLLMCallback` in `litellm.callbacks`, so the documented setup logs it with nothing more at the call site. The once-set is `say_unsupported_once` on the adapter contract. LiteLLM's Anthropic path sends `anthropic-version: 2023-06-01`, so the API-version rule does not apply there.
- `adapter_inference_unsupported` carries `clientVersion`, the client package's version from its user agent, when it names one.
- The READMEs say what is left when a sealed setting fails the call with the provider's own 400 (`anthropic.BadRequestError`, `openai.BadRequestError`, LiteLLM's `UnsupportedParamsError`, `BadRequestError` from `@anthropic-ai/sdk`): a model AirPrompter's seal-time table (AIR-2564) does not know yet.
- Conformance: `anthropic/client-refuses-setting-api-version-{ts,py}.json`, `litellm/settings-anthropic-py.json`, and `anthropic/settings-{ts,py}.json` now expect the slot-mode log. TypeScript budgets: `/runtime` 250 000 bytes, `/frameworks/anthropic` 15 000.

### The client-refusal rule is an `accepted` argument on `apply_inference` / `applyInference` (AIR-2575)
- **`apply_inference(kind, params, inference, accepted=None)`** and **`applyInference(kind, params, inference, { accepted })`** take the keywords the client's method takes. A sealed setting whose parameter is not among them is left off, with any value the call site wrote under it, and reported as `{ setting, reason: "client" }`. An OpenAI chat client without `max_completion_tokens` but with `max_tokens` gets the cap as `max_tokens`. Without `accepted`, nothing changes. `apply_settings` / `applySettings` pass it through.
- The Python direct-client adapters now pass the keywords read from the method's signature into one `apply_inference` call. The second `apply_inference` pass and the cross-module private imports in `runtime/instrument.py` are gone. `instrument_client` now applies the sealed settings itself, so the `apply` it calls receives a placement with empty `settings`. Logging is unchanged.
- TypeScript adapters pass no `accepted`, because a TypeScript client sends its params object as given.
- `conformance/frameworks/vectors/apply-inference.json` holds 13 vectors that both SDKs' inference tests read: the shape, thinking and one-sampling rules, and the client rule.

### A sealed setting the installed Python client refuses no longer fails the call (AIR-2558)
- **`anthropic` 2.14 removed `temperature` and `top_p` from `messages.create` and `messages.stream`** and raises `TypeError` before sending any request when given one. A release sealing `temperatureMilli` made every call through the Python Anthropic adapter fail, against the contract's rule that an adapter never fails the customer's call. The Python direct-client adapters (`frameworks.openai`, `frameworks.anthropic`) now read the client method's own signature, once per method. A sealed setting whose keyword the method does not take is left off, and `adapter_inference_unsupported` is logged once per slot, method and model with `{ setting, reason: "client" }`. The call goes out with the rest of the placement and is recorded into the run: one request, never a retry.
  - A method that takes `**kwargs`, or whose signature cannot be read, is sent as before.
  - A keyword only the call site wrote stays the call site's.
  - An `openai` release older than `max_completion_tokens` gets the sealed cap as `max_tokens`: the same setting, applied, so nothing is logged.
  - Checked and not affected by this client-side refusal:
    - Python `openai` 3.60, which declares every sealed setting.
    - LiteLLM, which takes `**kwargs` and sends a request body, never a provider SDK method's keywords.
    - The TypeScript `openai` and `@anthropic-ai/sdk` clients, which send their params object as given; a test runs both.
    - The AI SDK, whose settings travel as a typed call-options object, and whose providers report an unsupported setting as a call warning (the `@ai-sdk/provider` spec).
  - `"client"` joins TypeScript's `InferenceUnsupportedReason`, so both SDKs share the vocabulary.
  - Not covered here: a value the provider refuses for a given model. Examples are newer Claude models refusing `temperature` other than 1 with a 400 (per `@anthropic-ai/sdk` 0.129's own docs), OpenAI reasoning models refusing sampling parameters, and LiteLLM's own `UnsupportedParamsError` for the same model rules. That is a separate decision.

### CLI release checksums name the bare file (AIR-2268)
- **Each CLI asset's `.sha256` is one line, `<hex>  <asset>`**, so `shasum -a 256 -c airprompter-linux-x64.sha256` (or `sha256sum -c`) works in the folder the asset was downloaded to. It used to name `dist/<asset>`, the path on the build runner, and the check failed with "No such file". `cli/scripts/checksum.mjs` writes it the same way on every platform; `cli/test/checksum.test.ts` checks the format and runs the platform's own checker on it, and the release job checks each `.sha256` beside its asset before uploading. The verify action reads only the digest, so it is unaffected.

### What 1.0 promises (AIR-2313, TypeScript)
- **Each layer subpath is a curated list.** `/core`, `/sync`, `/runtime` and `/telemetry` now resolve to `src/<layer>/public.ts`, not to the layer's barrel, which stays the internal surface the other layers import; `/testing` lists its names instead of `export *`. [docs/stability.md](docs/stability.md) says what the 1.0 promise covers and what sits outside it (`/frameworks/contract`, `/frameworks/steps`, a layer's other names, anything past the exports map), and `sdk-typescript/test/publicSurface.test.ts` pins every promised name, one per line, and fails on a type a promised signature reaches that no specifier exports.
- **Removed from the subpaths** (still in the SDK, no longer public; no shim, as before 1.0):
  - `/core`: `AGENT_ID`, `APBUNDLE_INFO`, `AUDIENCE_LIMITS`, `BOOLEAN_SIGNALS`, `bundlePayloadBytes`, `capabilitiesImplemented`, `capturedAudienceIds`, `carriedPayloads`, `CATALOGUE`, `CHECK_BOUNDS`, `checkRefusal`, `checksRefusals`, `copyAudienceTags`, `COUNT_SIGNALS`, `countOf`, `defaultOf`, `diffReleases`, `DIRECTIVE_KINDS`, `disabledFrom`, `estimateTokens`, `evaluateCheck`, `experimentConflict`, `frozenExperiment`, `fsFailureCode`, `instant`, `JUDGE_RUBRICS`, `judgePrompt`, `judgeSignalsOf`, `matchesAudience`, `mintRunRef`, `newRunId`, `optionalPayloads`, `orderedSteps`, `OUTCOME_NAME`, `outputTextOf`, `parseJudgeReply`, `parseRunRef`, `passBpsOf`, `patternRefusal`, `projectChecks`, `PROTECTION_CRITERIA`, `RAMP_MAX_STEPS`, `RAMP_MIN_STEP_MS`, `referencedPayloads`, `releaseDigestInput`, `ReleaseSlotDiff`, `ReleaseSnapshot`, `rubricFromPrompt`, `RUN_REF_MAX_ENTRIES`, `RUN_REF_MAX_TOKEN_LENGTH`, `RUN_REF_READ_MAX_ENTRIES`, `RUN_REF_READ_MAX_TOKEN_LENGTH`, `RunRefFacts`, `runRefKeyFrom`, `RUNTIME_SIGNALS`, `servableExperiments`, `servableOverrides`, `servableSlots`, `signBytes`, `SLOT_TAG`, `slotHashes`, `SlotReleaseChange`, `SlotReleaseState`, `snapshotInference`, `STEP_STATUSES`, `StepError`, `stepName`, `TARGET_SLUG`, `UNIT_SIGNALS`, `validateJsonSchema`, `validAudienceIds`, `validAudienceInstant`, `validAudienceKey`, `validAudienceLabel`, `validAudienceManifest`, `validAudienceMinute`, `validAudienceSelector`, `validStepName`, `valueAtPath`, `verifyBytes`, `WINDOW_STATUSES`.
  - `/sync`: `DATASTORE_FORMAT`, `datastoreKeys`, `DatastoreKeys`, `DatastoreRecord`, `DatastoreRecordError`, `DatastoreRecordErrorCode`, `decodeDatastoreRecord`, `decryptPayload`, `DEFAULT_MAX_POINTER_AGE_MS`, `encodeDatastoreRecord`, `encodeKeySegment`, `encryptPayload`, `generationOfReleaseKey`, `globalKeyOf`, `HydrationPlan`, `isDatastoreRecordError`, `jitteredDelayMs`, `payloadAad`, `requiredModelsMissing`, `resolveHydration`, `rolloutOf`, `STORE_FORMAT_VERSION`, `STORE_FORMATS_READ`, `StoreFile`, `unwrapWithRawKey`, `wrapWithRawKey`.
  - `/runtime`: `classifyError`, `classifyResult`, `DEFAULT_RUN_IDLE_TIMEOUT_MS`, `DEFAULT_SOURCE_MAX_BYTES`, `DEFAULT_SOURCE_TIMEOUT_MS`, `disabledFrom`, `fillAsync`, `FilledRender`, `FillPlan`, `fillSync`, `INFERENCE_KEYS`, `MAX_OPEN_RUNS`, `pinVerdict`, `PinVerdict`, `planFill`, `RunHost`, `RunRecorder`, `RunRegistry`, `supplied`, `temperatureOf`, `topPOf`, `unsourced`.
  - `/telemetry`: `backoffDelayMs`, `DAEMON_DISCOVERY_FILE`, `DAEMON_DISCOVERY_FORMAT`, `DAEMON_DISCOVERY_MAX_AGE_MS`, `DAEMON_DISCOVERY_REFRESH_MS`, `DaemonDiscovery`, `daemonDiscoveryPath`, `DiscoveryResult`, `DroppedRow`, `epochMinute`, `ErrorClass`, `EXPORTED_CAP_BYTES`, `GRANT_REFRESH_MARGIN_MS`, `LAST_UPLOAD_MARKER`, `LATENCY_BUCKET_EDGES_MS`, `latencyBucketIndex`, `MANIFEST_GRACE_MS`, `MANIFEST_NAME`, `MANIFEST_SUFFIX`, `manifestNameOf`, `minuteOf`, `multipartBody`, `Observation`, `OPEN_SEGMENT_NAME`, `OPEN_SEGMENT_RECLAIM_MS`, `PostOutcome`, `postSegment`, `QUARANTINE_CAP_BYTES`, `QUARANTINE_RETENTION_MS`, `readDaemonDiscovery`, `readSegmentManifest`, `RefusalRow`, `removeDaemonDiscovery`, `RowVerdict`, `SEGMENT_NAME`, `SegmentManifest`, `segmentName`, `segmentNameOfManifest`, `SegmentPlanner`, `sha256Hex`, `SPOOL_MANIFEST_FORMAT`, `SpoolRow`, `UPLOAD_BACKOFF_BASE_MS`, `UPLOAD_BACKOFF_CAP_MS`, `UploadOutcome`, `UploadSegment`, `UploadSink`, `validateSpoolRow`, `WindowRow`, `writeDaemonDiscovery`, `writeSegmentManifest` (the row schemas and `UploadSink` have one home, `/core`).
  - `/testing`: `PROTOCOL`, `newKey`, `rootDocument`.
  - `/frameworks/openai`, `/frameworks/anthropic`: `OPENAI_METHODS`, `ANTHROPIC_METHODS`; `/frameworks/ai-sdk`: `generateResultShape`.
  - `@internal`, so out of the declarations: `SlotStore#state` (the file's shape is `protocol/store-format.md`'s), `StoreHooks.beforeRename` (a crash-test seam), `DirectorySinkOptions.manifest` (the agent's plumbing for the daemon).
- **Newly nameable** (types promised signatures already used): on the root `FlushOutcome`, `HeartbeatReporterName`, `SpoolDirSource`; on `/core` `AssignmentRefusal`, `AudienceObservation`, `AudienceSnapshot`, `CanonicalJsonRefusal`, `JudgeResult`, `JudgeRubric`; on `/sync` `ApplyPolicyPin`, `StoreHooks`; on `/runtime` `RegisteredSource`, `RenderValues`, `VariableSourceRegistry` (a type); on `/telemetry` `OutcomeDimensions`, `SinkFaults`.
- **CommonJS declarations.** Each exports-map entry now names its own declarations per condition (`import` → `dist/esm/*.d.ts`, `require` → `dist/cjs/*.d.ts`, built as CommonJS), in the SDK and the four packages beside it, so a `module: Node16` CommonJS consumer no longer gets TS1479 (`scripts/install-alone.mjs` type-checks one).
- **One `ap.attribute` scope per process.** Its `AsyncLocalStorage` lives on `globalThis` under a 1.x key, so an ESM copy and a CommonJS copy of the SDK in one process share it.

### What 1.0 promises (AIR-2313, Python)
- **Each module's `__all__` is its promise**, one name per line, pinned in `PROMISE` in `sdk-python/tests/test_package_shape.py`; [docs/stability.md](docs/stability.md) gains the Python table. A layer's other names stay attributes for the layers above, named once in `_FOR_THE_LAYERS_ABOVE`; `tools/lint_imports.py` holds the satellites to `__all__`, refuses a module reached through a layer's package (`from airprompter_agent.core import protocol`), and lets only this distribution name `core._util`.
- **The root is the Python counterpart of TypeScript's**: the agent, its options and results, and the run's types, 30 names, loaded on first use (PEP 562), so `import airprompter_agent.core` or a datastore package never loads the agent.
- **`py.typed`** in every distribution, so type checkers read the annotations the promise covers. A layer's barrel no longer imports what nothing outside the layer uses.
- **New `airprompter_agent.testing`** (`MemoryFs`, `FakeClock`), the one home of the CI kit; `airprompter_agent.core.testing` is gone (no shim).
- **The satellites stop importing `core._util`**: the datastores carry their own `put` condition check and the OTLP exporter its own timestamp.
- **Private from rc.6, though rc.5's notes listed them as public:** `AirPrompterAgent.begin_observation` (rc.5: "`ap.begin_observation(attribution, model)` is public") is `_begin_observation` from rc.6, because it has no TypeScript twin; the adapters reach it through the contract. `Rendered.run_bound` and `WorkflowStep.run_bound` (rc.5 listed them as new fields) are `_run_bound` from rc.6, for the same reason: the LiteLLM adapter reads them, and nothing else should. No shim: a caller of either goes through `ap.run` and the adapters.
- **Removed from the public lists** (no shim, as before 1.0; a layer's package keeps a name only where a layer above or a test uses it):
  - `airprompter_agent`: `agent`, `APBUNDLE_INFO`, `AppliedInference`, `apply_inference`, `arm_for_bucket`, `assign_arm`, `Assignment`, `ASSIGNMENT_MODULUS`, `AssignmentError`, `backoff_delay_ms`, `bucket_from_hash`, `bundle_payload_bytes`, `BundleError`, `BundleRelease`, `BundleReleaseRefused`, `canonical_bytes`, `canonical_json`, `CanonicalJsonError`, `CHECK_BOUNDS`, `check_kv_store`, `check_refusal`, `checks_refusals`, `classify_error`, `classify_result`, `clear_datastore_rollback`, `create_encrypted_bundle`, `create_plaintext_bundle`, `custom_key_provider`, `DATASTORE_FORMAT`, `datastore_keys`, `DatastoreRecordError`, `DatastoreRollbackResult`, `decode_datastore_record`, `decrypt_payload`, `default_of`, `DEFAULT_SOURCE_MAX_BYTES`, `DEFAULT_SOURCE_TIMEOUT_SECONDS`, `default_state_dir`, `Delimiters`, `DirectorySink`, `Disabled`, `disabled_from`, `distribution_key_id`, `DistributionKey`, `encode_datastore_record`, `encrypt_payload`, `epoch_minute`, `ERROR_CLASSES`, `estimate_tokens`, `evaluate_check`, `evaluate_checks`, `file_key`, `FileKvStore`, `fill_async`, `fill_sync`, `Filled`, `FilledRender`, `FillPlan`, `generate_p256_jwk`, `generate_x25519_key_pair`, `golden_reports_meet`, `GOLDEN_SET_FORMAT`, `GOLDEN_SET_VERSION`, `GoldenCaseResult`, `GoldenInvocation`, `GoldenReport`, `GoldenSetError`, `GrantDecision`, `HOST_SPOOL_BUDGET_BYTES`, `HydrationPlan`, `INFERENCE_KEYS`, `inspect_segment`, `is_known_time_zone`, `is_variable_source_error`, `is_variable_source_required_error`, `jittered_delay_ms`, `judge_prompt`, `JUDGE_RUBRICS`, `judge_signals_of`, `JudgeResult`, `JudgeRubric`, `key_thumbprint`, `KeyProvider`, `kms`, `kv_release_datastore`, `KvEntry`, `KvReleaseDatastore`, `KvStore`, `KvStoreReport`, `LATENCY_BUCKET_EDGES_MS`, `latency_bucket_index`, `LoadedRelease`, `LoadedSlot`, `MemoryKvStore`, `MemoryReleaseDatastore`, `MemorySink`, `mint_run_ref`, `minute_of`, `MissingVariableError`, `new_run_id`, `normalize_feedback`, `normalize_usage`, `NormalizedFeedback`, `Observation`, `observe_call`, `observe_call_async`, `ObserveTarget`, `open_bundle`, `ordered_steps`, `os_keystore`, `output_text_of`, `parse_golden_set`, `parse_judge_reply`, `parse_run_ref`, `parse_window`, `pass_bps_of`, `PassResult`, `pattern_refusal`, `payload_aad`, `PayloadDecryptError`, `placeholders_of`, `plan_fill`, `post_segment`, `project_checks`, `PROTECTION_CRITERIA`, `prune_datastore`, `public_jwk_of`, `pull_to_datastore`, `PullToDatastoreResult`, `referenced_payloads`, `RegisteredSource`, `release_digest`, `release_digest_input`, `ReleaseControl`, `ReleaseDatastore`, `ReleaseKey`, `ReleaseReader`, `ReleaseResolver`, `ReleaseSlot`, `render_template`, `RenderValues`, `resolve_hydration`, `ResolveOutcome`, `rollback_datastore`, `rollout_of`, `rubric_from_prompt`, `run_golden_set`, `run_ref_key_from`, `RunRefFacts`, `SEGMENT_MAX_BYTES`, `segment_name`, `SegmentPlanner`, `SERVERLESS_BUFFER_BYTES`, `sha256_prefixed`, `sign_bytes`, `SlotStore`, `SpoolSink`, `SpoolUploader`, `SpoolWriter`, `StepError`, `StoredReleaseRow`, `StoreError`, `StoreHooks`, `subject_hash`, `supplied`, `sync`, `sync_once`, `SyncClient`, `SyncPassOutput`, `telemetry`, `temperature_of`, `top_p_of`, `trusted_root_from_pinned_key`, `UNDEFINED`, `UnknownVariableError`, `unsourced`, `unwrap_with_raw_key`, `UpdateWindow`, `UploadGrant`, `UsageNormalized`, `validate_arms`, `validate_json_schema`, `validate_spool_row`, `validate_window`, `value_at_path`, `VariableSource`, `VariableSourceContext`, `VariableSourceError`, `VariableSourceInput`, `VariableSourceRegistry`, `VariableSourceRequiredError`, `vault`, `Verdict`, `verify_bytes`, `verify_manifest`, `verify_root_metadata`, `window_state`, `WindowState`, `wrap_with_raw_key`, `WriterIdentity`, `x25519_private_key_from_raw`, `x25519_public_key_from_raw`, `X25519KeyPair`, `xml_delimiters` (added: `VENDORED_BUNDLE_EXPIRY_WARNING_DAYS`).
  - `airprompter_agent.core`: `AGENT_ID`, `APBUNDLE_INFO`, `Assignment`, `AUDIENCE_LIMITS`, `bundle_payload_bytes`, `capabilities_implemented`, `captured_audience_ids`, `carried_payloads`, `CHECK_BOUNDS`, `check_refusal`, `checks_refusals`, `copy_audience_tags`, `count_of`, `default_of`, `estimate_tokens`, `evaluate_check`, `frozen_experiment`, `fs_failure_code`, `fs_or_default`, `generate_p256_jwk`, `instant`, `judge_prompt`, `JUDGE_RUBRICS`, `judge_signals_of`, `manifest_has_golden`, `matches_audience`, `mint_run_ref`, `new_run_id`, `optional_payloads`, `ordered_steps`, `output_text_of`, `parse_judge_reply`, `parse_run_ref`, `pass_bps_of`, `pattern_refusal`, `project_checks`, `PROTECTION_CRITERIA`, `RAMP_MAX_STEPS`, `RAMP_MIN_STEP_MS`, `referenced_payloads`, `release_digest_input`, `rubric_from_prompt`, `run_ref_key_from`, `RUN_REF_MAX_ENTRIES`, `RUN_REF_MAX_TOKEN_LENGTH`, `RUN_REF_READ_MAX_ENTRIES`, `RUN_REF_READ_MAX_TOKEN_LENGTH`, `RunRefFacts`, `servable_experiments`, `servable_overrides`, `servable_slots`, `sign_bytes`, `sink_status`, `slot_hashes`, `SLOT_TAG`, `step_name`, `STEP_STATUSES`, `StepError`, `SUPPORTED_PROTOCOL_MAJORS`, `TARGET_SLUG`, `UNDEFINED`, `utf16_length`, `valid_audience_ids`, `valid_audience_label`, `valid_audience_manifest`, `valid_audience_minute`, `valid_audience_selector`, `valid_step_name`, `validate_json_schema`, `value_at_path`, `verify_bytes`, `WINDOW_STATUSES`.
  - `airprompter_agent.sync`: `DATASTORE_FORMAT`, `datastore_keys`, `DatastoreKeys`, `DatastoreRecordError`, `decode_datastore_record`, `decrypt_payload`, `DEFAULT_MAX_POINTER_AGE_MS`, `encode_datastore_record`, `encode_key_segment`, `encrypt_payload`, `generation_of_release_key`, `HydrationPlan`, `jittered_delay_ms`, `payload_aad`, `required_models_missing`, `resolve_hydration`, `rollout_of`, `unwrap_with_raw_key`, `wrap_with_raw_key`.
  - `airprompter_agent.runtime`: `classify_error`, `classify_result`, `copy_inference`, `DEFAULT_RUN_IDLE_TIMEOUT_MS`, `DEFAULT_SOURCE_MAX_BYTES`, `DEFAULT_SOURCE_TIMEOUT_SECONDS`, `disabled_from`, `fill_async`, `fill_sync`, `Filled`, `FilledRender`, `FillPlan`, `INFERENCE_KEYS`, `MAX_OPEN_RUNS`, `PendingObservation`, `plan_fill`, `Run`, `RunHost`, `RunRecorder`, `RunRegistry`, `RunScope`, `supplied`, `temperature_of`, `top_p_of`, `unsourced`, `Workflow`, `WorkflowStep`.
  - `airprompter_agent.telemetry`: `backoff_delay_ms`, `DAEMON_DISCOVERY_FILE`, `DAEMON_DISCOVERY_FORMAT`, `DAEMON_DISCOVERY_MAX_AGE_MS`, `daemon_discovery_path`, `DAEMON_DISCOVERY_REFRESH_MS`, `epoch_minute`, `ERROR_CLASSES`, `LATENCY_BUCKET_EDGES_MS`, `latency_bucket_index`, `MANIFEST_GRACE_MS`, `MANIFEST_NAME`, `manifest_name_of`, `MANIFEST_SUFFIX`, `minute_of`, `Observation`, `post_segment`, `read_daemon_discovery`, `read_segment_manifest`, `remove_daemon_discovery`, `RunDimensions`, `RunTotals`, `segment_name`, `segment_name_of_manifest`, `SegmentPlanner`, `sha256_hex`, `SPOOL_MANIFEST_FORMAT`, `SpoolRow`, `StepTotals`, `validate_spool_row`, `write_daemon_discovery`, `write_segment_manifest`.
  - `airprompter_agent.frameworks.openai`: `OPENAI_METHODS`.
  - `airprompter_agent.frameworks.anthropic`: `ANTHROPIC_METHODS`.

### Settled before the freeze (AIR-2313)
- **The Python SDK's HTTP client is its own seam.** `transport=` (the agent, `SyncClient`, the uploader, the OTLP exporter) takes a `Transport`: any callable from `HttpRequest` to `HttpResponse` (`airprompter_agent.core`) that sends one request and returns its answer, raises `TimeoutError` for a timeout and any other exception for no answer, and may be called from several threads. The SDK follows redirects itself and drops `authorization` when one leaves the origin, so a transport never handles either. httpx stays the default (`default_transport()`), in no public signature, so moving off it later breaks no caller; `airprompter-agent-otel` no longer depends on httpx itself. **Breaking for the rc line:** an `httpx.BaseTransport` passed as `transport=` is refused with a `TypeError` at the door; wrap it as a function (`lambda request: …`) that sends `request` and builds an `HttpResponse`. A weekly canary (`wrap-latest.yml`) runs the default transport on the newest httpx.
- **Support floors:** Node.js 22 (`engines`) and Python 3.11 (`requires-python`); CI tests Python 3.11 and 3.13, and the examples on Node 22 and 24. [docs/stability.md](docs/stability.md#support-floors) says when a floor may move.
- **Satellites at 1.0.0:** `version-lockstep --set` writes the SDK peer exactly on a candidate and `^<version>` from a final version on (Python: `==` and `>=<version>,<<major+1>`), so a 1.1.0 SDK installs beside a 1.0.0 datastore. The Python classifier follows (`4 - Beta` on a candidate, `5 - Production/Stable` after); `3 - Alpha` is gone.
- **A release is `--set` alone:** both lockstep tools move the version in the READMEs that name it, and from a final version on drop the candidate-only advice (`<!-- release-candidate -->` blocks), which their checks refuse on a final version. Every npm and PyPI page (`packages/*/README.md`) now carries an install line.
- The CLI's version is tied to the SDK's only on a candidate (`version-lockstep --set` moves it while it is tied), so a CLI-only patch after 1.0.0 passes the shape test. The Steps core reports `airprompter-automation/<SDK version>`, no longer a hard-coded rc.5. `wrap-latest.yml`'s Python job installs with `tools/install_dev.py`. The `Placement` examples (and the LangChain adapter) test `kind !== "approved"`, so a kind a later minor adds runs the caller's own path.
- **Deferred, on purpose:** widening the shared optional peers (`zod` to `^3.25.0 || ^4.0.0`, low framework floors) waits for AIR-2234 to prove the LangChain adapter on zod 3, as AIR-2313 says. The heartbeat's version string differs between the SDKs on a candidate (`1.0.0rc5`, `1.0.0-rc.5`; the schema allows both, and on 1.0.0 they agree); the console check is prompt-haven's. The OTel duration description needs a ticket that owns `otel-mapping.json`.

### Zapier and n8n on 1.0.0-rc.5
- **`integrations/zapier` and `integrations/n8n` depend on `@airprompter/agent-sdk` `1.0.0-rc.5`** (exact pin, registry lockfiles). rc.5 pins AirPrompter's production root, so a Production connection needs no root key in either. The n8n credential's Root Public Key is for a deployment the SDK does not pin (Staging) or a local registry only, and the n8n README no longer carries the prod key to paste.
- **n8n: the `content-length` workaround is gone.** rc.5's telemetry upload leaves the header to the HTTP client, so the node uses the core's own fetch again (`withoutContentLength` is removed). `test/n8n/dispatcher.test.ts` still runs Report Run under n8n's undici as the global dispatcher, and now checks that the SDK sets no `content-length` itself.

### A run row says whether its model calls were measured (AIR-2547, protocol 4.1.0; targets 1.0.0-rc.6)
- **Window rows gain `callsReportedRuns`**, a measure (not in the key): how many of the row's runs had every model call measured. A run that made no model call counts, so a reader can tell it from a run whose call was dropped or reported no usage. Before, both arrived as `modelCalls: 0`, `usageSource: "unavailable"`. `ap.observe` and `ap.report` count a one-call run when its `usageSource` is not `unavailable`. See the [protocol changelog](protocol/CHANGELOG.md).
- **`RunTotals` gains a required `callsReported` / `calls_reported`.** A public shape for third-party spool writers.
- **The run session counts calls begun and not settled.** `beginMeasure` / `begin_measure` (and `measureCall`, `instrument`, the AI SDK adapter) open the call on the run when it starts. A run that ends before the call settles writes `callsReported: false` and `usageSource: "unavailable"` for the slot. The late record is still dropped with one log, never a second row. A declined or unrendered slot's error row is `callsReported: false` too. The session hook is internal: TS `callBegun`, `@internal`, off the `.d.ts`; Python `_call_begun`.
- **LiteLLM:** the callback implements `log_pre_api_call`, which LiteLLM runs with the caller's context before the request, for sync and async calls. It opens the call on the live run its signed reference names (or, for a workflow step, the caller's open run), keyed by `litellm_call_id`. The log then settles the call on that run, whatever thread it fires on. A call whose log lands after `ap.run` ended leaves its run written as not measured. Open calls are bounded at 1,024; calls of ended runs are evicted first. The callback's events are unchanged.
- **Heartbeat and manifest report protocol `4.1.0`.**

### A refused root document is its own heartbeat field, not a refused release (AIR-2565, protocol 4.3.0)
- **The heartbeat gains `rootRefusal: { reason, at }`**, in both SDKs: a root document the instance turned down (R1–R5) since it last accepted one or started, the latest code and when that code was first refused. It clears when a root document is accepted, an identical copy of the trusted one included, so a stale `root.json` that a cache later replaces stops being reported on the next pass, not at the next release. `status().rootRefusal` (TypeScript) / `status().root_refusal` (Python) carry it; new type `RootRefusalCode` on `@airprompter/agent-sdk/core`.
- **`applyState` and `refusal` speak only about releases.** A refused root document used to set `applyState: "refused"` and `refusal: root_*` until the next activation, though the instance kept serving. At the 2027-01-15 root rotation one stale copy of `root.json` would have painted every instance refused. `status().lastRefusal` / `last_refusal` is now only ever a release's. So is `applyState: "refused"`: an origin that did not answer (`unauthorized`, `forbidden`, a network error) is the sync outcome (`lastSyncOutcome`), and it no longer leaves `applyState` at `refused` until the next activation.
- **`syncOnce` / `sync_once`:** a refused root document calls the new `onRootRefusal(reason)` / `on_root_refusal`, never `onRefusal`; an accepted one calls `onRootAccepted()` / `on_root_accepted`. The agent logs `root_refused` (no longer `sync_refused`) for it.
- **Steps core: a root that does not verify is `refused`, not `unreachable`.** When AirPrompter answers with a root document that does not descend from the root the build pins, or a release its keys did not sign (`unknown_signing_key`, `signature_invalid`, `signature_threshold`, `signing_key_expired`, `root_expired`), and nothing verified is stored, the step fails with a non-retryable `refused` that says the connection and the app's pinned root disagree. Zapier used to retry it forever (`ThrottledError`) and n8n said "retrying may help". A real network failure stays `unreachable` (retryable), and a verified stored copy still serves beside a refused root document. The integrations pick this up when they move past 1.0.0-rc.5; until then their `root-pin` fixtures record rc.5's `unreachable`.
- **Conformance:** a new Steps kind, `root-refused` (`conformance/frameworks/fixtures/steps/root-refused-ts.json`), with a step-program host event `{ "op": "rootDocument", "serve": "foreign" | "release" }`. The Steps core owes it in each language it ships in. The Steps `root-pin` fixture now expects `refused`.
- Size budget `.` 290 000 → 295 000 bytes (291 620 built). Line pins: `agent.ts` 2551 → 2581, `agent.py` 2675 → 2709.
- **Heartbeat and manifest report protocol `4.3.0`.**

## 1.0.0-rc.5 — 2026-11-27 (protocol 4.0.0)

The fifth release candidate: one contract for every framework adapter (AIR-2231), the OpenAI, Anthropic, Vercel AI SDK and LiteLLM support rebuilt as adapters on it, and the wrapped clients of rc.4 removed. It is also the first release since rc.4, so it carries **AirPrompter's production trust root pin** (#110): the Steps core can verify a production manifest only from this release on, and so can any agent pointed at the production service. The Zapier and n8n integrations get it with their own move to rc.5 (they still pin rc.4). Protocol unchanged. Python moves in lockstep (`1.0.0rc5`). The CLI's version moves with it (lockstep); `cli/src` uses nothing removed here, so tagging `cli/v1.0.0-rc.5` is the release's call.

`1.0.0-rc.1` was once reserved for this contract. That reservation is void: rc.2 to rc.4 shipped first, and a lower version would never be resolved over them, so the contract ships as rc.5 (decided by the orchestrator under the owner's delegation, 2026-11-27).

### An agent pinned to AirPrompter's root learns the signing keys by itself
- **The quick start works as written.** `AirPrompterAgent.start` fetched the root document (the signing keys under the pinned root) only when `sync.rootUrl` was set, so an agent copied from the README (`root: { pinned }` alone) refused every release (`unknown_signing_key`) and served the caller's own prompt forever. Now a pin that is one of AirPrompter's hosted roots (`HOSTED_ROOTS`, matched by key thumbprint, in the environment `root.hostedEnvironment` names, default `prod`) reads that environment's document, `https://api.airprompter.com/roots/prod/root.json` or `https://api.airprompter.dev/roots/dev/root.json`, and logs `root_url_default`. The document is verified against the pin exactly as before: the default changes where it is fetched from, never what is trusted. An explicit `sync.rootUrl` (`root_url`) wins. Any other pinned root (`airprompter dev`, your own service, `staging`) has no default: a runtime that would sync with it fails at `start` with `AgentStartError("invalid_options")` naming the line to add (`sync: { rootUrl: "https://<your service>/roots/<env>/root.json" }`), or, with a vendored bundle or a datastore, starts and logs `root_url_missing`. A dev pin left on `hostedEnvironment: "prod"` (or the reverse) fails naming the right one. A runtime that never syncs (no `apiKey`, `sync.mode: "offline"`, a full root document) is unchanged. The root document is read with `If-None-Match`, and one that is not a root document at all is refused (`root_signature_invalid`) without stopping the pass. `HOSTED_ROOTS` (now frozen) and `hostedEnvironmentOfRoot` are in `/core` (`hosted_environment_of_root` in Python); the Steps subpath's `HOSTED_ROOTS` is the same table. Both READMEs show the production key in full, and a test in each SDK runs the README quick start against the fake control plane (and, in TypeScript, type-checks it) and requires an approved render.

### One contract for every framework adapter (AIR-2231, Python)
- **New `airprompter_agent.frameworks.contract`**, the twin of the TypeScript one and **outside the 1.0 promise**: `acquire_run`, `choose_model`, `settings_for` (a `MappedSettings` with `values`, `unsupported`, `overridden`), `measure_call` / `measure_call_async`, `begin_measure`, `apply_settings`, `instrument_client`, `ADAPTER_EVENTS` (the same event names as TypeScript), the run types. It sits behind the internal module `airprompter_agent.runtime.adapter`, which only the contract may import (`tools/lint_imports.py`).
- **New adapters:** `airprompter_agent.frameworks.openai` and `.anthropic` (`instrument(client, ap, slot=None, model_for=None, now=None)`, `apply_placement`), sync and async clients alike (an async client places with `run.place_async`); `airprompter_agent.frameworks.litellm` (`AirPrompterLiteLLMCallback`, `litellm_metadata(target)` with `target` a rendered prompt, a workflow step or `(run, slot)`, and `litellm_params(placement)`). The rules are the TypeScript ones: approved text in the system position on a copy, the release's model or a decline, sealed settings, one run per request, a `.stream()` helper on a slot-bound client passes through unmeasured, a scope-mode call to another model goes out unobserved.
- **LiteLLM** attributes only by the signed run reference in `metadata["airprompter"]` (`tag` and `runRef`): the entry whose tag matches is read; a reference that does not verify, or names no such entry, files nothing; unsigned metadata and text matching are gone. The call is recorded into the live run that reference names, found by an internal lookup, so it lands on its run whichever thread LiteLLM 1.111 logs on (a sync `stream=True` call logs on a worker thread without the caller's context). LiteLLM logs after the call returns, so with `litellm_metadata((run, slot))` a record that arrives after its run ended is dropped with one `adapter_late_record` log, never a second row; measure in-run calls with `measure_call` at the call site to keep every one. A call sent under another model than the reference's is not counted. Outside any run, `litellm_metadata(rendered)` is a one-call row. The lookup is internal to the adapter contract (both SDKs' run registries gain one read-only function; it never opens, extends or revives a run) and is on no public list.
- **Breaking for the rc line.** Removed with no replacement shim: `ap.wrap`, `ap.attribution_for`, the private `_wrap_hooks`; the `airprompter_agent.integrations` package (`chat_completion`, `chat_completion_async`, `responses_create`, `responses_create_async`, `messages_create`, `messages_create_async`, `litellm_inference`, the old callback); from `airprompter_agent.runtime`: `RenderRegistry`, `request_texts`, `WRAPPED_METHODS`, `WrapHooks`, `wrap_client`, and the `runtime.wrap` module (now `runtime.proxy`, internal). `apply_inference` takes no `model=` and `AppliedInference` has no `skipped`.
- **Log events are renamed as in TypeScript** (`ADAPTER_EVENTS`): the Python `wrap_*` events become `adapter_*` (`adapter_unattributed` now once per method), and `adapter_late_record` is new (a record that arrived after its run ended, dropped).
- **`Rendered.run_bound` and `WorkflowStep.run_bound`** (new, default `False`): set when rendered or resolved inside an open run, so the LiteLLM callback treats a late record as that run's (dropped), never as a second run. A public shape gains a field; TypeScript has no LiteLLM adapter and no twin yet.
- **`ap.begin_observation(attribution, model)`** is public (was `_begin_observation`), and inside a run that pinned the slot it now folds into the run, as `ap.observe` does. New `ap.current_attribution()`.
- **Moving over:** `ap.wrap(OpenAI())` → `instrument(OpenAI(), ap, slot=...)` from `airprompter_agent.frameworks.openai` (or `.anthropic`); `chat_completion(ap, rendered, client, ...)` → the instrumented client inside `ap.run` (or inside `with ap.attribute(rendered):` with no slot); `litellm_inference(rendered)` → `litellm_params(placed)`; `from airprompter_agent.integrations.litellm import AirPrompterLiteLLMCallback` → `from airprompter_agent.frameworks.litellm import ...`.
- **Lint and budgets:** an adapter imports only the contract, its own folder, the standard library and its framework; `core`, `sync`, `runtime`, `telemetry` and the agent import no framework package; `tests/test_package_shape.py` pins `agent.py` at 2517 lines and fails an adapter over 300.

### One contract for every framework adapter (AIR-2231, TypeScript)
- **New `@airprompter/agent-sdk/frameworks/contract`**: the run types and `acquireRun`, `chooseModel`, `settingsFor`, `measureCall`, `beginMeasure`, `applySettings`, `instrumentClient`, `ADAPTER_EVENTS`. Public so a third-party adapter can read it, and **outside the 1.0 promise**: a minor may change it while the LangChain and OpenAI Agents adapters prove its shapes. None of it is on `/runtime`: it sits behind an internal barrel (`runtime/adapter/`) that only the contract may import.
- **New adapters:** `@airprompter/agent-sdk/frameworks/openai` and `/frameworks/anthropic` (`instrument(client, ap, { slot, modelFor })`, `applyPlacement`), and `/frameworks/ai-sdk` (`airprompterMiddleware(ap, { slot, modelFor, version })` for `wrapLanguageModel`). With a slot, each call gets the approved instructions in the system position, the release's model and its sealed settings, and is measured into the run; with no run open it is a one-call run. A call that names another model with no `modelFor` declines the slot (`model_unresolved`, one error row) and goes out unchanged: approved text never runs on a model the release did not pin.
- **Breaking for the rc line.** Removed with no replacement shim: `ap.wrap`, `ap.aiSdkMiddleware`, `ap.attributionFor`; from `/runtime`: `wrapClient`, `WRAPPED_METHODS`, `accumulatorFor`, `WrapHooks`, `RenderRegistry`, `requestTexts`, `hashText`, `aiSdkMiddleware`, `generateResultShape` (now on `/frameworks/ai-sdk`), `AiSdkMiddleware*` types, `ApplyInferenceOptions`; from `/core`: `ambiguousAudienceAttribution`. Matching a call to a prompt by hashing its text is gone: a direct client measures only with a slot or inside `ap.attribute(rendered, fn)`, and passes any other call through unobserved.
- **`applyInference` takes no `{ model }` option and never answers `skipped: "model_mismatch"`**: the adapter decides the model first (`chooseModel`), and a call to another model is declined before settings are applied. The `StreamKind` type on `/runtime` is renamed `RequestKind`.
- **Inside `ap.attribute`, without a slot,** a call to the release's model (or naming none) gets that model and the sealed settings; a call to another model with no `modelFor` goes out unchanged and is **not observed** (`model_unresolved`, logged once), so another model's numbers never count against the version. Under `ap.wrap` such a call was observed: an Azure deployment or a gateway alias now needs `modelFor` to be measured.
- **Log events are renamed and fixed** (`ADAPTER_EVENTS`): `wrap_unattributed` → `adapter_unattributed` (now once per method, not per call), `wrap_inference_overridden` → `adapter_inference_overridden`, `wrap_inference_unsupported` → `adapter_inference_unsupported` (always `settings: { setting, reason }[]`, the AI SDK's included), `wrap_tap_failed` → `adapter_tap_failed`, `wrap_attribution_failed` → `adapter_attribution_failed`; new `adapter_stream_helper_unmeasured` and `adapter_placement_failed`; `wrap_inference_model_mismatch` and `wrap_inference_failed` are gone. Every event carries `adapter` and, where there is one, `slot` and `method`.
- **`asResponse()` hands back an unread response**, in both modes: the body is parsed only when the caller awaits the call itself.
- **New `ap.currentAttribution()`**, so the agent satisfies `InstrumentRuntime`.
- **Moving over:** `ap.wrap(new OpenAI())` → `instrument(new OpenAI(), ap, { slot })` from `/frameworks/openai` (or `/frameworks/anthropic`); `ap.aiSdkMiddleware()` → `airprompterMiddleware(ap, { slot })` from `/frameworks/ai-sdk`; `ap.attributionFor(params)` → `ap.currentAttribution()` inside `ap.attribute(rendered, fn)`. A call that only carried a render's text is no longer matched: give the client a `slot`, or call it inside `ap.attribute`.
- **Lint and budgets:** an adapter imports only `./contract.js` and its own framework (an allowlist per adapter in `scripts/lint-imports.mjs`; LangChain is exempt until AIR-2234); core, sync, runtime, telemetry and the agent import no framework package; an adapter file over 300 lines fails `npm run size`; `agent.ts`'s line count is pinned by `packageShape.test.ts`. CONTRIBUTING.md has *Adding a framework adapter*.
- `ai` 7.0.162 is a pinned devDependency, so CI proves on the real AI SDK that `wrapGenerate` receives the object `transformParams` returned.

### Telemetry uploads under a host's own HTTP client
- **Fixed (TypeScript): telemetry never uploaded under a host's own undici.** Symptom: a `telemetry_flush_failed` log with `reason: "network:fetch failed"` on every flush, and no runs counted. Cause: the telemetry POST set `content-length` itself, and a userland undici installed as the global dispatcher (`setGlobalDispatcher(new Agent())`, which n8n does; reproduced with undici 7.30.2 and 8.12.4) refuses a caller-set one ("invalid content-length header"). The POST now leaves it to fetch, which derives it from the body, so nothing changes on the wire. The n8n node (`integrations/n8n`, pinned to `1.0.0-rc.4`) gets the fix when it moves to rc.5.
- **Python, for parity:** the uploader no longer sets `content-length` either; httpx always derived it, so there is no behaviour change.
- **Guards:** a regression test runs `postSegment`, the spool uploader and `flushTelemetry()` over `globalThis.fetch` under undici 7 and 8 as the global dispatcher against a local listener; a static test in each SDK flags SDK sources that set a client-owned header (`content-length`, `host`, `transfer-encoding`, `connection`, `keep-alive`, `expect`, …) in the usual shapes. `FetchLike` now documents that the SDK sends only end-to-end headers. `undici` 7.30.2 (and 8.12.4 as `undici-v8`) are pinned devDependencies.

### n8n: Report Run records inside a real n8n (AIR-2393)
- **Report Run never recorded in n8n.** n8n installs its own `undici` as the global `fetch` dispatcher, and that undici refuses the explicit `content-length` the SDK's telemetry upload sets (`invalid content-length header`), so the upload held and nothing was counted. `integrations/n8n` now hands the Steps core a `fetch` without that header (`fetch` computes it from the body). The SDK-side fix is to stop setting the header in `telemetry/uploader.ts`; `test/n8n/dispatcher.test.ts` says when the workaround can go.
- **Root Public Key is optional** in the n8n credential: Dev's root is pinned. Production still needs it on `1.0.0-rc.4`.
- **`integrations/n8n/scripts/live-n8n.mjs`** runs the node in a real, headless n8n (installed as a community package) against a live AirPrompter, for the n8n QA test (`integrations/n8n/qa/README.md`).
- **Self-hosted n8n only at launch**; depending on the SDK is accepted (decisions recorded on AIR-2393).

### Steps: the hosted prod root is pinned (AIR-2214)
- **`HOSTED_ROOTS.prod` is AirPrompter's production root** (key id `044af6e8…1793`), exactly as the root ceremony of 2026-11-27 wrote it (`infrastructure/trust/agent-root/prod/root-public.jwk.json` in the service repository). A Steps client pointed at the production service needs no `root` any more and no longer reports `root_not_pinned`. A test checks the real prod root document (`fixtures/hosted-prod-root.json`) against the pinned key, and refuses a document signed by any other root, including dev's. Zapier and n8n get it when they move to the release that carries it.

### Zapier and n8n on 1.0.0-rc.4
- **`integrations/zapier` and `integrations/n8n` depend on `@airprompter/agent-sdk` `1.0.0-rc.4`** (exact pin, registry lockfiles). Both now speak protocol 4.0.0 and refuse 3.x manifests, matching AirPrompter's dev server.
- **The temporary protocol override is removed** (added in #105). The Zapier tests run against the repository's registry at 4.0.0 again: `SERVED_PROTOCOL` is gone from `zapier.test.ts`, `startRegistry` loses its `protocol` option, and `devPlane` / `promoteRelease` in the CLI lose the test-only `protocol` override (`DevPromoteOverrides`). The n8n tests use rc.4's own `FakeControlPlane`, which stamps 4.0.0.

## 1.0.0-rc.4 — 2026-11-25 (protocol 4.0.0)

The fourth release candidate, on protocol 4.0.0 (`protocol/v4.0.0`, #105): hosted (managed) execution is removed from both SDKs, the CLI and the testing kit, and both SDKs read only protocol major 4. The CLI moves with it (`cli/v1.0.0-rc.4`). `1.0.0-rc.1` stays reserved for AIR-2231.

**Upgrade with your server.** rc.4 refuses a 3.x manifest (`protocol_unsupported`), and rc.3 does not read 4.x. Move from rc.3 to rc.4 at the same time as your AirPrompter server starts emitting `4.0.0` manifests. AirPrompter's dev server switches with this release; prod switches with its next release.

### Hosted execution is removed (AIR-2317 slice 4)
- **Breaking for the rc line.** Every agent runs on your own systems, so the managed client goes from both SDKs and the CLI.
- **Protocol 4.0.0.** Both SDKs, the CLI and the conformance harness speak protocol 4.0.0 (`PROTOCOL_VERSION`), read only major 4 (`SUPPORTED_PROTOCOL_MAJORS`), and refuse a 3.x manifest with `protocol_unsupported`. Heartbeats, bundles and spool reports carry `4.0.0`. A service must emit `protocol: "4.x.y"` in the manifest payload for this SDK to load it; see `protocol/CHANGELOG.md` › 4.0.0.
- **TypeScript, `@airprompter/agent-sdk` root:** `ManagedAgent`, `ManagedRunError`, `isManagedRunError`, and the types `ManagedStartOptions`, `ManagedRunOptions`, `ManagedRunResult`, `ManagedRunStream`.
- **TypeScript, `@airprompter/agent-sdk/runtime`:** the same, plus `parseSse`, `MANAGED_SDK_USER_AGENT`, and the types `ManagedCatalogue`, `ManagedSlot`, `ManagedRefusalCode`, `ManagedFetchLike`, `ManagedTarget`. The `runtime/managed/` module is gone.
- **Python, `airprompter_agent` and `airprompter_agent.runtime`:** `ManagedAgent`, `ManagedRunError`, `ManagedRunResult`, `ManagedRunStream`, `ManagedWorkflow`, `MANAGED_REFUSAL_CODES`, `MANAGED_SDK_USER_AGENT`, `parse_sse`. The `airprompter_agent.runtime.managed` module is gone.
- **Variables, managed-only parts (both SDKs):** `stricterSources` (TypeScript `/runtime`) and `stricter_sources` (Python `airprompter_agent`, `.runtime`, `.runtime.variables`) are gone. `VariableSourceError` loses the `"unfenceable"` reason. `planFill` / `plan_fill` take `text` as a string, never null, so a `source: runtime` hint no longer plans a variable the text does not use. `VariableSourceContext.versionId` / `version_id` and `arm` are always set (`string` / `str`, no longer nullable).
- **CLI:** `airprompter pull --tags-only` (the hosted catalogue) is gone.
- **Testing kit:** `FakeControlPlane` in both languages no longer serves `GET …/slots`.
- **Conformance:** the OpenAPI hosted-compatibility section of `run.mjs` and the catalogue section of `live.mjs` are gone with the routes they checked.

### Zapier and n8n on 1.0.0-rc.3
- **`integrations/zapier` and `integrations/n8n` depend on `@airprompter/agent-sdk` `1.0.0-rc.3`** (exact pin, registry lockfiles). They get the pinned hosted dev root, and a new connection's first Report run no longer fails.

## 1.0.0-rc.3 — 2026-11-17

The third release candidate, for the Steps core under Zapier and n8n: the hosted dev root is pinned, and a new connection's first Report run no longer fails. Protocol unchanged. Python has no changes and moves with the version only (lockstep). The CLI moves with it (`cli/v1.0.0-rc.3`). `1.0.0-rc.1` stays reserved for AIR-2231.

### Steps: a new connection's first Report run no longer fails (AIR-2392)
- **Report run waits out a slow first heartbeat.** A Steps session closes with `stop()`, which since rc.2 (AIR-2261) bounds its last pass at `telemetry.stopUploadTimeoutMs`, 2000 ms by default, and aborts whatever is still in flight. A new agent's first heartbeat, which issues the upload grant, takes longer than that on a cold service. It was aborted, so every new Zapier or n8n connection's first report came back as a retryable `unreachable … heartbeat_failed` with nothing recorded (2 of 2 live on dev). The Steps client now gives that pass its own per-request limit (`requestTimeoutMs`, default 8000 ms). It was verified live: a fresh dev agent's first report was accepted after about 3 s. The core agent's default is unchanged.

### Steps: the hosted dev root is pinned (AIR-2392)
- **`HOSTED_ROOTS.dev` is AirPrompter's dev root** (key id `86267aa3…df91`), exactly as the offline ceremony of 2026-09-14 wrote it (AIR-1935). A Steps client pointed at the hosted dev service needs no `root` any more. `HOSTED_ROOTS.prod` stays empty, so the production service still reports `root_not_pinned`, because its root ceremony has not run yet. A test checks the real dev root document against the pinned key and refuses a document signed by any other root.

### Zapier and n8n depend on the published SDK
- **`integrations/zapier` and `integrations/n8n` now depend on `@airprompter/agent-sdk` `1.0.0-rc.2` from npm** (pinned exactly; it ships `/frameworks/steps` and `ap.reportRun`), instead of `file:../../sdk-typescript/packages/sdk`. Their `.npmrc` (`install-links`) and n8n's `prepare:sdk` are gone, and building either one no longer needs the SDK built first.

## 1.0.0-rc.2 — 2026-11-16

The second release candidate. `1.0.0-rc.1` is kept for AIR-2231 (the adapter contract), which publishes the candidate after this one; npm and PyPI list rc.2 first until then. Protocol unchanged. The CLI moves with it (`cli/v1.0.0-rc.2`).

### `stop()` sends the last runs (AIR-2261, TypeScript and Python)
- **`stop()` uploads what it ends.** After ending open runs and closing the windows it makes one upload pass (a resident host's own uploader, `flushTelemetry()` on the memory sink), bounded by the new `telemetry.stopUploadTimeoutMs` / `TelemetryOptions.stop_upload_timeout_ms` (default 2000 ms from the call, `0` skips). It waits for an uploader pass already in flight first, so that pass cannot hide the last segment. At the bound TypeScript aborts every request the runtime has in flight, heartbeat and grant included (`FetchLike` and `UploadSegment` take an optional `signal`, `SpoolUploader.runOnce({ signal })`, `postSegment({ signal })`); Python leaves the pass on a daemon thread. Neither holds the process's exit; what did not go stays for the next start, and a pass that sends nothing logs `stop_upload_held`. No pass with `upload: false` or a directory spool this process does not upload. Before this, a short-lived process's last runs waited in the spool until the next start.
- **TypeScript: a `flushTelemetry()` after `stop()` waits for the flush `stop()` started**, so it cannot report `nothing` while that one is putting rows back. Flushes on the request path still never wait on each other.
- **Steps: `timedFetch` keeps the caller's `signal`** beside its per-request timeout, so the stop bound reaches Zapier and n8n requests.
- **`unknown_signing_key` says what to check:** every log event with that reason carries a `hint` naming the root's keys, the service, `hostedEnvironment` and `sync.rootUrl`.
- **Size budget:** `.` 275,000 → 285,000 bytes.

### Steps: one core for Zapier and n8n (AIR-2405, TypeScript)
- **New subpath `@airprompter/agent-sdk/frameworks/steps`** (outside the 1.0 promise for now): `createAutomationClient` and its contract (`AutomationClient`, `AutomationError`, `RolloutCursor`, `RolloutEvent`, …), `slotsOf`, `variablesOf`, `rolloutChanges`, `usageFrom` (token usage from the shapes model steps return), `runReportOf`, `errorClassOf`, `kvAutomationDatastore`, `seedDatastoreFromBundle`, and the trust helpers (`HOSTED_ROOTS`, `distributionKeyFor`, `connectionLabel`, `timedFetch`). It was `src/core/` in both integrations, byte-identical; they now import the SDK only through this subpath (`npm run lint:imports` checks `integrations/*`). Report run goes through `ap.reportRun` alone: the `ap.explain` + `ap.report` fallback is gone. Own size budget; the root entry is unchanged. Python follows in AIR-2406.
- **New in `/core`: `diffReleases(previous, next)`**, the per-slot change between two content-free release snapshots (`current`, `new_version`, `rolled_back`, `ab_started`, `ab_ended`, `dial:<weights>`, `disabled`, `enabled`, `removed`). The Steps trigger's events use it. TypeScript only for now (AIR-2406).

### A run reported by a later step (Zapier, n8n)
- **New: `ap.reportRun(runRef, { inputTokens?, cachedInputTokens?, outputTokens?, error?, latencyMs?, model?, slot? })`** (TypeScript). A prompt rendered in one stateless invocation (`render()` outside a run writes no row) is counted by a later invocation that holds only its `runRef` and the same Agent key or `runRefSecret`: one ordinary one-call run row, `count` 1, on the slot, version, arm and audience the reference carries, whatever release the reporting process holds. `error` takes an error class name or anything `classifyError` reads; only the class is written. With no `latencyMs` the row takes the time since the render's minute, an upper bound. Returns false and writes nothing for a reference that does not verify, a `slot` it does not name, several entries with no `slot`, or a value out of range. No protocol or row change, so Python is unchanged: `ap.explain` plus `ap.report` write the same row there.

### Zapier app (new, `integrations/zapier`, not published)
- **AirPrompter Agents for Zapier**: Get Prompt, Report Run and the Rollout Changed trigger over `@airprompter/agent-sdk`, with an agent Update key. The signed release is kept in `z.cache` (sealed to a key derived from the Update key), verified on every load, and served while AirPrompter is unreachable until the manifest's lease runs out. Its platform-agnostic core (`src/core`, `createAutomationClient`) imports nothing from Zapier. CI runs it against `airprompter dev`.

### n8n nodes (new, `integrations/n8n`, not published)
- **AirPrompter Agents for n8n** (`n8n-nodes-airprompter`): the AirPrompter node (Get Prompt, Report Run) and the AirPrompter Trigger (polling: new version, A/B start/end, dial-up step, rollback, disable) over `@airprompter/agent-sdk`, with an agent Update key. The signed release is kept on the n8n side — the n8n user folder when self-hosted, workflow static data without a disk — sealed to a key derived from the Update key, verified on every load, and served while AirPrompter is unreachable until the manifest's lease runs out. A vendored `.apbundle` seeds fully offline installs. Built on the same platform-agnostic core as the Zapier app (`src/core`, byte-identical). CI runs it against `airprompter dev`.

### Runs: several prompts in one request (AIR-2242)
- **Python gets the run session** (`airprompter_agent.runtime.run`): `with ap.run(...) as run:` and `async with ap.run(...) as run:` from one object, `run.place` (sync sources only) and `run.place_async`, `run.run_ref`, `set_tags`, `slot_for`, `decline`, `record_model_call(..., tools_observed=)`, `record_tool_call`, `end(error_class=None, interrupted=False)`, `ap.open_run`, `ap.current_run`, `ap.with_run`, `ap.explain`, and `ap.feedback(..., slot=)`. The same rows, rules and review fixes as TypeScript.
- **Python: a start with nothing promoted no longer raises.** It runs at generation 0 and `place` answers `passthrough no_verified_release`, as TypeScript has since S0. A missing subject is a fresh id per call, never the instance id, unless the experiment's `subjectKey` is `instance`.
- **A run holds several slots.** Each slot pins one version at its first `place`, and the run writes one run row per slot when it ends: `count` 1, `modelCalls`, tool counts and summed tokens, with `agentRun` 1 on the first row only, plus a `step` row per named step. This closes the rc.0 gap where `RunSession` wrote `modelCalls: 1` and `agentRun: 1` on every slot.
- **Breaking: `RunSession.id` is gone.** `run.runRef` is always a string, a getter that grows one entry per slot and keeps one run id. `RunInput.resume` takes a run reference. LangChain's graph state key is now `airprompter_run_ref` (was `airprompter_run_id`).
- **New on `RunSession`:** `setTags` (late tags for later slots), `slotFor(slots, name)`, `decline(slot, "model_unresolved")`, `step` and `outputText` on `recordModelCall`, `step` on `recordToolCall`, and `end({ interrupted: true })`, which parks a run for a resume in the same process.
- **`ap.feedback` files on every entry of a reference** unless `{ slot }` names one. `{ model }` on a reference with several entries needs `{ slot }`. **`ap.explain(runRef)`** decodes a reference.
- **The direct path joins a run.** Inside `ap.run`, `ap.prompt` and `ap.workflow` resolve through the run's pin, `ap.prompt`'s rendered `runRef` is the run's, and `ap.observe` folds into the run, so one request counts once.
- **The idle sweep** writes `interrupted` for a run no record failed (it wrote `ok`), runs at the edges of `invoke()` on serverless hosts, and holds at most 10,000 open runs.
- **The heartbeat's `runCounters.passthrough`** counts each passthrough reason once per slot per run, plus `unmapped_step` and `slot_not_in_release`.
- **LangChain:** a model the middleware cannot build writes one `model_unresolved` error row per run.
- **Size budgets:** `./runtime` 215,000 → 260,000 bytes, `.` 265,000 → 275,000.
- **Protocol 3.1.0: window rows v5, step rows v2.** Both gain a required `toolsReported`, true when the writer saw the row's tool calls, so `tools.calls: 0` means none ran. `usageSource` and `toolsReported` join the window key and the step key, so a `reported` run and an `unavailable` run in one minute land in two rows. `recordModelCall` takes `toolsObserved`, which LangChain sets on every call. A cut-over: old row versions are neither written nor read. See the [protocol changelog](protocol/CHANGELOG.md).

## 1.0.0-rc.0 — 2026-11-04 (protocol 3.0.0, Python 1.0.0rc0)

The release candidate for 1.0.0, published beside `latest`: `npm install --save-exact @airprompter/agent-sdk@1.0.0-rc.0`, `pip install "airprompter-agent==1.0.0rc0"`. Pin every package to the candidate, satellites included: an unpinned datastore installs the 0.x release, which brings the old split packages in beside the SDK. npm's default range, `^1.0.0-rc.0`, also matches later candidates, and a later candidate removes `ap.wrap`. pip's `--pre` opens prereleases on every dependency; `uv pip install` resolves the same pins with no flag. The CLI candidate is the GitHub pre-release `cli/v1.0.0-rc.0`; `@airprompter/cli` stays off npm. This is the version a dev environment on protocol 3.0.0 installs until 1.0.0.

Both SDKs speak protocol 3.0.0 and no other. See the [protocol changelog](protocol/CHANGELOG.md) for the wire.

### Known gaps
- **`RunSession` reports `modelCalls: 1` and `agentRun: 1` on every slot** (TypeScript), however many model calls a run makes. A later candidate records what the run did.

### One package per language
- **Breaking: install one package.** `@airprompter/agent-core`, `-sync`, `-runtime` and `-telemetry` are folded into `@airprompter/agent-sdk`, and `airprompter-agent-core`, `-sync`, `-runtime` and `-telemetry` into `airprompter-agent`. Nothing new is published under the old names.

  | Before | Now |
  | --- | --- |
  | `@airprompter/agent-core` | `@airprompter/agent-sdk/core` |
  | `@airprompter/agent-core/testing` | `@airprompter/agent-sdk/testing` |
  | `@airprompter/agent-sync` | `@airprompter/agent-sdk/sync` |
  | `@airprompter/agent-runtime` | `@airprompter/agent-sdk/runtime` |
  | `@airprompter/agent-telemetry` | `@airprompter/agent-sdk/telemetry` |
  | `@airprompter/otel-bridge` | `@airprompter/agent-otel/exporter` |
  | `airprompter_agent_core` | `airprompter_agent.core` |
  | `airprompter_agent_sync` | `airprompter_agent.sync` |
  | `airprompter_agent_runtime` | `airprompter_agent.runtime` |
  | `airprompter_agent_telemetry` | `airprompter_agent.telemetry` |
  | `airprompter_agent_telemetry.otel` | `airprompter_agent_otel.exporter` (distribution `airprompter-agent-otel`) |

- **Breaking: the TypeScript root exports a list, not everything.** `@airprompter/agent-sdk` exports `AirPrompterAgent`, its option and result types, and the hosted client. Every other name moved to its subpath: `import { publicJwkOf } from "@airprompter/agent-sdk/core"`.
- **`@airprompter/agent-otel` and the `@airprompter/datastore-*` packages take the SDK as a peer** at the same version, so an application holds one copy. The Python satellites pin `airprompter-agent` exactly.
- **Python extras moved to the one distribution:** `kms`, `vault`, `keyring`, `openai`, `anthropic`, `litellm`.
- **`httpx` is bounded below 1.0** (`>=0.27,<1`) in `airprompter-agent` and `airprompter-agent-otel`: its 1.0 prereleases take no `timeout` on `Client`, and `start()` needs it.
- **`SDK_VERSION` has one source per language:** written from `packages/sdk/package.json` at build, read from the installed distribution's metadata in Python (`0+unknown` when the source runs with no metadata beside it).
- **The import lint in both languages holds a layer to another layer's package,** never a module inside it.
- `version-lockstep.mjs` and `version_lockstep.py` read a prerelease in either form, `1.0.0-rc.0` or `1.0.0rc0`.
- `release.yml` publishes a prerelease under the npm dist-tag `next` and marks its GitHub release a pre-release.
- `tag-release.yml` and the verify action accept a prerelease tag such as `cli/v1.0.0-rc.0`. Conformance and protocol tags stay final-only.

### Added
- `runRefSecret` and `runRefPreviousSecrets` on `start()` (Python: `run_ref_secret`, `run_ref_previous_secrets`). A run reference now works on any instance of an agent and target; the key derives from the secret, else the Agent key.
- `recordRun` and `recordStep` on `SpoolWriter` (Python: `record_run`, `record_step`), and the `RunTotals`, `StepTotals`, `RunDimensions`, `TokenTotals`, `StepRow` and `STEP_BOUNDS` exports.
- `step` on `ap.report`, `ap.observe` targets and `ap.attribute`; `toolCalls` on `ap.report` and `ap.observe` (Python: `tool_calls`).
- `newRunId`, `runRefKeyFrom` and the `RUN_REF_*` bounds; `servableSlots`, `servableExperiments`, `servableOverrides`; `frozenExperiment`; `SUPPORTED_CAPABILITIES`; `capabilitiesImplemented`; `HostedEnvironment`; `TARGET_SLUG`; `AGENT_ID`; `countOf`; `SLOT_TAG`, `WINDOW_STATUSES`, `STEP_STATUSES`, `USAGE_SOURCES`, `ERROR_CLASSES`.
- `slotHashes`, `carriedPayloads`, `optionalPayloads`, and `carrying` and `absentRequires` on `verifyManifest` (Python: `slot_hashes`, `carried_payloads`, `optional_payloads`, `carrying`, `absent_requires`).

### Changed
- **`artifactId` is required on `ap.report`, `ap.observe` targets and spool observations** (Python: `artifact_id`). `ap.report` logs `observation_dropped` and drops a row it cannot write; it never throws.
- **Telemetry never replaces a model result:** a failure to record is logged, and `ap.observe` returns the result or re-raises the provider's own error.
- **`Target` is any lowercase slug**, and `start()` refuses anything else, or an `agentId` that is not an identifier, with `invalid_options`. `HostedEnvironment` names a deployment.
- **`RunRefFacts` holds `runId` and `entries`.** `parseRunRef` takes one key or a list.
- **An override this SDK cannot serve:** if an arm loses the override of the experiment's own tag, or the `subjectKey` is unknown, the host sits the experiment out (base text, arm `none`, bucket null); an unmet override of another tag goes alone. An experiment with every arm disabled stops a host that sits it out, and a pinned run.
- **An audience selector this SDK cannot read loads and matches nothing.** An unknown `audienceId` and a fingerprint mismatch stay refused.
- **`experimentConflict` refuses an arm-scoped disable with no `experimentId`**, and `status().ramps[].tag` is never null.
- **Spool uploaders strip unknown fields, skip rows they cannot read and count those lines in a `dropped` row's new `lines` field.** Only corruption quarantines a segment. `inspectSegment` returns `skipped`, `stripped` and `payload`. Status is a closed list per row type; a later value is skipped, and a member of the other row form is refused.
- **A spool writer drops a bad observation** with `telemetry_tag_invalid` and its siblings, so no writer input can quarantine a segment. A tag carrying `#N` is one of them.
- **`airprompter dev`, `--environment` and every other target option take a slug.** `telemetry validate` reports what an uploader would clean up.
- **Python `healthz` at generation 0 is `degraded`**, as TypeScript's is.
- **`pullBundle` and `airprompter pull` carry every payload a release names**, including a slot this SDK cannot serve, and take a release with a capability they lack. `store.load` treats a missing payload named only under `requires` as an absent slot, so a host that gains a capability comes up serving and a sync picks the slot up at the same generation, trying once. A bundle host picks it up at its next generation.
- **A manifest refused for a capability still delivers its disables**, on a sync pass, a bundle or a datastore read. They stack on the active release's own, and the next refused manifest replaces them. `onDirectives` takes `{ reduceOnly: true }` on that path (Python: `reduce_only`).
- **`store.stage` refuses any entry whose name is not a content hash or whose bytes do not hash to it**, referenced or not.
- **`ap.feedback` returns false for a token that is not a string.**
- **`airprompterd`'s fallback report fills every field the heartbeat requires**, and `report.required` in the spool manifest equals the heartbeat's list minus `spool`.
- **`airprompter telemetry validate` reports what an uploader would strip or skip**, and says `would not ship as written`.

### Removed
- `protocolAtLeast`, `AUDIENCE_CAPABILITY`, `AUDIENCE_PROTOCOL_VERSION`, `experimentForTag`, `experimentsOf`, the `experiment` manifest member and `ManagedCatalogue.experiment`, in both SDKs (Python: their snake_case names).
- `onLeaseExpiry` and all halt behaviour: `status().onLeaseExpiry`, the `lease_expired` value of `RenderRefusedError` and `UnavailableReason`, and the healthz reason `lease_expired_halt`. A lapsed lease reports stale, degraded with reason `lease_expired`, and keeps serving.
- The healthz `failing` level and the 503 answer: no rule stops an agent from serving.
- `Disabled.arms` as an input. Arm-scoped disables are per experiment; the status and heartbeat view stays flat.
- The `sync.mode: "daemon"` refusal.

## 0.6.0 — 2026-11-04 (protocol 2.0.0)

TypeScript only. The Python SDK stays at 0.5.0 until AIR-2242 brings the same run session to it. No schema, vector or wire byte changed.

### Added
- `@airprompter/agent-sdk/frameworks/langchain`: `airprompter(ap, { slots })`, middleware for `createAgent`. It runs the agent on the approved prompt and model, and counts one request as one run. The root import never loads LangChain. List it last in `middleware`.
- A run: `ap.run(input, fn)`, `ap.openRun`, `ap.currentRun` and `ap.withRun`. One run holds one version per slot, a disable applies at the next `place`, and a run with no activity for `runIdleTimeoutMs` (default 15 minutes) ends by itself. A run's calls recorded through `recordModelCall`, as the LangChain middleware does, write one row with `count` 1, the run's total tokens and its wall-clock latency. `ap.prompt` plus `ap.observe` still count per call, inside a run or not, until AIR-2242.

### Changed
- **`start()` no longer throws `no_verified_release`.** With nothing promoted an agent starts at generation 0, logs `started_without_release` with the control plane's answer, keeps syncing, and takes the first promotion with no restart. Plain `ap.prompt(...).render()` has no prompt to fall back on, so it now throws at the first render instead of at start.
- **`healthz` at generation 0 is `degraded`, not `failing`**, so a liveness probe does not restart a working agent on a 503.
- **An absent subject is a fresh id per call, not the instance id.** Before, a small fleet could never reach a 5 % arm, because it split instances, not users. A call with no subject no longer sticks to one arm: pass a subject for that. `subjectKey: "instance"` still splits by instance.

## 0.5.0 — 2026-10-07 (protocol 2.0.0)

### Changed
- Audience targeting has one capability, `audience`, and one selector shape. Tag conditions require an explicit `is` or `contains` operator and combine with implicit AND semantics.
- The first heartbeat advertises audience support without registration. Names-only registration begins after the authenticated service response echoes protocol 2.0.0 and the capability.
- Targeted manifests from the unpublished draft protocol are refused. Non-targeted major-zero manifests remain readable.

## 0.4.1 — 2026-10-06 (protocol 1.1.1)

### Added
- Hosted `ManagedAgent` clients accept process and per-run arbitrary tags, match signed audience selectors locally, and transmit only opaque audience ids.
- A catalogue that advertises `catalogue_generation` makes hosted runs carry its signed generation. A stale catalogue refusal refreshes `/slots`, recomputes audience membership from current local tags, and retries once; older services remain compatible because their catalogues do not advertise the field.

### Fixed
- Workflow step telemetry such as `onboarding.flow#1` now passes the shared protocol, TypeScript, and Python validators.
- Hosted clients preserve workflow telemetry and catalogue-refresh behavior introduced in this release line.
- All-device audiences remain server-derived; managed clients submit only locally matched tag audiences.

## 0.4.0 — 2026-10-06 (protocol 1.1.0)

### Added
- Local arbitrary-tag audiences with case-sensitive `is` and `contains` predicates. Every condition must match; tag values stay on the host and only registered tag keys are reported.
- Artifact-aware protocol-v3 telemetry windows and signed run references preserve Team prompt identity, audience membership, model, and original run minute for delayed feedback.
- Feedback accepts an actual-model override so ratings merge into the same window when a provider call overrides the prompt's configured model.

### Changed
- This unpublished draft introduced capability negotiation for audience targeting; protocol 2.0.0 replaces the draft contract before production release.
- npm and PyPI packages remain lockstep at SDK 0.4.0.

## CLI 0.3.0 — 2026-10-03 (SDK 0.3.0, protocol 0.3.4)

- Ships the CLI changes documented under SDK 0.3.0 as four signed single-file executables. The daemon now ships telemetry only; `status`, `doctor`, `unlock`, `rollback` and `policy` use the local store and daemon discovery file. Operators upgrading from CLI 0.1.0 must remove the retired release-serving daemon flags and `dev --daemon`.
- The verify action can be pinned to `action/verify@cli/v0.3.0`.

## 0.3.0 — 2026-09-28 (protocol 0.3.4)

The daemon ships telemetry and nothing else; every process loads its own release — from its store, from the
customer's datastore (new in this release), or from a vendored bundle. 0.2.15 was never published: its changes are
listed here.

### Removed — breaking
- `sync.mode: "daemon"` (`SyncOptions(mode="daemon")`) and `sync.daemonSocketPath` (`daemon_socket_path`): `start()` refuses them with `AgentStartError("invalid_options")`. A process in daemon mode took its release from `airprompterd` and skipped the rest of start-up, so a datastore given to it was never read — the report behind this release was "Europe loads its release from the daemon, and the SDK will not also hydrate that process from the datastore". Such a process now boots like any other: its own store, then the datastore, then the vendored bundle, then its own sync.
- The daemon client: `DaemonClient`, `DaemonError`, `isDaemonError`, `daemonSocketPath`, `DAEMON_MAX_LINE_BYTES`, `UNIX_SOCKET_PATH_MAX` and the `Daemon*` types from `@airprompter/agent-sync` and the facade; `DaemonClient`, `DaemonError`, `DaemonHello`, `daemon_socket_path`, `DAEMON_MAX_LINE_BYTES` from `airprompter_agent_sync` and `airprompter_agent`. `ReleaseSource` and `storageProtection` lose `"daemon"`; `hydrate()` / `applyBundle()` lose the `daemon_attached` refusal.
- `status().daemon` is replaced by `status().telemetry` (below); the healthz document's `daemon` field is replaced by `telemetry`, and its `daemon_detached` reason by `upload_daemon_stale`.
- `airprompterd`'s socket and its operations (`hello`, `slot`, `status`, `sync`, `unlock`, `rollback`, `policy`, `healthz`, `upload`). `airprompter daemon` refuses `--root`, `--hosted-environment`, `--root-url`, `--edge-pointer-url`, `--poll-seconds`, `--socket` and `--apply-policy` by name; `airprompter dev --daemon` is refused; `status`, `unlock`, `rollback`, `policy` and `doctor` lose `--socket` and act on the host's store directly.

### Migration
- A process that ran with `sync.mode: "daemon"`: drop the option. With an Agent key it syncs itself (`resident`); without one it hydrates from the customer's datastore (`datastore: { store, region }`, `docs/datastore.md`) or serves a vendored bundle. Keep `airprompterd` running for telemetry, with the removed flags dropped, on the same state directory.
- The deploy manifests in `deploy/` are updated; their liveness probe is `airprompter status --require-daemon`.
- `airprompter unlock` / `rollback` / `policy set` change the host's store; a process started afterwards serves the change, a running one keeps what it loaded until its own `ap.unlock()` / `ap.rollback()` / `ap.setApplyPolicy()`, the update window or the hook moves it — or, across a fleet, a rollback in the datastore reaches its next `hydrate()`.

### Added
- The telemetry daemon (`protocol/daemon.md`, draft 3): `airprompterd` publishes `<store dir>/daemon.json` (`schemas/daemon.schema.json`: pid, version, the spool folder it scans, the sink, how its uploads are going; mode 0600, refreshed every minute, deleted on a clean stop), ships the segments SDK processes write there to AirPrompter or — with `--upload-sink otlp` — to your collector, and holds no store, no store key and no socket. `--spool-dir` moves the folder. One daemon per agent and target, as before.
- Segment manifests (`protocol/spool-format.md`, draft 3; `schemas/spool-manifest.schema.json`): both SDKs write `seg-….manifest.json` beside every segment they close — its size, SHA-256 and row count, the writer's scope, and its heartbeat report without `spool` (`DirectorySink`'s `manifest` option). The uploader leaves a segment whose manifest names another agent or target alone, quarantines a segment that no longer matches its manifest together with it, waits a minute for a manifest before shipping a segment without one (a third-party writer, an SDK before 0.3.0), sweeps orphan manifests, and hands the writer's report to `grantFor(instanceId, report)` — so the daemon obtains each writer's grant with that writer's own report, and a runtime that never talks to AirPrompter (hydrated from the datastore, no key) appears in the fleet view as what it is. `SpoolUploader` takes `scope`, `manifestGraceMs` / `manifest_grace_ms` and `onPass` / `on_pass`; `UploadSegment.report`; `status().foreignSegments`. Manifest and discovery helpers (`readDaemonDiscovery`, `writeSegmentManifest`, … / `read_daemon_discovery`, `write_segment_manifest`, …) are exported from the telemetry package.
- Where the spool goes: `telemetry.spoolDir` (`TelemetryOptions(spool_dir=…)`), else `AIRPROMPTER_SPOOL_DIR`, else the folder a live daemon publishes, else `<store dir>/spool/telemetry`. While a live daemon ships that folder a process runs no uploader of its own; when the daemon stops or its file goes stale (ten minutes) a process with a key takes the upload back — re-checked every minute both ways, or now with `ap.checkTelemetryDaemon()` / `ap.check_telemetry_daemon()`. `status().telemetry` says which folder, where it came from, who uploads and how the daemon looks; healthz reports `upload_daemon_stale` when the daemon went stale and nothing here uploads instead. A daemon that ships nothing (`sink: "none"`: no key, no collector) never takes the upload from a process that can.
- `airprompter status` works on a host with no store (the daemon's own container) and never creates one; it reports the daemon from `daemon.json` and exits `1` when the file is stale — with `--require-daemon`, when there is none. `airprompter doctor` checks the file (live, this scope, its folder writable).
- Your datastore carries the release (T40, TypeScript and Python): the puller writes every sealed release into a datastore the application already runs, and every runtime hydrates from it — the release, its dial-up percentages and ramp, the fleet's rollback, the region. Two layers, so any backend can join: `KvStore` (four operations — `get` with an opaque version, a conditional `put` (`ifAbsent` / `ifVersion`), `list` by prefix, `delete`; no transactions) and `kvReleaseDatastore(kv)` / `kv_release_datastore(kv)`, the SDK's `ReleaseDatastore` over any `KvStore` in one shared format (`protocol/datastore-format.md`), so a Python puller and a TypeScript runtime share one bucket. `MemoryKvStore`, `fsKvStore` / `FileKvStore` and `MemoryReleaseDatastore` ship in `agent-sync`. `docs/datastore.md`.
- Three optional adapters, one per language, bundling no client library: `@airprompter/datastore-s3` / `airprompter-datastore-s3` (S3's `If-None-Match` / `If-Match`; MinIO and R2 too), `@airprompter/datastore-postgres` / `airprompter-datastore-postgres` (one table; `INSERT … ON CONFLICT`, versioned `UPDATE`s; `pg`, Neon, psycopg 3, psycopg2), `@airprompter/datastore-redis` / `airprompter-datastore-redis` (atomic Lua writes, a sorted-set index, one cluster hash tag; `redis`, `ioredis`, redis-py). The TypeScript and Python adapter for a backend use the same table, keys or objects.
- `checkKvStore` / `check_kv_store`: the contract an adapter proves against a live backend — conditional writes, exact prefixes (no `%`, `_`, `*`, `?` or `[` is a wildcard), large and non-ASCII values, and racing writers (exactly one of N wins). CI runs it for all three adapters in both languages against live Postgres, Redis and an S3 endpoint, plus a cross-language test: releases and a rollback the TypeScript adapter wrote hydrate a Python runtime through the Python adapter, for every backend.
- `pullToDatastore` / `pull_to_datastore`: the puller around the datastore — the edge state and newest generation read from it, the sealed release written back with a content-free `rollout` summary, then the edge state (never before its release). `AirPrompterAgent.start({ datastore: { store, region, pollSeconds } })` hydrates from it after the host's own store and before the vendored bundle; `ap.hydrate()` re-reads it; `status().datastore` reports it. Every record is verified through the same chain as OTA; a record from a newer format is refused, never served.
- Fleet rollback held in the datastore: `rollbackDatastore` / `rollback_datastore` names an older release and the generation it steps down from; every runtime that hydrates next steps down (verified, stamped as a forced downgrade) and holds the newer generations back until a later promotion or `clearDatastoreRollback` ends it. Written only if the rollback is still what was read — a racing operator gets `conflict`. An older release with no rollback in the datastore is still refused.
- Regions: every release and rollback is keyed by region; a region with releases of its own serves them, one without reads the global ones; a regional rollback binds that region, a global one every region without its own.
- `pruneDatastore` / `prune_datastore` keeps the newest N releases and the one a rollback names. `SlotStore.holdBack` / `releaseHold` (`hold_back` / `release_hold`) set and clear the store's existing `heldBackBelow` for the datastore's rollback; no store-format change.

### Changed
- Publish size budgets: `@airprompter/agent-sync` 220 KB (was 160) — the KV layer, the record codec and the adapter check; `@airprompter/agent-sdk` 260 KB (was 240) — the datastore hydration.

### Fixed
- Every npm package stopped shipping `dist/esm/.tsbuildinfo` — TypeScript's incremental-build cache, in every tarball since the packages split (37 KB in most, 168 KB in `datastore-s3`). `scripts/install-alone.mjs` fails a tarball that carries a build cache, a source tree, a test or no LICENSE.
- The release workflow can be re-run after a partial failure: a version already on npm or PyPI is skipped instead of failing the run before the rest of the version goes out (a new npm package's first version must be published by hand before npm accepts a trusted publisher for it; `release.yml` says how).
- The Node filesystem port's `listRecursive` returned directories as well as files; it returns files only, as the port documents and as `MemoryFs` and the Python port always did (`SlotStore.listSlotFiles` no longer lists `payloads`).

## 0.2.14 — 2026-09-17 (protocol 0.3.4)

### Added
- `airprompter rollback`: the previous release on this host live again, now and offline — the store's other slot, through the daemon when one runs. A step below the stored generation is a forced downgrade, recorded and reported on the next heartbeat, and sync holds the newer generation back until the control plane moves past it. The README and `docs/change-control.md` had named the command since the first release; it exists now.
- `fileKey(path, fs?)` takes the filesystem port the store uses, and the facade passes its `fs` option through, so an application running the store on a memory or custom filesystem keeps the key file there too; the vendored bundle path is read through the same port.

### Changed
- Every source file opens with a header that says what the file is for and shows one usage example (CONTRIBUTING.md › File headers); `scripts/check-headers.mjs` enforces it in CI.

### Fixed
- A local rollback (`SlotStore.rollbackLocal` / `rollback_local`, `ap.rollback()`, `airprompter rollback`) is refused while the other slot holds a STAGED release — flipping to it was a silent unlock, not a rollback (`release_staged`) — and when the host has only ever held one release (`no_previous_release`, where the error used to say `slot_corrupt`).

## 0.2.13 — 2026-09-17 (protocol 0.3.4)

### Changed
- The heartbeat's `catalog.variables` is sent whenever the active release was sealed at protocol ≥ 0.3.4 — an empty list when the application registered no source. An empty list is a report ("I fill nothing"); an absent key says nothing, and the service counts only reporting instances in "filled on X of Y", so a 0.3.4 fleet with no sources now reads as uncovered rather than unknown.

## 0.2.12 — 2026-09-17 (protocol 0.3.4)

### Added
- Protocol 0.3.4: a slot variable's `default` (an optional `operator` variable's last resort, rendered by `renderTemplate` / `render_template` when neither the call site nor a source supplies a value — `defaultOf` / `default_of` say where one counts) and `source` (`caller` | `runtime`); both digest-bound when present. `SlotVariable` carries them in TypeScript (`ManagedSlot.variables` too); the Python projection agrees; the trust vectors seal both. In managed mode a `source: runtime` variable is filled from the registered source before the run is posted, required or not.
- The heartbeat reports `catalog.variables`: the names this application can fill from its registered sources (`ap.variables.names()`), never a value — sent only once the active release was sealed at protocol ≥ 0.3.4 (`protocolAtLeast` / `protocol_at_least` in core), because a service at 0.3.3 refuses the whole heartbeat over the unknown key. Upgrading the SDK ahead of the service is safe.
- `airprompter dev`: `variables:` front matter takes `name=default` (an optional operator variable's default; never empty, no comma in it), `name~` (filled by the application's source), `name!~` / `name?~` and `name~=default`; a default on a required or end-user variable is refused as the schema refuses it, and a name outside the grammar is an error rather than a variable called `name~`.

### Changed
- Precedence at render is now the full ladder: the call site's value → a registered source → the declared default → empty (optional) or `MissingVariableError` (required). `plan_fill` / `planFill` are unchanged: a default is applied by the render itself, so a source is still consulted first for a variable the text uses.

## 0.2.11 — 2026-09-17 (protocol 0.3.3) — the Python SDK catches up with 0.2.10; TypeScript republished unchanged to keep the lockstep

### Added (Python)
- Variable sources: `AirPrompterAgent.start(variables=...)` and `ap.variables.provide(name, value_or_source)` / `revoke(name)` — a literal, a `VariableSource(resolve, trust, timeout_seconds, max_bytes)` (2 s and 64 KiB unless given; `DEFAULT_SOURCE_TIMEOUT_SECONDS`, `DEFAULT_SOURCE_MAX_BYTES`), or that as a mapping — with the same precedence, the same "consulted only when this version's text uses it", and the same stricter-trust fencing as TypeScript (`variable_source_trust_stricter` logged once per slot and name).
- `render()` is synchronous and RUNS a plain-callable source — on a daemon thread of its own, all sources at once, each under its own timeout measured from the moment the render dispatched it, the first failure ending the render — holding none of the agent's locks; a source that ignores its timeout keeps its thread until it returns but never holds up the interpreter's exit. A coroutine-function source is refused with `VariableSourceRequiredError` (use `await ap.prompt(tag).render_async(...)`, which awaits those and runs plain callables on a daemon thread — never the loop's default executor); a plain callable that hands back a coroutine is awaited there too. The managed client is synchronous throughout, so it refuses a coroutine-function source by name. Failures are `VariableSourceError(tag, variable, reason)` (`threw` · `timeout` · `too_large` · `not_text` · `empty` · `unfenceable`), plus `variable_source_failed` in the log and one content-free `render_missing_variable` error row under the slot's tag. The slot is captured before any source runs, so a release activating mid-lookup never mixes generations.
- `ap.prompt(tag).needs(values)` and `AgentStatus.variables` (`{"sources": [...], "unsourced": [{"tag", "arm", "names"}]}`), from declarations alone.
- `ap.workflow(tag)` returns a `WorkflowHandle` (a `Workflow`) with `render_step(step_id, values)` / `render_step_async`; `ManagedAgent.start(variables=...)` and `agent.needs(tag, values)` fill required declared variables before a hosted run is posted, an `end_user` source for an `operator`-declared variable refused before any lookup (`unfenceable`).
- `ReleaseResolver.render_text()` (one render path for prompts and steps; `render()` takes `fenced=` and an already-decoded `text=`); `placeholders_of(text)` in `airprompter_agent_core`; `MissingVariableError.code` / `UnknownVariableError.code`.
- `airprompter_agent_runtime.variables` is the new subpackage; every public name in it is re-exported from `airprompter_agent`.

### Changed
- TypeScript: no functional change; 0.2.11 is the same code as 0.2.10.

## 0.2.10 — 2026-09-17 (protocol 0.3.3) — TypeScript only; Python follows in 0.2.11

### Added
- Variable sources: `start({ variables })` and `ap.variables.provide(name, valueOrSource)` / `revoke(name)` fill a declared variable from the application's own system at render time — a literal, or `{ resolve: async (ctx) => …, trust, timeoutMs?, maxBytes? }` with `trust` required. Precedence: the call site's value, then a source (consulted only for a declared variable that is required or present in the text, so a version that dropped it never causes the lookup), then missing. The effective trust is the stricter of the prompt's declaration and the source's; an `end_user` source is fenced wherever the prompt declared `operator`, and `variable_source_trust_stricter` is logged once per slot and name.
- `ap.prompt(tag).renderAsync(values)` runs sources (concurrently, each under its own timeout and byte bound); `render()` stays synchronous and throws `VariableSourceRequiredError` when a callable source would be needed. A source that throws, times out, oversizes, answers something other than text, or answers nothing for a required variable is `VariableSourceError { tag, variable, reason }` (`threw` · `timeout` · `too_large` · `not_text` · `empty`; `unfenceable` in managed mode) plus `variable_source_failed` in the log and one content-free `render_missing_variable` error row. The slot is captured before any await.
- `ap.prompt(tag).needs(values)` and `status().variables` (`sources`, and per slot and arm the required names no source fills — `unsourced`) find an uncoverable version at start-up, from declarations alone (no payload is read).
- `flow.renderStepAsync(stepId, values)` renders a workflow step with the same precedence, scanned per step; `ManagedAgent.start({ variables })` and `agent.needs(tag, values)` fill required declared variables before a hosted run is posted (an `end_user` source for an `operator`-declared variable is refused before any lookup — `VariableSourceError` reason `unfenceable` — since a hosted run cannot fence it; an aborted run is not filled).
- `ReleaseResolver.renderText()`: one render path for prompts and workflow steps (fencing and delimiters in one place; `render()` takes `fenced` and an already-decoded `text`). `placeholdersOf(text)` in `@airprompter/agent-core`; `MissingVariableError` / `UnknownVariableError` carry `code`s (`render_missing_variable`, `render_unknown_variable`) so callers identify them by name and code, never `instanceof`.
- `docs/variables.md`.

### Changed
- Publish size budgets: `@airprompter/agent-runtime` 180 KB (was 160), `@airprompter/agent-sdk` 240 KB (was 220) — the variables module.
- `VariableSourceContext.versionId` / `.arm` are `string | null` (null in managed mode, where the run route resolves them). The runtime barrel also exports `stricterSources` and `supplied`.

## 0.2.9 — 2026-09-17 (protocol 0.3.3)

### Fixed
- The edge pointer a puller polls can hide nothing for long: it is believed for at most `maxPointerAgeMs` (one hour) after the origin last answered, then the origin is read once; the edge state never advances past an answer the origin did not confirm (an origin blip after the pointer moved no longer hides that promotion until the next one); a CDN outage or a malformed pointer falls through to the origin. Python reads the pointer's generation as an integer or not at all.
- The demo puller commits its edge state after the row, never before.

## 0.2.8 — 2026-09-17 (protocol 0.3.3)

### Added
- `pullBundle` / `pull_bundle` read the CDN edge pointer first when the caller hands back the last result's `edge` (`pointerUrl`, `pointerEtag`, `manifestEtag`): a 304, or a generation the caller already holds, is `{ status: "unchanged", via: "pointer" }` and the API is never called; only a moved pointer reaches the origin, conditionally. `skipPointer` reads the origin at once (a nudge, an operator).
- `nextPullDelayMs` / `next_pull_delay_ms`: the interval doubles while nothing changes, to a cap (five minutes by default), and snaps back on any change, refusal or outage.
- `docs/change-notification.md`: the pointer-first pull and the proposed nudge on a channel the customer owns.

### Changed
- An origin 304 on a conditional pull is `unchanged` via `origin`; it was `unavailable` with reason `http_304`.
- `ManifestFetch` carries `edgePointerUrl` (`edge_pointer_url`) from the manifest answer's `x-agent-edge-pointer-url` header.

## 0.2.7 — 2026-09-16 (protocol 0.3.2)

### Added
- A workflow step carries its prompt version's inference settings (`steps[].inference`, digest-bound); `WorkflowStep` carries `model` and `inference`; `attribute()` takes a step in both SDKs.
- Golden-set invocations carry `inference`; the AI SDK middleware applies the settings through `transformParams` (`maxTokens` for AI SDK 4, `maxOutputTokens` for 5+); `litellm_inference(rendered)` returns the keyword arguments for a LiteLLM call; `apply_inference` is exported from the Python package roots; `copy_inference` from the runtime.
- The hosted slots catalogue (`GET …/slots`) names each slot's and step's inference block; `ManagedSlot.inference`.

### Changed
- The release's settings go only on a call to the release's model: a call site that names another model keeps its own parameters and is told (`wrap_inference_model_mismatch`).
- On Anthropic Messages the wrapper sends `temperature` alone when the slot carries both sampling parameters, and neither beside a `thinking` block; `wrap_inference_unsupported` entries are `{ setting, reason }` (`shape`, `one_sampling_parameter`, `thinking`).
- A Responses `reasoning` object is merged (`effort` set, the caller's `summary` kept), not replaced.
- Python hands out a plain copy of the inference block; the registry and every scope keep their own.

### Fixed
- The Python `with ap.attribute(rendered)` scope carried no inference settings (it read them off the observe target, which has none).
- A call-site value the wrapper could not compare no longer abandons the whole application; the `overridden` list is in the settings' order in both SDKs.

## 0.2.6 — 2026-09-16 (protocol 0.3.1) — superseded by 0.2.7 on the same day

### Added
- `Rendered.inference` / `Attribution.inference`: the slot's inference settings (temperature, top-p, output cap, stop sequences, reasoning effort) as the release sealed them, in the wire's integer encoding.
- `wrap(client)` puts the release's values on OpenAI chat / Responses / Anthropic Messages calls, replaces a call site's differing value (`wrap_inference_overridden`), and reports a setting the shape cannot carry (`wrap_inference_unsupported`). `applyInference` / `apply_inference` for instrumentation that calls providers itself.

### Fixed
- The Python agent's protocol constant is core's (a second copy had drifted a bump behind).

## 0.2.5 — 2026-09-16 (protocol 0.3.0)

### Added
- The fleet pattern: `pullBundle` / `pull_bundle` in `agent-sync` (one pull, no store, sealed to the fleet's distribution key; `fetchRoot`, `minimumGeneration`, `root_refused`, `generation_rollback`) and `applyBundle` / `apply_bundle` on the facade with a top-level `distributionKey` option (`BundleOutcome`: `activated` · `staged` · `unchanged` · `held_back` · `refused`).

### Fixed
- A bundle handed to a host with nothing active was staged and its generation recorded before its signature was checked; the chain now runs before a byte is staged in both branches.
- A first release staged under `unlock_required` counted as "nothing held"; it is a held generation now.

### Changed
- `@airprompter/agent-sdk`'s publish size budget is 220 KB (was 200).

## 0.2.4 — 2026-09-16 (protocol 0.3.0)

### Fixed
- `start()` refused (`no_verified_release`) when the only release for a target was staged under `unlock_required` — the ordinary shape of a first production release. Both SDKs now start with nothing to serve (`generation` 0, `applyState` `awaiting_unlock`, `healthz` failing, `awaiting_first_unlock` logged) and serve after the unlock, the window, or the hook.

## 0.2.3 — 2026-09-15 (protocol 0.3.0)

### Fixed
- The pinned root was scoped to the app's target instead of the hosted environment, so a `dev` or `staging` target on the public service refused every manifest (`root_scope_mismatch`, then `unknown_signing_key`). `root: { pinned, hostedEnvironment }` (`hosted_environment`) names the deployment the key belongs to, default `prod`; the CLI takes `--hosted-environment`.

## 0.2.2 — 2026-09-15 (protocol 0.3.0)

### Added
- The managed-mode client picks its experiment by tag: `ManagedAgent.experimentFor(tag)` / `experiment_for(tag)`; `/slots` lists `experiments[]`.

## 0.2.1 — 2026-09-15 (protocol 0.3.0)

### Fixed
- `SDK_VERSION` had stayed at 0.1.0 through two releases; it is pinned to the package version by a test in both SDKs, and the OTel bridges default their scope version to it.

## 0.2.0 — 2026-09-15 (protocol 0.3.0)

### Changed
- Protocol 0.3.0: one experiment per prompt (`experiments[]`, each with its tag, salt, arms and ramp, beside the legacy single `experiment`; trust rule M15). Both SDKs read both shapes and assign on the experiment's own salt.

## 0.1.1 — 2026-09-15 (protocol 0.2.5)

### Fixed
- A start failure names the control plane's answer; a refused heartbeat carries its reasons; `options.sdk` is checked first.
- Trusted publishing needs npm 11.5+; the release workflow installs it.

## 0.1.0 — 2026-09-14 (protocol 0.2.5)

First public release: `@airprompter/agent-core`, `-sync`, `-runtime`, `-telemetry`, `-sdk` and `@airprompter/otel-bridge` on npm; the five Python distributions in the repository; the `airprompter` CLI and `airprompterd`; the conformance suite and its published harness.
