# airprompter-agent (Python)

Run the prompts and workflows your team approved in AirPrompter on your
own systems. The SDK pulls signed releases, keeps them in an encrypted
restart-safe store, renders with trust-aware variables, and writes
content-free telemetry to a local spool. Nothing AirPrompter runs is on
your request path; with the network gone, the last verified release keeps
serving.

Python 3.11+, `cryptography` and `httpx` (behind the SDK's own `Transport`: `transport=` takes any
callable from `HttpRequest` to `HttpResponse`). The same protocol, the same
conformance vectors and the same on-disk store as the TypeScript SDK — a
store one SDK wrote is a store the other (and the `airprompter` CLI) opens.

```bash
pip install "airprompter-agent==0.4.10"   # extras: [openai] [anthropic] [litellm] [kms] [vault] [keyring]
```

## Packages

One install. Everything below is in the one distribution; you import the part
you use. The tree mirrors the TypeScript SDK's subpaths.

```bash
# With a satellite, pin each one to the same version:
pip install "airprompter-agent==0.4.10" "airprompter-datastore-s3==0.4.10" "airprompter-agent-otel==0.4.10"
```


| Import | Use it when |
| --- | --- |
| `airprompter_agent` | `AirPrompterAgent`, its options and results, and the run's types (`RunSession`, `Placement`, `AgentRuntime`, `RunInput`). Everything else is reached through a layer, and `import airprompter_agent.core` loads no agent. |
| `airprompter_agent.frameworks.openai`, `.anthropic`, `.litellm` | The openai and anthropic clients (sync and async) and LiteLLM as adapters: the approved text, model and settings go on every call, measured into the run ([Use with your framework](#use-with-your-framework)). The frameworks are extras, imported by nothing else. |
| `airprompter_agent.frameworks.openai_agents` | An OpenAI Agents SDK agent and every agent it hands off to, governed ([OpenAI Agents SDK](#openai-agents-sdk)). Outside the stability promise for now, while `openai-agents` is 0.x. |
| `airprompter_agent.frameworks.pydantic_ai` | A Pydantic AI agent's capability: one run per `agent.run` ([Pydantic AI](#pydantic-ai)). Outside the stability promise for now. |
| `airprompter_agent.frameworks.langgraph` | A chat model for a LangGraph graph wired by hand ([LangGraph](#langgraph)). Outside the stability promise for now. |
| `airprompter_agent.frameworks.contract` | The contract every adapter follows, for writing your own. Outside the stability promise: any release may change it. |
| `airprompter_agent.core` | You need the protocol without any I/O: verify a manifest or a key set, canonical JSON, arm assignment and the ramp walk, render a template, run output checks or a golden set, open a bundle, the telemetry row schemas, the control-plane client, the port protocols. |
| `airprompter_agent.sync` | Your CI pulls and verifies releases (`sync_once`), or a host holds them in the encrypted slot store and decides when they apply (`SlotStore`, the apply policy and its windows, the customer's datastore). Key providers are extras: `[kms]`, `[vault]`, `[keyring]`. |
| `airprompter_agent.runtime` | Your application renders and assigns over a release **it already holds**: a bundle you loaded, a release from the store or a datastore row, with no store or network of its own (`BundleRelease` from `.core` + `ReleaseResolver`); the run session, `observe_call` and the `ap.attribute` scope. |
| `airprompter_agent.telemetry` | Your own instrumentation writes the content-free spool (`SpoolWriter`, `DirectorySink` / `MemorySink`) and ships it under a grant (`SpoolUploader`, or to any `UploadSink`). |
| `airprompter_agent.testing` | The kit a customer's CI imports: `MemoryFs`, `FakeClock`, and `testing(ap).run` (a run forced to a version under test; no production entry point exports a way to force one). Never loaded by the runtime. |

Each layer's `__all__` is what the SDK promises: [docs/stability.md](../docs/stability.md)
says what is inside the promise and what is not, and
`tests/test_package_shape.py` pins every name.

Everything runs on your systems.

Beside it, separate distributions only where a dependency footprint earns one.
Each pins `airprompter-agent` to the same version, so an environment holds one
copy:

| Distribution | Use it when |
| --- | --- |
| `airprompter-agent-otel` | Your OpenTelemetry collector takes the windows instead of AirPrompter: `airprompter_agent_otel.exporter` (`OtlpUploadSink`, `spool_rows_to_otlp`), no grant, no Agent key. |
| `airprompter-datastore-s3`, `-postgres`, `-redis`, `-azure-blob`, `-gcs` | Your own datastore carries releases to your runtimes. |

The direction is fixed and linted (`tools/lint_imports.py`): `core` imports
nothing of ours; `sync`, `runtime` and `telemetry` import `core` and never each
other; the agent imports those; a layer is reached only through its package,
never one of its modules. `tests/test_package_shape.py` pins the edge set and
proves the runtime renders over a bundle with no agent: the same vectors as the
TypeScript `packageShape.test.ts`.

```python
# The runtime over a bundle committed beside the code: no store, no daemon, no network.
from airprompter_agent.core import BundleRelease, trusted_root_from_pinned_key
from airprompter_agent.runtime import ReleaseResolver

root = trusted_root_from_pinned_key(purpose="platform", environment="prod", pinned_root=PINNED_ROOT_JWK)
loaded = BundleRelease.load(bundle=json.load(open("release.apbundle")), root=root, scope=scope, now=now_iso())  # raises BundleReleaseRefused
runtime = ReleaseResolver(release=loaded.current(), run_ref_key=run_ref_key, agent_id=scope["agentId"], target="prod", instance_id=instance_id, now_ms=lambda: time.time() * 1000)
outcome = runtime.resolve("support.triage", user_id)
if outcome.ok:
    r = runtime.render(outcome.slot, {"team": "Billing", "ticket": ticket_text})  # Rendered(text, model, version_id, arm, generation, run_ref, tag)
```

Development: `python tools/install_dev.py` installs the seven distributions
editable; `python tools/build_all.py` builds every sdist and wheel into one
`dist/`; `python tools/version_lockstep.py --set X.Y.Z` bumps them together.

## Quick start

```python
import os
from openai import OpenAI
from airprompter_agent import AirPrompterAgent
from airprompter_agent.frameworks.openai import instrument

openai = OpenAI()
ap = AirPrompterAgent.start(
    organization_id="org_…",
    agent_id="agt_…",
    target="prod",
    api_key=os.environ["AIRPROMPTER_AGENT_KEY"],   # an Agent key (distribution kind); omit to run fully offline
    # AirPrompter's production root key. The signing keys under it are read from
    # https://api.airprompter.com/roots/prod/root.json, and used only if they verify against this key.
    root={"pinned": {"kty": "EC", "crv": "P-256", "x": "hYhEFO-xyNoWyt5x0BgshEmNXPN1_mzDLISlT4nTDzE", "y": "OTbj5sdj8qKiIPzCsrdD297_vlNqahPTZWGgoa9cOtE"}},
    sync={"mode": "resident", "poll_seconds": 30},
    models={"gpt-5": {"provider": "openai"}},   # what this process can call: reported on every heartbeat, never verified
)

r = ap.prompt("support.triage").render(team="Billing", ticket=user_message)
# observe() times the call, reads `usage` off the provider's response (OpenAI, Anthropic, Bedrock — dicts or SDK
# objects), classifies a failure into the closed error set, and returns the result unchanged.
reply = ap.observe(r, lambda: openai.chat.completions.create(model=r.model, messages=[{"role": "system", "content": r.text}, {"role": "user", "content": user_message}]))
# …or let an adapter place the approved text, model and settings for you (see "Use with your framework"):
client = instrument(ap, OpenAI(), slot="support.triage")
with ap.run(subject=user_id, variables={"team": "Billing", "ticket": user_message}):
    reply = client.chat.completions.create(model="gpt-5", messages=[{"role": "user", "content": user_message}])
# …or report by hand:
ap.report(tag=r.tag, artifact_id=r.artifact_id, version_id=r.version_id, arm=r.arm, model=r.model, status="ok", latency_ms=812, tokens={"input": 400, "output": 90}, tool_calls={"calls": 2, "errors": 0})
ap.feedback(r.run_ref, thumbs="up")
```

`tests/test_readme_quick_start.py` runs this block as written against the
fake control plane, so it is the code that works.

**The root.** `root["pinned"]` is the trust anchor: a release is served
only if it verifies under that key. The key alone does not name the signing
keys under it, so the agent reads the root document too, and for
AirPrompter's own roots it knows where: production (above, key id
`044af6e83353a2ea3758cc3feb3b1b7031c82bda5d6cd9287ba7730363e11793`) at
`https://api.airprompter.com/roots/prod/root.json`, and AirPrompter's dev
deployment (key id
`86267aa3dc49005a0c1474d5c9c06bd7e1d0e835da715a864c1eca706545df91`, with
`"hosted_environment": "dev"`) at
`https://api.airprompter.dev/roots/dev/root.json`. Copy the key into your
source, as above; `HOSTED_ROOTS` in `airprompter_agent.core` holds the same
keys, for comparison. `hosted_environment` names AirPrompter's deployment,
never your app's `target`. Any other root (the local registry
`airprompter dev` prints, or your own service) has no default: add
`sync={"root_url": "https://<your service>/roots/<env>/root.json"}`. A
start that would sync without one raises `AgentStartError`
(`invalid_options`) saying so, rather than start and never verify a
release; with a vendored bundle or a datastore it starts and logs
`root_url_missing`, since only the keys they carry verify. An explicit
`root_url` always wins. A runtime that never syncs (no `api_key`, or
`sync.mode` `"offline"`) needs no root URL. The document is read with its
ETag, so an unchanged root costs one 304.

`render()` never touches AirPrompter's network. A variable declared `end_user` is
fenced (`<ticket>…</ticket>`) so the model sees where untrusted input
starts and stops; a missing required variable raises
`MissingVariableError`; a value for a variable the slot did not declare
raises `UnknownVariableError`.

Values your own system holds can be registered once instead of passed at
every call site — `AirPrompterAgent.start(..., variables={"customer_tier":
{"resolve": lambda ctx: crm.tier_of(ctx.subject), "trust": "operator"}})`,
or `ap.variables.provide(...)` later. A source is consulted only for a
declared variable this version's text uses (or that is required) and the
call site did not pass; its trust can only tighten the prompt's. Plain
callables run on `render()` (worker threads, each under its timeout);
coroutine functions need `await ….render_async()`. `ap.prompt(tag).needs()`
and `ap.status().variables` name what no source fills. See
[docs/variables.md](../docs/variables.md).

Async applications use `await ap.observe_async(r, lambda: client.messages.create(...))`,
and an instrumented `AsyncOpenAI` / `AsyncAnthropic` places with `place_async`. Everything else
is synchronous and thread-safe; resident mode runs its sync, heartbeat and
update-window timers on daemon threads.

### One request, one run

An agent that calls several prompts, tools and steps for one request runs them
inside one run, so the request counts once and each slot stays on one version:

```python
with ap.run(subject=user_id) as run:                # or `async with`; an exception ends the run with its class
    placed = run.place("support.reply")             # `await run.place_async(...)` awaits coroutine sources too
    if placed.kind != "approved":                   # never raises: your own prompt and model run unchanged
        reply = call_model(own_prompt, own_model)
    else:
        reply = call_model(placed.instructions, placed.model)
        run.record_model_call("support.reply", step="agent", model=placed.model, latency_ms=812, usage=normalize_usage(reply))
    run.record_tool_call("support.reply", step="tools", ok=True)   # safe from a worker thread
    ref = run.run_ref                               # one reference, one entry per slot the run used
ap.feedback(ref, thumbs="up")                       # files on every entry; `slot=` names one
ap.explain(ref)                                     # the entries, or None for a reference that does not verify
```

To let your users rate an answer (a thumbs up or down), keep `ref` beside it and send
`ap.feedback(ref, thumbs="up")` from your server: [Rate a run](../docs/telemetry.md#rate-a-run) says where each
framework hands the reference back.

At the end, each slot the run pinned writes one run row and a row per named
step. `ap.prompt`, `ap.workflow` and `ap.observe` inside the block join the
run. The current run lives in a context variable: a thread does not inherit it,
so hand `run` to the worker or run it in `contextvars.copy_context()`.
`run.end(interrupted=True)` parks a run until `ap.open_run(resume=ref)` picks it
up. A run with no activity for `run_idle_timeout_ms` (default 15 minutes) ends
on its own; a run resumed after that, or on another host, counts as a second
run on the same arm. Work that outlives the block (a stream returned out of it)
holds the run: `release = run.hold()` defers its end until `release()` is
called, once (`release(error_class=...)` when the work failed). A hold is not
a scope: the sweep still ends a run nothing records on, and a release after
that does nothing.

**Which arm.** A release splits an A/B test one of three ways, and this SDK
reads all three. The wire value is `subjectKey` in the release. AirPrompter
creates tests split by run only once its own release adds them; until then its
tests are split by customer (the default) or by host.

- **By customer** (`"request"`): `subject` decides the arm, so one customer
  stays on one version for the whole test. With no subject it is
  `conversation_id`, then the run's own id.
- **By host** (`"instance"`): the process's instance id decides, so one host
  stays on one version.
- **By run** (`"run"`): `subject` is not used. Each run gets its own arm from
  the approved weights, so a customer gets a 50% version half the time like
  everyone else, and runs that name one `conversation_id` land on one version
  while the test's weights and arms stay as they are (see the limits below).

Under a split by run, **a run with no `conversation_id` is assigned on its
own**: two turns of one conversation, opened as two runs that name no
conversation, can get different versions. Name it yourself with
`ap.run(conversation_id=...)` or `ap.open_run(conversation_id=...)` (or
return it from an adapter's `input` option, where it has one); an empty
string names nothing. When they open the run, LangChain (the thread
id, which must be a **string**: an integer or a `UUID` is ignored) and
Pydantic AI (`ctx.conversation_id`) name it for you, as they always have (with
no subject, a test split by customer uses it too). LangGraph (the graph's
`configurable["thread_id"]`: a string, an integer or a `UUID`), OpenAI Agents (the Runner's `conversation_id`)
and the OpenAI client (a Responses call's `conversation`) pass their id as
`run_split_id`, which only a test split by run reads: a test split by customer
or by host behaves exactly as before, and no variable source sees the id. The
Anthropic and LiteLLM adapters are given no conversation id, so open the run
yourself. A run you open
is yours to name: an adapter that joins it changes nothing. The SDK logs
`run_split_unnamed` once per slot (ids only) when it assigns a run with no
conversation named.

**The limits of "one conversation, one version".** A later run of the same
conversation that does not resume an earlier one is hashed again on the weights
in force, so a weight change (a ramp step too) or a disabled arm can move it;
only a resume from the run reference keeps a placement across such a change.
Two things stay out of a test split by run (base version, counted in neither
arm): a run an older SDK serves, and, in a resumed run, each prompt slot its
reference recorded as in no test. A slot the reference does not hold is assigned
when the resumed run places it, even if the run began before the test: a
workflow slot that was in no test, a slot the run had not reached, or one past
the reference's limit of eight slots. At that limit, slots in a test are kept
ahead of slots in none.

Whatever the split, a run keeps the version it started on. A run resumed from
its reference after the idle sweep, or on another host, is a second run. Split
by customer, it is assigned again from the `subject` this open names. Split by
run, it keeps the arm its reference recorded while the same test is running and
that arm is not disabled and still has a share (a weight above 0), even if the
weights changed since; a prompt slot its reference recorded as in no test (the
test had not begun, or an older SDK served it) stays out; and under a new test
it is assigned again. The reference a resumed run mints keeps what the earlier one
recorded for slots it has not placed again, apart from its entries: feedback on
it reaches only the slots that open placed. Pass the same `conversation_id` on
every open, for a slot the run had not reached yet.

Outside a run, name the conversation on the call:
`ap.prompt(tag, conversation_id=ticket_id)` (and `ap.workflow`). Calls that name
one conversation then share an arm under a test split by run; with none, each
call takes a fresh one. It opens no run, no other kind of test reads it, and
inside a run the run's own conversation stands. A host reads tests split by run
when its heartbeat's `capabilities` lists `run_split`; an SDK that does not list
it serves the base version for such a test and counts in neither arm.

A release may give a slot **variant rules** (protocol 0.4.4): "runs tagged
`plan in [enterprise, business]` get version 7, everyone else the released
version". They are signed into the release and read here, against tags your
code sets; tag values never leave this process. At a slot's first `place` the
SDK merges process tags (`ap.set_tags`), the run's `tags=` and `run.set_tags`,
later winning, serves the one rule that matches (none, or a writer's overlap of
two or more: the released version) and keeps that version for the run: a tag
set after a slot's first `place` never moves it, one set before a later slot's
first `place` reaches that slot's rules. A slot served by a variant takes no
experiment arm (`arm == "none"`). See
[`protocol/audiences.md` › Variant rules](../protocol/audiences.md#variant-rules).

### Branching your code by segment (optional)

Start with variables: a value that only goes into the prompt is a variable,
filled from your own data, and it needs no segments. Segments (protocol 0.4.8)
are for a group that needs a different prompt: a segment rule in the release
names its full segment combination (Enterprise AND EU) and the version it
serves, and the SDK picks it for you. Use `by_segment` only when your own code
must branch too, for example on a tool, a model or a flow; it never picks the
prompt. The prompt handle tells you which segments the run is in for
this prompt:

```python
prompt = ap.prompt("ticket-triage", tags={"plan": acct.plan, "company_size": str(acct.seats)})
prompt.served_segments  # the served rule's segment combination: a sorted tuple of aud_ ids, empty when none
prompt.segments  # this prompt's segment per attribute (Unknown included): a sorted tuple of aud_ ids
model = prompt.by_segment({
    "aud_PePY79gn1tb8BuqgSHUzuA&aud_ScKwx2LyMPIdsv2jDeCkEA": "large-model",  # Enterprise AND 1001+ seats
    "aud_Pps6DHY_IvnUOAcvdEMQGA&aud_ScKwx2LyMPIdsv2jDeCkEA": "mid-model",    # Pro or Team AND 1001+ seats
}, default="small-model")
```

- A segment is an `aud_` id: one bucket of an attribute (an attribute is read
  from one tag), or that attribute's Unknown for a missing or unlisted value.
  Copy the ids from AirPrompter. The segments are sealed into the release, so
  every instance measures the same buckets. Tag values never leave the process.
- A key is one branch: its ids joined by `&`, at most one per attribute, and
  it matches when the run is in all of them (Enterprise AND 1001+ seats). A
  single id is just the id. Every branch of one call names the same
  attributes, so at most one matches and the order of keys does not matter.
  With no match the call returns `default`, which is required (`None` is
  allowed). A matched value is returned as given, even `None`, `False` or `0`.
  A key naming an attribute's Unknown never matches: a run in Unknown gets
  `default`, as it gets the default prompt.
- What the code alone shows is wrong raises a `TypeError` whose `code` is
  `"segment_key_invalid"` (the message names the rule, never your key text),
  whatever is deployed: a part that is not an `aud_` id (an empty part, a stray
  `&`, spaces), an id twice in one key, keys with different numbers of ids,
  or two keys with the same ids.
- What depends on the deploy never raises for its keys. A key naming a segment
  the release no longer has, two ids of one attribute, or an Unknown, is set
  aside; if the remaining
  keys name different attributes, all are. The call then answers from what is
  left, else `default`, and logs `by_segment_ignored` (ids only) once per
  release, prompt and set of keys.
- `served_segments` is the combination the serving segment rule names, for
  logging or showing which rule served: empty when no segment rule served the
  slot (its own version, two rules that overlap, a forced run, or a rule
  without `segments` because the release has no block). Branch with
  `by_segment`, which reads `segments`, not this.
- Segments are per prompt, never per run: each prompt is measured from its tags
  at its first `place`, so two prompts in one run can be in different segments.
  Reading `served_segments`, `segments` or `by_segment` places the prompt, as `render`
  does, and raises what `render` raises (a disabled or removed slot). Inside
  `ap.run` they read the run's pin, so they never disagree with a render in that
  run; outside a run each call resolves on its own, so read and render inside
  one `ap.run`. A run forced to a version under test is served by no rule and
  in no segment: `served_segments` and `segments` are empty and `by_segment`
  gives `default`.
- The rule is
  [`protocol/audiences.md` › Segments](../protocol/audiences.md#segments); the
  vectors are `protocol/vectors/segments.json`.

## What happens at start

1. The store is read before any network call. The active slot is
   verified (signatures, hashes, generation counter, expiry); if it does
   not verify, the other slot is tried.
2. A vendored `.apbundle` (`vendored_bundle=`) — committed beside the code
   or read from a column — is opened and verified the same way. With
   nothing verified in the store it is staged and activated, whatever its
   generation (the fallback). With a store already serving it is an
   **update** (S7): a newer generation goes through the same chain as OTA
   and is staged, and the host's apply policy decides; the held
   generation changes nothing; an OLDER one (a `git revert`) is refused
   with the sentence and the host keeps serving what it holds — a
   rollback is `airprompter rollback`, never an older bundle. Every
   process that reads a bundle from a database column holds the
   distribution key, so keep that column as private as the key.
3. With still nothing, one synchronous sync runs — the only time the SDK
   waits on the network. If that fails too, the agent starts at generation
   0 and logs `started_without_release` with the control plane's answer
   (a 401 or 403 names the host the key was sent to, never the key, and the
   `sync_refused` / `heartbeat_refused` lines for a 401/403 carry it as
   `host`: a dev key on the default `base_url` shows `api.airprompter.com`,
   so set `base_url` to your environment's API):
   every `run.place` passes through to your own prompt, and `prompt()`
   raises `AgentStartError("no_verified_release")` at its first render.
   `start()` raises `"store_newer"` when
   `store.json` was written by a newer package than this one (S8,
   `protocol/store-format.md`: N and N-1 are read, N is written, an older
   file migrates on first write, a newer one is refused naming its
   writer). One exception: while `store.json` keeps a Freeze from a
   release this host has not activated (format 3,
   `persist_refused_disables`, on by default), an SDK or CLI of
   1.0.0-rc.6 or older refuses it with `store_newer`, and rolling the
   writer back does not help; see `protocol/store-format.md` › Format 3
   to recover. Serving an unverified release
   is never an option.
4. **The fleet pattern** — your store carries the release, your runtimes
   apply it. One puller job holds the Agent key: `pull_bundle(client=,
   scope=, trusted_root=, fetch_root=, minimum_generation=,
   distribution_public_key=)` fetches, verifies and seals an `.apbundle` to
   the fleet's X25519 distribution key; write it to a row per generation.
   Every runtime holds only the distribution private key
   (`distribution_key=` at start): it boots from the newest row
   (`vendored_bundle=`), serves from memory, and hands a newer row to
   `agent.apply_bundle(row)` → `{"outcome": "activated" | "staged" |
   "unchanged" | "held_back" | "refused", "generation": …, "reason": …}` —
   the same chain as OTA before a byte is staged, never below the held
   generation, the apply policy deciding. How a runtime learns the row
   changed is yours (poll, `LISTEN`, your bus). `fetch_root` is not
   optional in practice: a pinned key names the root, not the signing keys.
   Hand the last result's `edge` back on the next pull and the puller polls
   the CDN pointer, not the API: `status == "unchanged"`, `via == "pointer"`
   is one 304 and no origin call; only a promotion reaches the API.
   `next_pull_delay_ms` stretches the interval while nothing changes;
   `skip_pointer=True` is the "check now" a nudge or an operator uses
   ([docs/change-notification.md](../docs/change-notification.md)).
   Or hand the SDK your datastore and skip the glue:
   `kv_release_datastore(kv)` over an S3 bucket, a Postgres table, a Redis,
   an Azure Blob Storage container or a Google Cloud Storage bucket
   (`airprompter-datastore-s3`, `-postgres`, `-redis`, `-azure-blob`, `-gcs`; any other backend is
   a four-method `KvStore` that `check_kv_store` proves), run
   `pull_to_datastore(datastore=, region=, …)` in the puller, and start
   each runtime with `datastore={"store": …, "region": …, "poll_seconds": …}`
   — it hydrates from the datastore at start and on `ap.hydrate()`, the
   ramp walking as signed, a rollback set with `rollback_datastore()`
   moving the whole fleet (or one region) down and held until the fleet
   moves past it ([docs/datastore.md](../docs/datastore.md)).
5. One shape is not a failure: the sync found a release **staged under
   `unlock_required`** and nothing active — a first production release,
   or a restart whose active slot is unusable beside a staged one. The
   host starts with nothing to serve (`generation` 0, `apply_state`
   `awaiting_unlock`, `healthz()` degraded, logged `awaiting_first_unlock`),
   heartbeats `{"active": 0, "staged": N}`, keeps syncing, and answers
   `unlock()`, the window, or the `on_staged` hook; `prompt()` refuses with
   the staged generation named until then. The unlock is yours to give,
   and a process that refuses to start could never give it.

Sync modes: `resident` (timer + jitter; the CDN edge pointer the heartbeat
names is polled first, so an idle poll makes no API request:
[docs/change-notification.md](../docs/change-notification.md) › A resident
host), `on_invoke` (serverless: `ap.invoke(fn)`
syncs before and after the handler; telemetry goes to a memory sink you
drain with `ap.drain_memory_sink()` at invocation end), `offline` (no
`api_key`: serve the store, the datastore or the bundle, never call home).
The host's `airprompterd` ships telemetry only and never serves a release.

Telemetry and the host's daemon (`protocol/daemon.md`): the spool goes to
`TelemetryOptions(spool_dir=…)`, else `AIRPROMPTER_SPOOL_DIR`, else the
folder a live `airprompterd` for this agent and target publishes in
`<store dir>/daemon.json`, else `<store dir>/spool/telemetry`; every closed
segment gets a manifest beside it. While a live daemon ships that folder
this process runs no uploader (the daemon uploads under this writer's own
grant, with this writer's own report); otherwise a resident host uploads
its own spool, re-checked every minute both ways. `ap.status().telemetry`
says which folder and who uploads; `ap.check_telemetry_daemon()` re-checks
now.

## Apply policy

The manifest carries `applyPolicy`. Under `unlock_required` a new
generation is staged, not activated; `apply.on_staged` is called, and
`ap.unlock()` makes it live. `ap.rollback()` flips to the other slot
instantly; going below the stored generation is a forced downgrade,
stamped in the store and in the spool, and the control plane's current
generation is held back until it moves past the one you left. The local
side can be stricter than the manifest (`apply={"policy": "unlock_required"}`),
never looser. Both calls act on this process and the store it shares;
another process already running on the same store keeps what it loaded.

Every process is its own instance (S6): `ap.instance_id` is minted at
start, never the store's; N workers are N instances in the fleet view and
N writers into one spool. `run_ref`s parse across workers and across hosts
because their key derives from what instances of one agent and target share:
`run_ref_secret`, else `api_key`, so a fleet needs no new setting.
`run_ref_previous_secrets` keeps refs minted before a rotation working. A host
with neither (offline, or a datastore runtime holding only a distribution key)
falls back to the store's id, which works on that one store only, and logs
`run_ref_key_store_scoped` once. Set `run_ref_secret` to fix it.

The policy is the host's, not the manifest's (S4). The first manifest a
host verifies pins `applyPolicy` in `store.json`; a later manifest may
tighten the pin (`auto` → `unlock_required`) and never loosen it — a
console flipped back to `auto` is advisory on that host (logged once per
generation, reported on the heartbeat). Loosening is an operator's act:
`airprompter policy set … auto` on the host, or
`ap.set_apply_policy("auto", by="…")`, logged with who asked.
`ap.status()["applyPolicy"]` says what is in force and where it came from.

```python
ap = AirPrompterAgent.start(
    …,
    apply={
        # an update window: staged releases go live on their own inside it ("HH:MM-HH:MM <IANA zone> [days]");
        # a local window wins over the one the console put on the manifest.
        "window": "02:00-04:00 Europe/Berlin mon,tue,wed,thu,fri",
        # a change-control hook: call staged.activate() to go live; return (or raise) without it to leave it staged.
        "on_staged": lambda staged: staged.activate() if change_control.approved(staged.generation) else None,
    },
)
```

**Output checks.** Checks declared on the slot (a JSON schema, an enum at a
path, a token band, a pattern that must or must not occur) run inside
`observe()` on the provider's answer, here on the host, and count
`passed` / `failed` on the run's window; `ap.checks(rendered, output)` runs
them on text you already have and returns the per-check results. Checks
are form, not quality; a failing check never raises. Patterns are RE2-class
only and an output over 64 KiB fails a pattern check closed —
`protocol/checks.md`.

**Golden sets (T34).** Start with ``golden=GoldenOptions(invoke=…)`` and
every staged release runs the cases its prompts carry before the apply
decision: ``invoke(GoldenInvocation)`` receives the rendered text and
returns your model's answer; the expectations run on it; ``goldenPass``
lands per case on the arm's window; a release below its floor stays staged
(``status().golden``, ``golden_set_failed`` in the log) until an operator
unlocks it. ``ap.golden()`` runs the active release's sets on demand.
After a run ends,
``ap.judge(session.run_ref, final_text, ["Answers the question asked", "Names the order number"], invoke)``
grades the whole run once on your model against that fixed list (1 to 7
criteria, the protection lens after them) and files only ``judgeScore`` /
``flagged``. A ``JudgeRubric``, ``"protection"`` and ``"helpfulness"`` work
too, and ``"prompt"`` reads the ``## Success criteria`` section of the
prompt the run rendered (in a golden run, the version under test's).
``"prompt"`` grades each arm against its own prompt's criteria, so to
compare arms or gate a rollout, pass one fixed list —
``protocol/golden-sets.md``.

A set may repeat each case up to five times (``repeats``): a case passes
only when every repeat passes, so a lucky pass does not count. A case may
carry the user's message (``call.input``), and ``invoke`` may run your
whole agent on the version under test through ``call.run(fn)``: inside
it, your framework's middleware places the candidate (staged or active),
and the run writes no run row. Build the agent with tool stand-ins: a tool
``invoke`` runs, runs for real::

    golden=GoldenOptions(invoke=lambda call: call.run(lambda: test_agent.invoke({"messages": [{"role": "user", "content": call.input}]})["output"]))

In CI, ``testing(ap).run({"support.reply": version_id}, fn)`` (or
``await testing(ap).arun(...)``) from ``airprompter_agent.testing`` does
the same; no production entry point exports a way to force a version.

Judging comes from your side. Keep `run_ref` beside your own record and later
call `ap.feedback(run_ref, thumbs="up")` (or `"down"`) from any process
holding the same run reference secret or Agent key: the signals join the run's
window. [Rate a run](../docs/telemetry.md#rate-a-run) says where each framework
hands the reference back.

`models` is the catalogue the console shows under Settings › Models and the
gate a release must pass at seal. A release may mark a slot's model
**required**; a process whose `models` lacks it refuses that release
(`status().last_refusal == "model_unavailable"`, the heartbeat names the
model) and keeps serving what it has. Declare nothing and no release is
refused over a model.

A `disable` directive (a Freeze from the console) is honoured from any
manifest whose signature verifies — even one left staged — and
`render()` raises `RenderRefusedError("disabled")` until the next
verified manifest lifts it. A lapsed lease means the agent is stale: it
keeps serving the last verified release, reports it (`healthz` degrades with
`lease_expired`, the spool carries one `lease_expired` refusal row), and never
stops a render.

## Key providers

What protects the store's key-encryption key is reported on every
heartbeat as `storageProtection`, so a fleet view can show a `file_key`
host as a finding instead of hiding it.

| Provider | `storageProtection` | Extra |
|---|---|---|
| `file_key(path)` (default: `store.key` beside the store, 0600) | `file_key` | — |
| `kms(key_id)` — AWS KMS Encrypt/Decrypt | `kms` | `pip install "airprompter-agent[kms]==0.4.10"` |
| `vault(transit_key)` — HashiCorp Vault transit | `vault` | `[vault]` |
| `os_keystore()` — Keychain / Credential Locker / Secret Service | `os_keystore` | `[keyring]` |
| `custom_key_provider(wrap=…, unwrap=…)` | `custom` | — |

`SlotStore.rotate_key(provider)` re-wraps the DEK under a new provider
without re-encrypting a payload.

## Automatic dial-up

A rollout in AirPrompter waits at each step until it is cleared: by a
person's click on the Rollout page, or by AirPrompter's evidence check
when the agent opted in to automatic dial-up. The signed plan rides the
manifest once; what clears a step is a small unsigned **hold** per
experiment, the highest plan step a host may serve. It reaches this
process three ways: the edge pointer, the manifest answer's
`x-agent-holds` header, and the datastore edge record the puller writes.
The SDK keeps the newest read from any of them, and moves to step k+1
only on a read made after step k+1's start whose hold allows it. A
silent, late or unreachable registry keeps the host on its current step,
serving; nothing a hold says moves a host past its signed plan, and a
run already in progress keeps its version until it ends. The rule is
[`protocol/assignment-hash.md` › Rollout holds](../protocol/assignment-hash.md#rollout-holds-042).

Automatic walking is on by default. To keep a host from walking any plan
further on its own, switch it off in your code, at start or while running:

```python
ap = AirPrompterAgent.start(**options, auto_advance="off")
ap.set_auto_advance("on")  # or flip it later
```

Off, each experiment stays on the step this process was serving and never
walks further; switching off never drops a host to a lower step. An
experiment it never served serves the arm weights its signed manifest
states (the step AirPrompter sealed). A retreat (`disable`) still lands. `ap.status().ramps[i]` shows the
step served (`-1`: the arms' own weights) and `holdGated`.

## Use with your framework

Each framework has an adapter under `airprompter_agent.frameworks.<name>`. Every adapter does the same job: it asks the
run for the approved prompt, model and settings, puts them into the framework's call, and reports what the call cost.
The framework is an extra (`[openai]`, `[anthropic]`, `[litellm]`, `[langchain]`, `[langgraph]`, `[openai-agents]`, `[pydantic-ai]`): nothing else imports it.

Every adapter takes `ap` first, then the object it wraps (if any), then its options, keyword-only. An adapter over one
call site (a client, LiteLLM) takes `slot=`, one slot name (optional on `instrument`: without it the client only measures,
inside `with ap.attribute(...)`). An adapter for a framework that names its agents, nodes or steps takes `slots=`: one
slot for all of them, or a map from each name to its slot (`"default"` for the rest; an unmapped name passes through).

| Framework | Import | One line |
| --- | --- | --- |
| `openai` (`OpenAI` / `AsyncOpenAI`) | `airprompter_agent.frameworks.openai` | `openai = instrument(ap, OpenAI(), slot="support.reply")` |
| `anthropic` (`Anthropic` / `AsyncAnthropic`) | `airprompter_agent.frameworks.anthropic` | `anthropic = instrument(ap, Anthropic(), slot="support.reply")` |
| LangChain (`create_agent`) | `airprompter_agent.frameworks.langchain` | `create_agent(model, tools, middleware=[airprompter(ap, slots="support.reply")])`, listed last |
| LangGraph, a hand-built graph | `airprompter_agent.frameworks.langgraph` | `model = airprompter_chat_model(ap, ChatOpenAI(model="gpt-5"), slots="support.reply")` ([below](#langgraph)) |
| LiteLLM (`completion` / `acompletion`) | `airprompter_agent.frameworks.litellm` | `llm = instrument(ap, litellm, slot="support.reply")` ([below](#litellm)) |
| OpenAI Agents SDK (`openai-agents`) | `airprompter_agent.frameworks.openai_agents` | `governed = govern_agent(ap, triage, slots={"triage": "triage", "billing": "billing-reply"})` (below) |
| Pydantic AI (`pydantic-ai-slim`) | `airprompter_agent.frameworks.pydantic_ai` | `Agent(model, capabilities=[AirPrompter(ap, slots="support.reply")])` ([below](#pydantic-ai)) |

```python
from openai import OpenAI
from airprompter_agent.frameworks.openai import instrument

openai = instrument(ap, OpenAI(), slot="support.reply")
with ap.run(subject=user_id):
    reply = openai.chat.completions.create(model="gpt-5", messages=[{"role": "user", "content": question}])
# the system message is the approved text, on the release's model and settings: one run row
```

What every adapter does, the same as in TypeScript:

- **The approved text goes in the system position.** Chat Completions: a leading `system` or `developer` message is
  replaced, or one is prepended. Responses: `instructions`. Messages: `system` (your own `system` blocks, with any
  `cache_control`, are replaced whole). The caller's arguments are never mutated.
- **The release's model wins, or the slot declines.** A call that names the release's model, or none, runs on it. A
  call that names another model needs `model_for(release_model_id, caller_model)` (an Azure deployment, a Bedrock id, a
  gateway alias); without it the slot declines for the run (`model_unresolved`, logged once, one error row against that
  version) and the call goes out exactly as you wrote it.
- **The sealed settings go on the call** under the provider's own names (`temperature`, `top_p`, the output cap, `stop`
  / `stop_sequences`, the reasoning effort); a value the call site set differently is replaced and logged
  (`adapter_inference_overridden`), a setting the call cannot carry is reported, not sent
  (`adapter_inference_unsupported`). On the `openai` and `anthropic` clients that includes a keyword the installed
  release no longer takes (`anthropic` 2.14 dropped `temperature` and `top_p`), and on `anthropic`, every sampling
  setting when the client sends API version `2026-10-21` or later (2.14's default, or an `anthropic-version` you set in
  `default_headers` or a call's `extra_headers`): it is left off with reason `client` and the call goes out. Every
  setting left off is logged once per slot, method and model, with its reason and the client's version
  (`clientVersion`). Through LiteLLM a Claude model gets one sampling parameter (the temperature, never `top_p`
  beside it), logged once per slot and model; `litellm_params` does the same, logging through `logger=ap.log` or the
  registered `AirPrompterLiteLLMCallback`.
  Every run that sent a call without a sealed setting is counted on its window row (`settingsLeftOffRuns`,
  protocol 0.4.6), so the platform can tell runs measured at other settings apart; every adapter that leaves one off sets
  it, `litellm_params` with the logging callback included (a call you place yourself, below).
  Whether a model takes a value is the provider's answer.
- **Troubleshooting: a sealed setting the model refuses.** AirPrompter refuses a release whose sealed settings its
  model is known to refuse, at seal and at promote (AIR-2564). A model its table does not know yet can still refuse
  one, and the call fails with the provider's own error, which the SDK cannot prevent: `anthropic.BadRequestError`,
  `openai.BadRequestError`, or LiteLLM's `UnsupportedParamsError`. Seal the version without that setting.
- **When nothing can be served,** your own prompt and model run, untouched, and nothing is measured.
- **One request is one run.** Inside `ap.run(...)` every call joins that run; with none open, each call is a one-call
  run that ends when the response or the stream settles. Consume a stream inside the `with` block.
- **Nothing the adapter does fails your call.**

The direct clients: with a slot, stream with `create(stream=True)`; a `.stream()` helper passes through unmeasured (one
`adapter_stream_helper_unmeasured` log), as in TypeScript. Without a slot the client only measures, inside
`with ap.attribute(rendered):` where you placed the text yourself: a call to the release's model (or naming none) gets
that model and the sealed settings and is observed; a call to another model with no `model_for` goes out unchanged and
is not observed. A call with neither a slot nor a scope passes through unobserved (`adapter_unattributed`, once per
method). Nothing guesses which prompt a call belongs to from its text. Every adapter logs the same events
(`ADAPTER_EVENTS`), each with `adapter`, `slot` and `method`; pass the agent's clock as `now` when you replay recorded
runs.

### LangChain

```python
from langchain.agents import create_agent
from airprompter_agent.frameworks.langchain import airprompter

agent = create_agent(ChatOpenAI(model="gpt-5"), tools=tools, middleware=[airprompter(ap, slots="support.reply")])
result = agent.invoke({"messages": messages}, context={"airprompter": {"subject": user_id}})
ap.feedback(result["airprompter_run_ref"], {"thumbs": "up"})
```

One user request is one run however many model and tool calls it makes, and the whole run stays on one version. The
run reference is in the result and in checkpoints under `airprompter_run_ref`, the one key the middleware writes
(never prompt text). `slots` is one slot, or a map from each agent's `name` to its slot (`"default"` for the rest): an
agent the map does not name passes through unmeasured, and the name is the run's step (one step row per agent name).
An agent with no `name` has no step: its run writes run rows only. A nested agent invoked in a tool, with the same
middleware, joins the run; it never ends it.

- **List it last in `middleware`.** The first entry is outermost: listed before `ModelFallbackMiddleware`, a fallback
  model would receive the approved text, which the release never pinned to it. Listed last, it re-places on every
  attempt, so a retry or a fallback runs the release's model.
- **Keep what middleware before it adds: pass `own_prompt`.** By default the approved text replaces the whole system
  message, including anything a middleware listed before it added, such as the Slack file-transfer rules LangSmith
  Managed Agents puts in front of your own middleware. LangChain never tells a middleware which part is your own prompt.
  Pass it as `own_prompt`, and the approved text replaces only that; everything around it reaches the model as received.
  - Pass the whole prompt you give the agent, exactly as you give it: the `system_prompt` string or `SystemMessage` you
    gave `create_agent`. In LangSmith Managed Agents it is the text of your agent's `instructions.md`, which the
    runtime puts after its platform prompt. Keep `instructions.md` deployed: `own_prompt` does not take its place, it
    tells the middleware where it is.
  - Only the `own_prompt` text is removed, matched exactly. Any other text of your own (text you join onto it, the
    rest of a prompt you build from parts) stays beside the approved text. Text kept from outside the `own_prompt`
    text is not reviewed in AirPrompter: what a middleware or the harness adds, and any text of your own beyond
    `own_prompt`, reaches the model as it is.
  - The swap happens only when the `own_prompt` text appears exactly once across the message's text blocks, whole inside
    one of them. A `SystemMessage` with several text blocks is never matched, so give the prompt as one block. Blank,
    missing (a middleware rewrote it, or your copy drifted) or there more than once, the whole message is replaced as
    without the option, and `adapter_own_prompt_not_found` is logged once per slot and reason, with `reason` `blank`,
    `not_found` or `ambiguous`. The `own_prompt` text never runs beside the approved one.
  - Several agents on one middleware: give `own_prompt` as a dict keyed like `slots`, from each agent's `name` to its
    own prompt (`"default"` for the rest). An agent the dict does not name runs as if `own_prompt` were unset: the
    whole message is replaced, and nothing is logged. A value that is not text, or a plain message or text
    block dict (`{"role": ..., "content": ...}`), raises TypeError at `airprompter(...)`, not at a call: pass the string or the
    `SystemMessage`.
  - Deep Agents: a subagent declared as a fork inherits the lead's middleware, `airprompter(...)` included, and keeps
    the lead's system prompt byte for byte (its own instructions travel with the task), so with the lead's
    `own_prompt` it swaps cleanly. Any other subagent gets none of it: give it its own `airprompter(...)`.
- **The run's input** comes from `context["airprompter"]` (`subject`, `tags`, `variables`; LangChain's `thread_id`
  stands in for the subject's conversation, and decides the arm under a test split by run, whatever the subject).
  `input=lambda context, state: RunInput(...)` replaces it; it is read again
  before each model call, so a tag a classifier step wrote to graph state reaches a later slot's variant rule.
- **The model:** the release's model wins, built from yours where it can keep your key and endpoint (the same
  provider, or your own gateway); another provider's model is built with `init_chat_model`, keyed from that provider's
  environment. `model_for=lambda release_model_id, caller_model: ...` answers a chat model or an id; None declines. A
  model that cannot be built leaves the request untouched (`model_unresolved`, one error row per run, logged once).
- **The sealed settings** go on as `model_settings` (`temperature`, `top_p`, `max_tokens`, `stop`, `reasoning_effort`),
  over your constructor's values.
- **Use `ainvoke` with an async variable source.** Sync `invoke` runs sync sources only and starts no event loop: an
  async one makes that slot pass through as `variables_unfilled`.
- **Errors:** a provider error is raised as is (LangChain does not wrap it in Python) and reaches the row with its class
  when the idle sweep ends the run; a retry that succeeds does not fail the run. A tool error ends exactly as it does
  without AirPrompter and counts as a failed tool call.
- **Interrupts:** a pause and a resume in the same process are one run. A resume after the idle sweep, or on another
  host, is a new run on the same subject: it keeps its arm and counts again.

**Prompts as tools.** A prompt of your agent can be a tool the model calls. Name it in `tools`; you write no tool
function and no second agent:

```python
from airprompter_agent.frameworks.langchain import PromptTool, airprompter

agent = create_agent(ChatOpenAI(model="gpt-5"), middleware=[airprompter(ap, slots="support-routing", tools={
    "billing_help": PromptTool("billing-reply", description="Helps with a charge, an invoice or a refund.",
                               arguments={"order_id": "The order the customer names."}),
    "technical_help": PromptTool("technical-reply", description="Helps when the product does not work."),
})])
```

> **Warning: your agent's middleware does not cover a prompt tool.** It sees the call to `billing_help`, and nothing
> inside it: not the prompt's model calls, and not the calls of the tools you give the prompt. An approval, PII,
> call-limit or audit middleware on the agent does not apply there. Put it on the prompt tool as well, in `middleware`;
> it runs before AirPrompter's own.

```python
from langchain.agents.middleware import HumanInTheLoopMiddleware

PromptTool("billing-reply", description="Helps with a charge, an invoice or a refund.", tools=[refund],
           middleware=[HumanInTheLoopMiddleware(interrupt_on={"refund": True})])  # a refund waits for a person
```

**An approval that may take over an hour, outlive a restart or be answered by another replica needs `tool_model`**, the
model prompt tools run on. Without it, the prompt does not go on after the approval, and the agent is told so:

```python
airprompter(ap, slots="support-routing", tools=tools,
            tool_model=lambda context: ChatOpenAI(model="gpt-5", api_key=key_of(context["tenant"])))
```

- **What a call does.** It runs the slot's approved prompt on its own model and settings, with the `request` the model
  writes as the user message, and answers with the prompt's text. The tool sees none of the rest of the conversation.
  The version is read at the call: a new release reaches the next request with no rebuild, and a run that has placed the
  slot stays on its version. The model is built from the parent request's, by the same rules (your key, your gateway,
  `model_for`).
- **One run.** The call joins the request's run, with its subject, tags and arm. The prompt has its own row, its step
  is the tool's name, and the parent counts one tool call. A run reference holds 8 slots: with more prompts in one run,
  the later ones are counted but take no feedback.
- **Variables.** Each prompt takes, from the run's variables, those it declares. `arguments` names the ones the model
  fills, as required text in the tool's schema. Your own value and a registered source win over the model's, also when
  the source finds nothing; `model_wins=["order_id"]` turns that round for a name. A model's value always renders
  fenced, as end-user text. A model can never set the subject or the tags. An argument the served version does not
  declare, and a run's variable no prompt of the agent declares, is logged once as `run_variable_undeclared`.
- **When it cannot answer** (the slot is disabled or not in the release, a required variable is missing, no model for
  the release's id, arguments that are missing or not text, an empty answer, a provider error) no model runs without a
  prompt: the agent reads an error result, "billing_help could not answer (slot_disabled). No action is confirmed. Do not
  say that anything was done; tell the user this could not be completed now.", and `adapter_prompt_tool_failed` logs the slot,
  the tool, the reason, the run and `acted`. A lookup that fails once fails that call, not the next one. `acted` is
  true, and the result says that some of its actions may have run, if one of the prompt's own tools had already been
  called; one a human rejected does not count, and when in doubt it is true. A tool the model
  provider runs itself (a hosted or MCP tool) is not seen here. The prompt's agent stops at its next
  model call: its middleware's start hooks still run, and a `ModelRetryMiddleware` among them retries the refusal,
  with its delays, before the agent reads it. Nobody is asked to review an answer that is not there, except on a
  resumed call by middleware of your own that asks around the model call: it sees an empty one.
- **An approval inside the prompt** always gets its own answer, whatever a release or a deploy changed meanwhile: an
  approved action runs, once, a rejected one does not, and the answer never counts for another question, except one that
  middleware of your own asks around the model call of a resumed call. Keep the tool's name and the approval middleware
  through a deploy, though. As with any LangChain tool, an answer whose question is no
  longer in your code goes to the agent's next one.
- **The model a call runs on.** With `tool_model`, always that one: a chat model, or a function (not async) of the runtime
  context, so each customer keeps its own key. Without it, the model whose answer asked for the tool, held in this
  process until the agent goes on or ends, for an hour at most, and never lent to another request. A call in progress
  always finds its model. Of the calls that wait on an approval (paused inside the tool, or not started for five
  minutes), a process keeps the newest 1,000.
- **When there is none** (an approval past the hour or the 1,000, a restart, another replica, a finished thread replayed, a
  `tool_model` that raises or answers no model), the prompt's model is not asked, and the agent reads the error result
  `caller_model_unknown`; `tool_model` is the remedy. An approved call of the prompt tool itself then calls no model and
  none of the prompt's tools. The other tools of that answer run as usual, once. The event's `error` says why `tool_model` gave none: the class of what it raised, or `not_a_chat_model`.
- **Options.** `tools` gives the prompt LangChain tools of its own, at most `max_model_calls` model calls per call
  (10). That does not bound a prompt tool whose own tool calls the parent agent again: do not build that loop.
  `return_direct=True` ends the turn with its answer. LangChain ends it on an error too, so there the text is one a
  customer may read: "Sorry, this could not be answered right now." Streamed tokens carry the tool's name as
  `lc_agent_name` and the tag `airprompter:tool:<name>`.
- **Names.** One tool per slot, and never a slot in `slots`: `airprompter(...)` refuses it, and a name that is not a
  tool name. A tool of your own with the same name raises `ValueError` when the model calls it, before it runs.
- **The description lives in your code.** A release does not carry it.

**Tools of your own.** Keep passing them to the agent; they and the prompt tools work side by side, and adding one needs
nothing in AirPrompter:

```python
from langchain.tools import tool

@tool
def refund_order(order_id: str) -> str:
    """Refund an order."""
    return refunds.create(order_id)

agent = create_agent(ChatOpenAI(model="gpt-5"), tools=[refund_order], middleware=[airprompter(ap, slots="support-routing")])
```

Start with `report_tools=True` and the agent's Settings in AirPrompter lists them: name, description and input names,
never what a tool receives or returns. It is off by default. See
[docs/telemetry.md](../docs/telemetry.md#your-own-tools-on-the-settings-page-off-by-default).

### LiteLLM

```python
import litellm
from airprompter_agent.frameworks.litellm import instrument

llm = instrument(ap, litellm, slot="support.reply")
with ap.run(subject=user_id):
    reply = llm.completion(model="gpt-5", messages=[{"role": "user", "content": question}])

async with ap.run(subject=user_id):   # async calls and streams alike
    async for chunk in await llm.acompletion(model="gpt-5", messages=messages, stream=True):
        ...
```

`instrument` is the openai adapter's proxy over LiteLLM's module functions: each `completion` and `acompletion` call,
streamed or not, is placed and measured when you make it (an async call places with `place_async`). The approved text
goes in the system position, the release's model and sealed settings go on the call, and the call is measured into the
open run, a stream to its end; with no run open, the call is a one-call run. A stream's usage is what LiteLLM asks the
provider for (1.111 does so on its OpenAI path), so you need not pass `stream_options`. A call naming the release's model, bare or with LiteLLM's provider
prefix (`openai/gpt-5` for `gpt-5`), or naming none, runs on it; another id (a deployment, a Bedrock id, a gateway
alias) needs `model_for=lambda release_model_id, caller_model: ...`, or the slot declines and your call goes out as you
wrote it. A call with `fallbacks` (or `context_window_fallback_dict`) declines too: another model could answer it.
Only `completion` and `acompletion` on the instrumented module are wrapped: calls made on `litellm` itself, a `Router`,
`text_completion`, `responses` or `batch_completion` are not placed. Python only: TypeScript has no LiteLLM, so there
is no twin.

**The callback, for calls made outside any run.** `litellm.callbacks = [AirPrompterLiteLLMCallback(ap)]`, with
`metadata=litellm_metadata(rendered)` on the call: each is a one-call row. It reads only `metadata["airprompter"]`: the
slot's tag and a signed run reference, which is the authority (a reference that does not verify, or names no entry for
that tag, files nothing; a call sent under another model is not counted). Don't use it to measure inside `ap.run`:
LiteLLM logs a call after it returns (on a thread pool, or a logging worker for async calls), usually after the run has
ended. With `placed = run.place(slot)` and `metadata=litellm_metadata((run, placed))` (a slot name, `(run, slot)`, is
accepted too) a record that reaches the live run is recorded into it, and one
that arrives later is dropped with one `adapter_late_record` log; the run's row then says its call was not measured
(`callsReportedRuns` 0, protocol 0.4.1), never that it made none. An instrumented call drops `metadata["airprompter"]`,
so the callback never counts it twice. `litellm_params(placed)` is the release's model and settings as keyword
arguments, for a call you place yourself; outside a run, `litellm_params(rendered)` (or a workflow step) with
`metadata=litellm_metadata(rendered)`. A Claude model gets the temperature and not `top_p` beside it, and the callback
counts that run as one that left a sealed setting off (`settingsLeftOffRuns`), as `instrument` does: in a run from the
run's own placement, otherwise (outside a run, a prompt or workflow step rendered inside one) from what
`litellm_metadata` carries. A call LiteLLM reports it sent with both `temperature` and `top_p` is not counted; when
LiteLLM does not report what it sent, the placement or the metadata decides.

**Troubleshooting: the callback never fires, or fires for an agent you stopped.** LiteLLM 1.111 (as tested; other
releases may differ) keeps one callback
per class in its success and failure lists, and copies `litellm.callbacks` into them the first time it sees them.
Register one `AirPrompterLiteLLMCallback` per process, at start-up, pointed at your agent; a second one of the same
class is not added, and setting `litellm.callbacks = []` does not remove the first. To replace it, drop the old one with
`litellm.logging_callback_manager.drop_callbacks([old])` (LiteLLM 1.111) before registering the new one.

### OpenAI Agents SDK

Outside the stability promise for now, while `openai-agents` is 0.x: any release may change it.

Govern the entry agent once. You get back a copy of it, and of every agent it can hand off to, whose model calls run on
the approved prompt, model and settings of each agent's slot. Run it with your usual runner, inside `ap.run`:

```python
from agents import Agent, Runner
from airprompter_agent.frameworks.openai_agents import govern_agent, held_stream

billing = Agent(name="billing", instructions="Answer billing questions.", model="gpt-5")
triage = Agent(name="triage", instructions="Route the request.", model="gpt-5", handoffs=[billing])
governed = govern_agent(ap, triage, slots={"triage": "triage", "billing": "billing-reply"})

with ap.run(subject=user_id):
    result = await Runner.run(governed, message)       # one run, across every agent, tool and handoff

with ap.run(subject=user_id) as run:
    events = held_stream(run, Runner.run_streamed(governed, message))   # holds the run until the events finish
async for event in events:                             # read after the block: still that one run
    ...
```

- **What it does.** Each copy gets a wrapped `Model`. On every model call it places the agent's slot (`slots` maps
  agent names, `default` allowed, or one string for every agent), replaces the system text with the approved text, runs
  the release's model (built by `model_provider`, default `MultiProvider()`, or `model_for`) with the sealed
  temperature, top-p, output cap and reasoning effort, and measures usage. A stop sequence has no Responses parameter:
  it is reported once (`adapter_inference_unsupported`), never sent. Every agent the walk reaches is copied, mapped or
  not, so no path leads back to an original; handoff cycles are fine, and a handoff whose target is chosen at run time
  is governed when it runs (on a copy made for that call, so a factory that builds an agent per request pins none). Your agents, their `model`, `handoffs` and `hooks` are never changed.
- **One request is one run.** Inside `ap.run`, every agent, tool and handoff joins that run, with one step per agent
  name. With no run open, each model call is a one-call run (`run_scope_missing`, logged once). Nothing reads tracing,
  so measurement is the same with tracing off.
- **Your hooks still fire.** Each copy's `hooks` count tool calls and pass every event on to your agent's own `hooks`.
- **A custom model provider** you give your `RunConfig` goes in `model_provider` too: the wrapped model never sees the
  run's config. **`RunConfig.model` runs ungoverned:** in this SDK it wins over every agent's own model, so the wrapped
  model never runs: your own prompt goes to that model and nothing is measured. Give the agents their models instead.
- **Your own prompt runs** when nothing can be served (nothing promoted, an unlock, a disable, a slot that is not in
  the release, an agent with no slot): the request goes to your model exactly as the Runner built it, including the
  Runner's implicit settings for a named model, and nothing is measured. A release model the provider cannot build
  declines for the run (`model_unresolved`).
- **Checkpoints.** The approved text is stripped from the response of every stream event on a governed call; a
  `ModelResponse` holds no provider payload in this SDK, so a `RunState` you serialize never holds it.
- **Streams.** `Runner.run_streamed` returns before the first model call. Consume `stream_events()` inside `ap.run`,
  or wrap it there with `held_stream(run, result)`: it holds the run (`run.hold()`) and releases it when the iteration
  finishes, is closed or cancelled, with the error's class if it raises. Read after the block without it, the run ends
  at once and the stream breaks into several runs. A held stream nobody iterates, or that nothing records on for
  `run_idle_timeout_ms`, ends at the idle sweep, and records after that are dropped (`run_late_record`).
- **Approvals.** A tool with `needs_approval` returns with `interruptions`. Open the run yourself so it stays open:
  `session = ap.open_run(subject=user_id)`, run inside `with ap.with_run(session):`, keep `session.run_ref` if
  `result.interruptions`, else `session.end()`. Resume with `ap.open_run(subject=user_id, resume=ref)` and
  `await RunState.from_string(governed, saved)`: in the same process before the sweep that is the same run; after it,
  or on another host, a new run with the same subject and arm.
- **Agents as tools.** Govern first, then make the tool: `govern_agent(ap, sub, ...).as_tool(...)`. `sub.as_tool()` on
  the original runs ungoverned and uncounted; a name in `slots` the walk never reaches is logged once
  (`slot_unreached`), the usual sign of that mistake.
- **Limits.** A hosted tool (web search, file search, code interpreter, hosted MCP, image generation, tool search) runs
  on the provider and fires no hook, so it is not counted and a call that offers one reports its tools as unobserved;
  local tools (function, MCP, computer, shell, apply-patch) are counted. A
  failed function tool is an error only when it reports the SDK's default failure text: a tool with its own
  `failure_error_function` counts as a call, not an error. Output guardrails with server-managed history
  (`conversation_id`, `previous_response_id`, `auto_previous_response_id`) raise the SDK's `UserError` on a governed
  agent: the SDK allows that only for its own Chat Completions model, and a governed agent's model is the wrapper.

**Coming from an earlier candidate?** The wrapped clients, the explicit helpers, the old integrations package and the
match on rendered text are gone; the [CHANGELOG](../CHANGELOG.md) entry for this release maps each one to its adapter.
To keep placing the text yourself, leave out `slot` and call inside `with ap.attribute(rendered):`. An Azure deployment
or a gateway alias whose id is not the release's needs `model_for`, or nothing is measured.

Tested against clients shaped like the real ones in CI, and held to the recorded conformance fixtures
(`conformance/frameworks`) with the real `openai`, `anthropic`, `litellm`, `langchain`, `openai-agents` and `pydantic-ai-slim` at their pinned versions in CI and at
their newest releases weekly (`.github/workflows/wrap-latest.yml`; `WRAP_LIVE=1 python -m pytest
tests/test_frameworks_live.py` locally). **Writing an adapter:** `airprompter_agent.frameworks.contract` is the contract (`acquire_run`,
`choose_model`, `settings_for`, `measure_call` / `begin_measure`, `ADAPTER_EVENTS`, the run types); it is outside the
stability promise. See [CONTRIBUTING.md › Adding a framework adapter](../CONTRIBUTING.md#adding-a-framework-adapter).

### Pydantic AI

Outside the stability promise for now: it came after the promise was drawn, and any release may change it. Python only.

Install the extra with your provider's (`pip install "airprompter-agent[pydantic-ai]==0.4.10" "pydantic-ai-slim[openai]"`;
the extra brings no provider) and start `ap` as in [Quick start](#quick-start). Then add one capability to the agent.
Each `agent.run` (and `run_sync`, `run_stream`, `run_stream_events`, `iter`) is then one run on the approved
instructions, model and sealed settings of the agent's slot, however many model and tool calls it makes:

```python
from pydantic_ai import Agent
from airprompter_agent import RunInput
from airprompter_agent.frameworks.pydantic_ai import RUN_REF_KEY, AirPrompter

agent = Agent("openai:gpt-5-mini", name="support", deps_type=Deps, capabilities=[AirPrompter(ap, slots="support.reply", input=lambda ctx: RunInput(subject=ctx.deps.user_id))])
result = await agent.run("Where is my order?", deps=deps)
ap.feedback(result.response.metadata[RUN_REF_KEY], {"thumbs": "up"})   # the reference rides on each response
```

- **What it replaces.** The approved text stands in for the agent's literal `instructions`, its `@agent.instructions`
  functions, `instructions=` on the run and `system_prompt` (dropped from the request, never from your history).
  Instructions a toolset or another capability contributes under an `id` stay, so the model still knows its tools; a
  toolset's instructions with no `id` are replaced too.
- **The model.** The caller's model serves when its name is the release's. A release id with no provider prefix, or
  the caller's own provider's prefix, is built as the caller's model class on the caller's provider with its model-level
  `settings`, so your key, base URL, HTTP client and headers stay (a caller model of another shape, such as a
  `FallbackModel`, declines such an id: give it `model_for`); another `provider:` id is `infer_model`'s, with that provider's own key from its
  environment. `model_for(release_model_id, caller_model)` answers a `Model`, an id, or None to decline; a model that
  cannot be built declines for the run (`model_unresolved`, one error row) and your own request goes out.
- **Settings.** The sealed temperature, top-p, output cap, stop sequences and reasoning effort go on the request as
  `ModelSettings` (`temperature`, `top_p`, `max_tokens`, `stop_sequences`, `thinking`) over your own, and a value you set
  differently is logged (`adapter_inference_overridden`). A setting the model will not send is logged as left off
  (`adapter_inference_unsupported`, once per slot and model): one its class ignores, `thinking` on a model that does
  not take it (reason `client`), or sampling on an OpenAI model while it reasons (reason `thinking`: on a model that
  reasons by default, such as `gpt-5`, the sealed temperature is dropped). A provider-specific effort you set
  (`openai_reasoning_effort`) would win over the sealed one, so it is removed and logged as overridden. The call goes
  out either way.
- **One request is one run.** The capability joins `ap.current_run()`, so inside `with ap.run(...)` several
  `agent.run` calls are one run, and an agent you run from a tool joins its parent's run (give it the capability too,
  with a slot map: `slots={"triage": "support.triage", "reply": "support.reply"}`). It ends only the runs it opened. The
  step is the agent's `name`; Pydantic AI names an unnamed agent after the variable it is assigned to.
- **Input.** `input(ctx)` builds the run's input from the `RunContext` (sync or async); `ctx.conversation_id` fills
  `conversation_id`. It is read again before each model call, so a tag a tool writes into your deps reaches a slot
  not yet placed (its variant rule sees it); a slot already pinned stays.
- **The run reference** is in each response's `metadata` under `airprompter_run_ref`, which Pydantic AI never sends to
  the model, so it survives `all_messages()`. `run_stream`'s final response is the stream's own and carries none: read
  `run.run_ref` inside `with ap.run(...)`, or the result of `run_stream_events`.
- **Deferred tools.** A run that ends on `DeferredToolRequests` is parked, not ended. The next `agent.run` whose
  history ends in that response (with `deferred_tool_results`) continues it: one run row. After the idle sweep, or on
  another host, it is a new run with the same subject and version, and counts again.
- **Fallbacks and failures.** A `ModelFallback` candidate gets your own request for that attempt, never the approved
  text, and is not measured; the failed attempt on the pinned model is recorded with its error class. The capability
  sits inside a `ReinjectSystemPrompt` (which Pydantic AI's UI adapters add per run), so a reinjected `system_prompt`
  is dropped too. A tool that raises `ModelRetry`, `ToolFailed` or any error counts as a failed call; a
  deferral does not count. A failed model call is recorded with its class and re-raised; a stream you leave early ends
  the run, its call recorded without usage.
- **What stays in your history.** AirPrompter writes only the reference. Pydantic AI renders the instructions it sent
  into the history's `ModelRequest.instructions`, so a history you save holds the approved text: it is your own record,
  in your process, and never reaches AirPrompter.
- **Durable execution is not supported.** On an agent with a durability capability (Temporal, DBOS, Prefect) the
  capability does nothing: your own prompt runs, nothing is measured, and `durable_execution_unsupported` is logged
  once. Realtime sessions are not supported either.

### LangGraph

A graph you wired by hand has no middleware list, so AirPrompter is its chat model. Wrap the model you already use, use
the wrapper wherever the graph used the model, and put `ap.run` around the invocation. Nothing else in the graph changes.

```python
from langchain_openai import ChatOpenAI
from airprompter_agent.frameworks.langgraph import airprompter_chat_model

model = airprompter_chat_model(ap, ChatOpenAI(model="gpt-5"), slots={"research": "support.research", "draft": "support.draft"})
researcher = model.bind_tools(tools)  # your nodes call researcher and model; edges and ToolNode stay as they are
with ap.run(subject=user_id):
    out = graph.invoke({"messages": messages})  # one run, a step row per node
```

- **Slots by node.** `slots` is one slot for every node, or a map from node name to slot (`"default"` for the rest). The
  node name is the step. An unmapped node passes through unmeasured, on your own prompt.
- **What changes on the call.** The approved text replaces the first system message, or goes first. The release's
  model runs: yours when the ids match, the same provider's on your client's key and endpoint when they do not, or what
  `model_for(release_model_id, your_model)` answers (None declines). Sealed settings go on the call over your model's
  own. `bind_tools` and `with_structured_output` bind on the release's model at call time.
- **Sync and async.** `invoke` and `stream` place with `place`, so a coroutine variable source cannot run there and the
  slot passes through as `variables_unfilled`; use `ainvoke` or `astream` with one.
- **One run.** Inside `ap.run`, every model call in the graph is one run; with none open, each call is its own run,
  logged once as `run_scope_missing`. Consume `graph.stream` inside `ap.run`; in `messages` mode the tokens are the
  bare model's.
- **Tools** are counted from the tool results after the last AI message each model call receives, once per
  `tool_call_id`. A tool batch no model call follows is not counted.
- **Interrupts.** A graph that pauses owns its run: `run = ap.open_run(input)`, `with ap.with_run(run):
  graph.invoke(...)`, then `run.end()`, or on `__interrupt__` `run.end(interrupted=True)`; resume under
  `ap.open_run(RunInput(..., resume=run.run_ref))` and end that. After the idle sweep or on another host the resume is
  a new run on the same subject. AirPrompter writes nothing into graph state.

## Parity with the TypeScript SDK

Same protocol (0.4.x, `protocol/VERSION`), same vectors, same store layout. The
conformance suite (`tests/test_protocol_vectors.py`, `tests/test_spool.py`)
runs every vector the TypeScript SDK runs, and `tests/test_interop.py`
opens a store the TypeScript SDK wrote (encrypted A slot, spool segment,
a `run_ref` minted there).

| Area | TypeScript | Python |
|---|---|---|
| Canonical JSON, release digest, sticky assignment, workflow steps | ✓ | ✓ (same vectors, incl. UTF-16 key order for astral characters) |
| Trust chain R1–R5 / M1–M12, ES256 P1363 | ✓ | ✓ (`cryptography`) |
| A/B slot store, AAD binding, anti-rollback, KEK rotation | ✓ | ✓ (byte-compatible; interop test) |
| Key providers | file, custom (+ optional packages) | file, custom, kms (boto3), vault (hvac), os_keystore (keyring) |
| `.apbundle` (HPKE X25519 / AES-256-GCM, RFC 9180 A.1 vector) | ✓ | ✓ |
| Render, trust-aware fencing, `run_ref`, feedback catalogue | ✓ | ✓ |
| Spool writer: minute windows, segments, both budgets, `dropped` rows | ✓ | ✓ (same vectors) |
| Sync: resident / on_invoke / offline, edge pointer, root rotation, held-back generations | ✓ | ✓ |
| Telemetry daemon (`daemon.md`): `daemon.json` discovery, segment manifests, the hand-over both ways | ✓ | ✓ (same vectors) |
| Apply control: update window (DST-safe), `on_staged` hook, Freeze precedence, heartbeat | ✓ | ✓ (`zoneinfo`) |
| `observe()`: OpenAI / Anthropic / Bedrock usage, error classes | ✓ | ✓ + SDK objects, async variant |
| Variable sources (`variables`, `needs()`, `status().variables`, fenced by the stricter trust, workflow steps) | ✓ (`renderAsync`) | ✓ (`render()` runs plain callables on threads; `render_async()` awaits coroutine functions) |
| Framework adapters on one contract (`frameworks/contract`) | openai, Anthropic, Vercel AI SDK, LangChain, LangGraph, Mastra, OpenAI Agents SDK; the no-code steps core | openai, anthropic (sync + async), LiteLLM (`instrument`, sync + async; a callback outside runs), LangChain (sync + async), LangGraph (sync + async), OpenAI Agents SDK, Pydantic AI |
| Spool upload on hosts | `airprompterd` uploads every writer's segments under that writer's own report (T26); with no live daemon the runtime uploads its own (S5) | ✓ (`SpoolUploader`, `upload_now()`, `TelemetryOptions(upload=False)`) |
| Serverless flush under the runtime's own grant (`flushTelemetry`, `requestUploadGrant`) | ✓, awaited before `invoke()` returns (S5) | ✓ (`flush_telemetry()`, `request_upload_grant()`, `TelemetryOptions(flush="background")` opt-out) |
