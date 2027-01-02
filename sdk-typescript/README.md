# @airprompter/agent-sdk (TypeScript)

Run the prompts and workflows your team approved in AirPrompter on your
own systems. The SDK pulls signed releases, keeps them in an encrypted
restart-safe store, renders with trust-aware variables, and writes
content-free telemetry to a local spool. Nothing AirPrompter runs is on
your request path; with the network gone, the last verified release keeps
serving.

Node 22+, ESM and CJS, no runtime dependencies beyond `node:crypto`.

## Packages

One install. Everything below is in the one package; you import the part you
use, and a part you do not import is not loaded.

```bash
npm install --save-exact @airprompter/agent-sdk@0.4.10
# With a satellite, pin each one to the same version:
npm install --save-exact @airprompter/agent-sdk@0.4.10 @airprompter/datastore-s3@0.4.10 @airprompter/agent-otel@0.4.10
```


[docs/stability.md](../docs/stability.md) says what the SDK promises and the
support floors.

| Import | Use it when |
| --- | --- |
| `@airprompter/agent-sdk` | `AirPrompterAgent` and its option and result types. Everything else is reached through a subpath. |
| `@airprompter/agent-sdk/core` | You need the protocol without any I/O: verify a manifest or a key set, canonical JSON, arm assignment and the ramp walk, render a template, run output checks or a golden set, open a bundle, the telemetry row schemas, the control-plane HTTP client, the port interfaces. Nothing here opens a file, a socket or a timer at import. |
| `@airprompter/agent-sdk/sync` | Your CI pulls and verifies releases (`syncOnce`), or a host holds them in the encrypted slot store and decides when they apply (`SlotStore`, the apply policy and its windows, the customer's datastore). |
| `@airprompter/agent-sdk/runtime` | Your application renders and assigns over a release **it already holds**: a bundle you loaded, a release from the store or a datastore row, with no store or network of its own (`BundleRelease` from `/core` + `ReleaseResolver`); the run session, `observeCall`, and the `ap.attribute` scope. What the framework adapters share is on `/frameworks/contract`, not here. |
| `@airprompter/agent-sdk/telemetry` | Your own instrumentation writes the content-free spool (`SpoolWriter`, `DirectorySink` / `MemorySink`) and ships it under a grant (`SpoolUploader`, or to any `UploadSink`). |
| `@airprompter/agent-sdk/testing` | The kit a customer's CI imports: `FakeControlPlane`, `MemoryFs`, `FakeClock`. Never loaded by the runtime. |
| `@airprompter/agent-sdk/frameworks/openai`, `/frameworks/anthropic`, `/frameworks/ai-sdk` | The OpenAI and Anthropic clients and the Vercel AI SDK as adapters: the approved text, model and settings go on every call, measured into the run ([Use with your framework](#use-with-your-framework)). Their frameworks are optional peers, and these subpaths import nothing of them at run time. |
| `@airprompter/agent-sdk/frameworks/mastra` | One processor for a Mastra agent's `inputProcessors` and `outputProcessors` ([Mastra](#mastra)). `@mastra/core` is an optional peer, and this subpath imports nothing of it at run time. |
| `@airprompter/agent-sdk/frameworks/langchain` | Middleware for LangChain's `createAgent`. `langchain`, `@langchain/core` and `zod` are optional peers: install them to use this subpath, and no other subpath loads them. |
| `@airprompter/agent-sdk/frameworks/openai-agents` | An OpenAI Agents SDK agent and every agent it hands off to, governed ([OpenAI Agents SDK](#openai-agents-sdk)). `@openai/agents` is an optional peer, loaded at the first model call. Outside the stability promise for now, while `@openai/agents` is 0.x. |
| `@airprompter/agent-sdk/frameworks/langgraph` | A chat model for a LangGraph graph wired by hand. `@langchain/core` is an optional peer, and `langchain` too when the release's model must be built (`initChatModel`). |
| `@airprompter/agent-sdk/frameworks/contract` | The contract every adapter follows, for writing your own. Outside the stability promise: any release may change it. |
| `@airprompter/agent-sdk/frameworks/steps` | A no-code automation step (one invocation per step, nothing kept warm): `createAutomationClient` — Get prompt, Report run (through `ap.reportRun`, the run's one count), slots and variables for field schemas, rollout events for a polling trigger — over a signed copy kept in the platform's own storage. The core of the [Zapier app](../integrations/zapier/) and the [n8n nodes](../integrations/n8n/), which import the SDK only through it. Outside the stability promise for now; TypeScript only. |

Everything runs on your systems.

Each subpath exports a curated list, and that list is what the SDK promises:
[docs/stability.md](../docs/stability.md) says what is inside the promise and
what is not, and `test/publicSurface.test.ts` pins every name.

Beside it, separate packages only where a dependency footprint earns one. Each
takes `@airprompter/agent-sdk` as a peer at the same version, so an application
never holds a second copy:

| Package | Use it when |
| --- | --- |
| `@airprompter/agent-otel/exporter` | Your OpenTelemetry collector takes the windows instead of AirPrompter (`otlpUploadSink`, `spoolRowsToOtlp`): OTLP/HTTP metrics, no grant, no Agent key. Renamed from the earlier OpenTelemetry package. |
| `@airprompter/datastore-s3`, `-postgres`, `-redis`, `-azure-blob`, `-gcs` | Your own datastore carries releases to your runtimes ([docs/datastore.md](../docs/datastore.md)). |

The direction is fixed and linted: `core` imports nothing of ours; `sync`,
`runtime` and `telemetry` import `core` and never each other; `agent.ts` and
`frameworks/` import those; the `airprompter` binary is built from the sources.
`scripts/lint-imports.mjs` refuses an upward import or a path past a layer's
barrel (`../core/index.js`; a barrel is internal, and the subpath is the
curated `public.ts` beside it), and `test/packageShape.test.ts` pins the edge set
and the exports map, proves two copies in one lockfile agree (an error, a
release and a sink from one copy are recognised by the other, never
`instanceof`), and holds each subpath under its size budget
(`airprompter.sizeBudgetBytes` in `package.json`).

```ts
// The runtime alone, over a bundle committed beside the code: no store, no daemon, no network.
import { BundleRelease, trustedRootFromPinnedKey } from "@airprompter/agent-sdk/core";
import { ReleaseResolver } from "@airprompter/agent-sdk/runtime";

const root = trustedRootFromPinnedKey({ purpose: "platform", environment: "prod", pinnedRoot: PINNED_ROOT_JWK });
const loaded = BundleRelease.load({ bundle: JSON.parse(readFileSync("release.apbundle", "utf8")), root, scope, now: new Date().toISOString() });
if (!loaded.ok) throw new Error(`bundle refused: ${loaded.reason}`); // the same chain as OTA: signatures, scope, expiry, every payload hash
const runtime = new ReleaseResolver({ release: loaded.release.current(), runRefKey, agentId: scope.agentId, target: scope.target, instanceId, nowMs: Date.now });
const slot = runtime.resolve("support.triage", userId);
if (slot.ok) {
  const r = runtime.render(slot, { team: "Billing", ticket: userMessage }); // { text, model, versionId, arm, generation, runRef, tag }
}
```

## Quick start

```ts
import { AirPrompterAgent } from "@airprompter/agent-sdk";

const ap = await AirPrompterAgent.start({
  organizationId: "org_…",
  agentId: "agt_…",
  target: "prod",
  apiKey: process.env.AIRPROMPTER_AGENT_KEY, // an Agent key (distribution kind); omit to run fully offline
  // AirPrompter's production root key. The signing keys under it are read from
  // https://api.airprompter.com/roots/prod/root.json, and used only if they verify against this key.
  root: { pinned: { kty: "EC", crv: "P-256", x: "hYhEFO-xyNoWyt5x0BgshEmNXPN1_mzDLISlT4nTDzE", y: "OTbj5sdj8qKiIPzCsrdD297_vlNqahPTZWGgoa9cOtE" } },
  sync: { mode: "resident", pollSeconds: 30 },
});

const r = ap.prompt("support.triage").render({ team: "Billing", ticket: userMessage });
// observe() times the call, reads `usage` off the provider's response (OpenAI, Anthropic, Bedrock),
// classifies a failure into the closed error set, and returns the result unchanged.
const reply = await ap.observe(r, () => openai.chat.completions.create({ model: r.model, messages: [{ role: "user", content: r.text }] }));
// …or let an adapter place the approved text, model and settings for you (see "Use with your framework"):
//   const openai = instrument(ap, new OpenAI(), { slot: "support.triage" });
// …or report by hand: ap.report({ tag: r.tag, artifactId: r.artifactId, versionId: r.versionId, arm: r.arm, model: r.model, status: "ok", latencyMs, tokens: { input, output } });
ap.feedback(r.runRef, { thumbs: "up" });
```

`test/readmeQuickStart.test.ts` runs this block as written against the fake
control plane, so it is the code that works.

**The root.** `root.pinned` is the trust anchor: a release is served only if
it verifies under that key. The key alone does not name the signing keys
under it, so the agent reads the root document too, and for AirPrompter's
own roots it knows where: production (above, key id
`044af6e83353a2ea3758cc3feb3b1b7031c82bda5d6cd9287ba7730363e11793`) at
`https://api.airprompter.com/roots/prod/root.json`, and AirPrompter's dev
deployment (key id
`86267aa3dc49005a0c1474d5c9c06bd7e1d0e835da715a864c1eca706545df91`, with
`hostedEnvironment: "dev"`) at
`https://api.airprompter.dev/roots/dev/root.json`. Copy the key into your
source, as above; `HOSTED_ROOTS` in `@airprompter/agent-sdk/core` holds the
same keys, for comparison. `hostedEnvironment` names AirPrompter's
deployment, never your app's `target`. Any other root (the local registry
`airprompter dev` prints, or your own service) has no default: add
`sync: { rootUrl: "https://<your service>/roots/<env>/root.json" }`. A
start that would sync without one fails with `AgentStartError`
(`invalid_options`) saying so, rather than start and never verify a
release; with a vendored bundle or a datastore it starts and logs
`root_url_missing`, since only the keys they carry verify. An explicit
`rootUrl` always wins. A runtime that never syncs (no `apiKey`, or
`sync.mode: "offline"`) needs no root URL. The document is read with its
ETag, so an unchanged root costs one 304.

`render()` never touches the network. A variable declared `end_user` is
fenced (`<ticket>…</ticket>`) so the model sees where untrusted input
starts and stops; a missing required variable throws; a value for a
variable the slot did not declare throws.

## What happens at start

1. The store is read before any network call. The active slot is
   verified (signatures, hashes, generation counter, expiry); if it does
   not verify, the other slot is tried.
2. A vendored `.apbundle` (`vendoredBundle`) — committed beside the code
   or read from a column — is opened and verified the same way. With
   nothing verified in the store it is staged and activated, whatever its
   generation (the fallback). With a store already serving it is an
   **update** (S7): a newer generation goes through the same chain as OTA
   and is staged, and the host's apply policy decides — `auto` activates
   it, `unlock_required` stages it for the unlock, the window or the hook;
   the held generation changes nothing; an OLDER one (a `git revert`) is
   refused, logged `vendored_bundle_refused` with the sentence, and the
   host keeps serving what it holds — a rollback is `airprompter
   rollback`, never an older bundle. Every process that reads a bundle
   from a database column holds the distribution key, so keep that column
   as private as the key.
3. With still nothing, one synchronous sync runs — the only time the SDK
   waits on the network. If that fails too, the agent still starts, at
   generation 0. It logs `started_without_release`, keeps syncing, and takes
   the first promotion with no restart. Until then a run answers
   `passthrough`, so your framework's own prompt and model run. Plain
   `ap.prompt(...).render()` has no prompt to fall back on, so it throws
   `AgentStartError("no_verified_release")` at the first render. The log line
   names the control plane's answer: a 404 is "no release promoted to `<target>`" (promote one
   from the app's board, or the key is bound to another app/environment), a
   401 is the key, a 403 carries the server's code, a transport failure
   carries its message and the base URL. A 401 or 403 names the host the
   key was sent to (`the control plane at api.airprompter.com refused this
   key …`), never the key; the `sync_refused` and `heartbeat_refused` lines
   for a 401/403 carry it as `host`. A dev key on the default `baseUrl`
   (production) shows `api.airprompter.com` there: set `baseUrl` to your
   environment's API. Serving an unverified release is never an option.
4. **The fleet pattern** — your store carries the release, your runtimes
   apply it. One puller job holds the Agent key: `pullBundle({ client,
   scope, trustedRoot, fetchRoot, minimumGeneration, distributionPublicKey })`
   fetches, verifies and seals an `.apbundle` to the fleet's X25519
   distribution key; write it to a row per generation. Every runtime holds
   only the distribution private key (`distributionKey` at start): it boots
   from the newest row (`vendoredBundle`), serves from memory, and hands a
   newer row to `await agent.applyBundle(row)` → `{ outcome: "activated" |
   "staged" | "unchanged" | "held_back" | "refused", generation, reason? }`
   — the same chain as OTA before a byte is staged, never below the held
   generation, the apply policy deciding. How a runtime learns the row
   changed is yours (poll, `LISTEN`, your bus). `fetchRoot` is not optional
   in practice: a pinned key names the root, not the signing keys. Hand the
   last result's `edge` back on the next pull and the puller polls the
   CDN pointer, not the API: `{ status: "unchanged", via: "pointer" }` is
   one 304 and no origin call; only a promotion reaches the API.
   `nextPullDelayMs` stretches the interval while nothing changes;
   `skipPointer: true` is the "check now" a nudge or an operator uses
   ([docs/change-notification.md](../docs/change-notification.md)).
   Or hand the SDK your datastore and skip the glue:
   `kvReleaseDatastore(kv)` over an S3 bucket, a Postgres table, a Redis, an
   Azure Blob container or a Cloud Storage bucket
   (`@airprompter/datastore-s3`, `-postgres`, `-redis`, `-azure-blob`, `-gcs`; any other backend is
   a four-method `KvStore` that `checkKvStore` proves), run
   `pullToDatastore({ datastore, region, … })` in the puller, and start
   each runtime with `datastore: { store, region, pollSeconds? }` — it
   hydrates from the datastore at start and on `ap.hydrate()`, the ramp
   walking as signed, a rollback set with `rollbackDatastore()` moving the
   whole fleet (or one region) down and held until the fleet moves past it
   ([docs/datastore.md](../docs/datastore.md)).
5. One shape is not a failure: the sync found a release **staged under
   `unlock_required`** and nothing active — a first production release,
   or a restart whose active slot is unusable beside a staged one. The
   host starts with nothing to serve (`generation` 0, `applyState`
   `awaiting_unlock`, `healthz` degraded, logged `awaiting_first_unlock`),
   heartbeats `{ active: 0, staged: N }`, keeps syncing, and answers
   `unlock()`, the window, or the `onStaged` hook; `prompt()` refuses with
   the staged generation named until then. The unlock is yours to give,
   and a process that refuses to start could never give it.

Two more things the SDK says in its own words rather than as a bare status:
a refused heartbeat is logged `heartbeat_refused` with the control plane's
message and, for a 400, its validation issues (bounded to eight); and
`options.sdk` — which names the *reporting software* (`agent-sdk-typescript`,
`agent-sdk-python`, `airprompter-cli`, `airprompterd`), never your app — is
checked at `start()` and refused with `AgentStartError("invalid_options")`
before any network call. Leave it unset to report as this SDK.

`store.json` is a versioned contract between the CLI that writes it
and the SDK that reads it (S8, `protocol/store-format.md`): a reader
accepts its own format and the one before, migrates an older file
forward on its first write (never on open, so a rolled-back writer still
finds the file it can read), and refuses a newer one with
`AgentStartError("store_newer")` naming the package that wrote it.
One exception: while `store.json` keeps a Freeze from a release this host
has not activated (format 3, `persistRefusedDisables`, on by default),
an SDK or CLI of 1.0.0-rc.6 or older refuses it with `store_newer`, and
rolling the writer back does not help; see `protocol/store-format.md` ›
Format 3 to recover.

Sync modes: `resident` (timer + jitter; the CDN edge pointer the heartbeat
names is polled first, so an idle poll makes no API request:
[docs/change-notification.md](../docs/change-notification.md) › A resident
host), `on_invoke` (serverless: `ap.invoke(fn)`
syncs before and after the handler; telemetry goes to a memory sink that
`invoke` POSTs at invocation end as one segment under the runtime's own
upload grant, **before it returns** (S5: a frozen Lambda loses nothing;
`telemetry.flush: "background"` is the opt-out) — `ap.flushTelemetry()`
does the same by hand, and rows a hold or a refused POST leaves behind
wait for the next invocation), `offline` (no `apiKey`: serve the store,
the datastore or the bundle, never call home). `daemon` was removed in
0.3.0 and is refused with `AgentStartError("invalid_options")`: the host's
`airprompterd` ships telemetry only and never serves a release (below).

Every process is its own instance (S6): `ap.instanceId` is minted at
start, never the store's; N workers are N instances in the fleet view and
N writers into one spool. `runRef`s parse across workers because their key
is the store's. The spool's disk use is bounded by a published invariant
(`docs/telemetry.md` › The disk budget is an invariant).

Telemetry and the host's daemon (`protocol/daemon.md`): the spool goes to
`telemetry.spoolDir`, else `AIRPROMPTER_SPOOL_DIR`, else the folder a live
`airprompterd` for this agent and target publishes in
`<store dir>/daemon.json`, else `<store dir>/spool/telemetry`; every closed
segment gets a manifest beside it (its digest and this process's
heartbeat report). While a live daemon ships that folder, this process
runs no uploader — the daemon uploads under this writer's own grant, with
this writer's own report. Otherwise a resident host uploads its own spool
(S5): the same uploader, in-process, on a timer off the request path,
under the runtime's own grant; past the budget the oldest segments are
dropped and counted, never silently. The hand-over is re-checked every
minute in both directions. `ap.status().telemetry` says which folder and
who uploads, `ap.status().upload` what this process's uploader is doing,
`ap.uploadNow()` runs one pass, `telemetry.upload: false` leaves the spool
for the daemon or an operator's export. See `docs/telemetry.md`.

**Call `await ap.stop()` before a short-lived process exits** (a script, a
job, a Zapier or n8n step). It ends open runs, closes the windows, and
sends them in one pass bounded by `telemetry.stopUploadTimeoutMs` (default
2000 ms, counted from the call): a resident host's own uploader, or
`flushTelemetry()` on the memory sink. At the bound every request the
runtime has in flight is aborted so none holds the exit (a `fetch` you pass
must honour `init.signal`), and whatever did not go stays for the next
start. `0` skips the pass; so do `upload: false` and a directory spool this
process does not upload (a daemon's folder, or an `on_invoke` host that
writes one: use the memory sink there, the `on_invoke` default). The pass
offers every closed segment once, even while the uploader backs off from an
earlier failure, so one segment's failure never keeps the others back; two
failures in a row end it, and so does a hold or a hold's retry-after still
running. A pass that does not send everything logs `stop_upload_held`, and
`stop_upload_left` says how many segments wait, each beside its manifest, for
the next start ([telemetry](../docs/telemetry.md#telemetry-without-a-daemon-s5)). `uploadNow()`
before `stop()` sends nothing new: the windows are still open. Python's
`ap.stop()` (and `with AirPrompterAgent.start(...) as ap:`) does the same,
on a daemon thread joined for `TelemetryOptions.stop_upload_timeout_ms`, whose
deadline the drain keeps: abandoned there, it ships nothing more.

A start whose root does not name the manifest's signing key refuses with
`unknown_signing_key`, keeps serving what it holds, and logs a `hint`: the
usual cause is a root for another environment (a dev service needs the dev
root and `hostedEnvironment: "dev"`).

## Apply policy

The manifest carries `applyPolicy`. Under `unlock_required` a new
generation is staged, not activated; `apply.onStaged` is called, and
`await ap.unlock()` makes it live. `await ap.rollback()` flips to the
other slot instantly; going below the stored generation is a forced
downgrade, stamped in the store and in the spool, and the control plane's
current generation is held back until it moves past the one you left.
The local side can be stricter than the manifest
(`apply.policy: "unlock_required"`), never looser. Both calls act on this
process and the store it shares; another process already running on the
same store keeps what it loaded until it calls them too (or, across a
fleet, until a datastore rollback reaches its next `hydrate()`).

The policy is the host's, not the manifest's (S4). The first manifest a
host verifies pins `applyPolicy` in `store.json`; a later manifest may
tighten the pin (`auto` → `unlock_required`) and never loosen it — a
console flipped back to `auto` is advisory on that host (logged once per
generation, reported on the heartbeat so the fleet view says "pinned on
the host"). Loosening is an operator's act: `airprompter policy set …
auto` on the host, or `await ap.setApplyPolicy("auto", { by: "…" })`,
logged with who asked. `ap.status().applyPolicy` says what is in force and
where it came from (`local` / `pinned` / `operator`).

Three things unlock a staged release, and only your side holds them:

```ts
const ap = await AirPrompterAgent.start({
  …,
  apply: {
    // (b) an update window: staged releases go live on their own inside it.
    //     "HH:MM-HH:MM <IANA zone> [days]"; a window that ends before it
    //     starts runs past midnight. A local window wins over the console's.
    window: "02:00-04:00 Europe/Berlin sat,sun",
    // (c) your change-control hook: resolve after activate() to go live;
    //     resolve or reject without it to leave the release staged.
    onStaged: async (staged) => {
      const ticket = await changeControl.open({ generation: staged.generation, request: staged.unlockRequest?.note });
      if (ticket.approved) staged.activate();
    },
  },
  heartbeatSeconds: 300,          // how often this instance reports to the fleet view (30–3600)
  models: { "gpt-5": { provider: "openai" } },   // what this process can call: reported on every heartbeat, never verified
});
// (a) an operator: `airprompter unlock --agent … --environment prod --generation 42`
```

**Output checks.** A prompt's owner can declare checks on the slot
(Settings › Prompt settings): the answer parses as a JSON schema, a field is
one of an enum, the length sits in a token band, a pattern must or must not
occur. `observe()` runs them on the provider's answer right here — the text
never leaves — and counts `passed` / `failed` on the run's window; the
console shows the failed rate per arm as a guardrail. Checks are form, not
quality. An app that calls the model itself can run
`ap.checks(rendered, output)` and get the per-check results; a failing
check never throws. Patterns are RE2-class only (no backreferences,
lookaround or nested quantifiers) and an output over 64 KiB fails a pattern
check closed — `protocol/checks.md`.

**Golden sets (T34).** A prompt's owner can attach 1–50 known inputs with
the properties a right answer has (Settings › Prompt settings); they ride
the release as a payload, encrypted like the prompt. Start with
`golden: { invoke }` and every staged release runs them first: each case is
rendered with the release's own text, `invoke({ text, model, caseId, … })`
asks your model, the expectations (the output-check grammar) run on the
answer, `goldenPass` lands per case on the arm's window, and a release
below its floor stays staged — under `auto` too — until you `unlock()` it
deliberately (`status().golden` has the counts; `golden_set_failed` in the
log). `ap.golden()` runs the active release's sets on demand and returns the
reports; no output ever leaves. After a run ends,
`ap.judge(session.runRef, finalText, ["Answers the question asked", "Names the order number"], invoke)`
grades the whole run once on your model against that fixed list (1 to 7
criteria, the protection lens after them) and files only `judgeScore` /
`flagged`. A `{ name, criteria }` rubric, `"protection"` and `"helpfulness"`
work too, and `"prompt"` reads the `## Success criteria` section of the
prompt the run rendered (in a golden run, the version under test's).
`"prompt"` grades each arm against its own prompt's criteria, so to compare
arms or gate a rollout, pass one fixed list — `protocol/golden-sets.md`.

A set may repeat each case up to five times (`repeats`): a case passes
only when every repeat passes, so a lucky pass does not count. A case may
carry the user's message (`input`), and `invoke` may run your whole agent
on the version under test through `run`: inside it, your framework's
middleware places the candidate (staged or active), and the run writes no
run row. Build the agent with tool stand-ins: a tool `invoke` runs, runs
for real.

```ts
golden: { invoke: async ({ input, run }) => run(async () => (await testAgent.invoke({ messages: [{ role: "user", content: input }] })).output) }
```

In CI, `testing(ap).run({ force: { "support.reply": versionId } }, fn)` from
`@airprompter/agent-sdk/testing` does the same; no production entry point
exports a way to force a version.

Judging comes from your side. Keep `runRef` beside your own record and later
call `ap.feedback(runRef, { thumbs: "up" })` (or `"down"`) from any process
holding the same `runRefSecret` or Agent key: the signals join the
run's window. The console's Settings › Prompt settings says which signal
decides "quality" for a prompt and which ones are guardrails that may never
rise. [Rate a run](../docs/telemetry.md#rate-a-run) says where each framework
hands the reference back.

`models` is the catalogue the console shows under Settings › Models
("available on 3 of 5 instances") and the gate a release must pass: a
version naming a model no instance declared is refused at seal. A release
may mark a slot's model **required**; a process whose `models` lacks it
refuses that release (`status().lastRefusal === "model_unavailable"`, the
heartbeat names the model) and keeps serving what it has — a partially
upgraded fleet degrades honestly instead of running the prompt on another
model. Declare nothing and no release is refused over a model; `render()`
still returns the pinned `model` for you to map.

The console can **request** an unlock (a signed, expiring
`request_unlock` directive rides the next manifest); `status().unlockRequests`
lists the open ones and your hook receives it as `staged.unlockRequest`.
A **Freeze** (`disable` directive) is honoured from any manifest whose
signature verifies — before staging or anti-rollback decide anything — so a
frozen fleet stops rendering even when nobody ever unlocks. A lapsed lease
reports stale and keeps serving: an agent never stops because of AirPrompter.

Every `heartbeatSeconds` the runtime reports the protocol's heartbeat
(content-free: generations, apply state, catalogue, lease, spool depth,
the requests it has surfaced) and adopts the cadence the server answers
with; a key past its 500-live-instance cap is refused and reported in
`status().heartbeat.lastRefusal`.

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

```ts
const ap = await AirPrompterAgent.start({ ...options, autoAdvance: "off" });
ap.setAutoAdvance("on"); // or flip it later
```

Off, each experiment stays on the step this process was serving and never
walks further; switching off never drops a host to a lower step. An
experiment it never served serves the arm weights its signed manifest
states (the step AirPrompter sealed). A retreat (`disable`) still lands. `ap.status().ramps[i]` shows the
step served (`-1`: the arms' own weights) and `holdGated`.

## Use with your framework

Each framework has an adapter under `@airprompter/agent-sdk/frameworks/<name>`.
Every adapter does the same job: it asks the run for the approved prompt,
model and settings, puts them into the framework's call, and reports what the
call cost. The framework package is an optional peer: install it to use its
subpath, and no other subpath loads it.

Every adapter takes `ap` first, then the object it wraps (if any), then its
options. An adapter over one call site (a client, one AI SDK model) takes
`slot`, one slot name (optional on `instrument`: without it the client only
measures, inside `ap.attribute`). An adapter for a framework that names its
agents, nodes or steps takes `slots`: one slot for all of them, or a map from
each name to its slot (`default` for the rest; an unmapped name passes
through).

| Framework | Import | One line |
| --- | --- | --- |
| OpenAI (`openai`) | `@airprompter/agent-sdk/frameworks/openai` | `const openai = instrument(ap, new OpenAI(), { slot: "support.reply" })` |
| Anthropic (`@anthropic-ai/sdk`) | `@airprompter/agent-sdk/frameworks/anthropic` | `const anthropic = instrument(ap, new Anthropic(), { slot: "support.reply" })` |
| Vercel AI SDK (`ai`) | `@airprompter/agent-sdk/frameworks/ai-sdk` | `wrapLanguageModel({ model, middleware: airprompterMiddleware(ap, { slot: "support.reply" }) })` |
| LangChain (`langchain`) | `@airprompter/agent-sdk/frameworks/langchain` | `createAgent({ model, tools, middleware: [airprompter(ap, { slots: "support-reply" })] })` (below) |
| LangGraph, a hand-built graph (`@langchain/langgraph`) | `@airprompter/agent-sdk/frameworks/langgraph` | `const model = airprompterChatModel(ap, new ChatOpenAI({ model: "gpt-5" }), { slots: "support.reply" })` (below) |
| Mastra (`@mastra/core`) | `@airprompter/agent-sdk/frameworks/mastra` | `new Agent({ ..., inputProcessors: [p], outputProcessors: [p] })` with `p = airprompterProcessor(ap, { slots: "support.reply" })` (below) |
| OpenAI Agents SDK (`@openai/agents`) | `@airprompter/agent-sdk/frameworks/openai-agents` | `const governed = governAgent(ap, triage, { slots: { triage: "triage", billing: "billing-reply" } })` (below) |

```ts
import OpenAI from "openai";
import { instrument } from "@airprompter/agent-sdk/frameworks/openai";

const openai = instrument(ap, new OpenAI(), { slot: "support.reply" });
const reply = await ap.run({ subject: userId }, () =>
  openai.chat.completions.create({ model: "gpt-5", messages: [{ role: "user", content: question }] }),
); // the system message is the approved text, on the release's model and settings: one run row
```

What every adapter does:

- **The approved text goes in the system position.** Chat Completions: a
  leading `system` or `developer` message is replaced, or one is prepended.
  Responses: `instructions`. Messages: `system`. The AI SDK: the head of
  `prompt`. The caller's request object is never mutated.
- **The release's model wins, or the slot declines.** A call that names the
  release's model, or none, runs on it. A call that names another model
  needs `modelFor` (an Azure deployment, a Bedrock id, a gateway alias, or
  for the AI SDK the model object itself); without one the slot declines for
  the run (`model_unresolved`, logged once, one error row against that
  version) and the call goes out exactly as you wrote it. Approved text never
  runs on a model the release did not pin.
- **The sealed settings go on the call.** A prompt version declares how its
  model is called (temperature, top-p, the output cap, stop sequences,
  reasoning effort) and the release seals them with the text, integers on
  the wire (`temperatureMilli` 200 is 0.2). They land on the framework's own
  parameter names; a call site that wrote a different value is told
  (`adapter_inference_overridden`), never failed; a setting the call cannot
  carry is reported, not sent (`adapter_inference_unsupported`: a stop
  sequence on Responses, a reasoning effort on Messages, top-p beside
  temperature or either beside `thinking` on Messages, and on Messages every
  sampling setting when the client sends API version `2026-10-21` or later,
  set in `defaultHeaders` or a call's `headers`, reason `client`), logged once
  per slot, method and model with the client's version (`clientVersion`).
  Every run that sent a call without one is counted on its window row
  (`settingsLeftOffRuns`, protocol 0.4.6), so the platform can tell
  runs measured at other settings apart; every adapter that leaves a setting
  off sets it. On
  Messages the approved text replaces `system` whole, so your own `system`
  blocks and their `cache_control` do not go out.
- **Troubleshooting: a sealed setting the model refuses.** AirPrompter
  refuses a release whose sealed settings its model is known to refuse, at
  seal and at promote (AIR-2564). A model its table does not know yet can
  still refuse one, and the call fails with the provider's own error, which
  the SDK cannot prevent: `BadRequestError` from `@anthropic-ai/sdk` or from
  `openai`. Seal the version without that setting.
- **When nothing can be served,** your own prompt and model run, untouched,
  and nothing is measured: nothing promoted, a staged release waiting for an
  unlock, a disable, or a slot that is not in the release.
- **One request is one run.** Inside `ap.run(...)` every call joins that run
  and `ap.run` ends it; with no run open, each call is a one-call run that
  ends when the response or the stream settles. Consume a stream inside
  `ap.run`: anything still going after it returns is dropped with one log.
- **Nothing the adapter does fails your call.** Usage, the finish reason and
  the slot's declared checks are read off the response or the stream as it
  goes by; a chunk it cannot read passes through.

The direct clients (`openai`, `@anthropic-ai/sdk`) have two more rules. With
a slot, stream with `create({ stream: true })`: the `.stream()` helpers
answer synchronously, so they cannot wait for the placement and pass through
unmeasured (one `adapter_stream_helper_unmeasured` log). Without a slot, the
client only measures, inside `ap.attribute(rendered, fn)` where you placed
the text yourself: a call to the release's model (or naming none) gets that
model and the sealed settings, and is observed against that render; a call
to another model with no `modelFor` goes out unchanged and is not observed
(`model_unresolved`, once), so another model's numbers never count against
the version. A call with neither a slot nor a scope passes
through unobserved (one `adapter_unattributed` log per method). Nothing
guesses which prompt a call belongs to from its text. Instrumenting a client
twice is once: the first slot stays.

Every adapter logs the same events (`ADAPTER_EVENTS` on
`/frameworks/contract`), each with `adapter`, `slot` and `method`. Pass the
agent's clock as `now` to an adapter when you replay recorded runs.

**Coming from an earlier candidate?** The wrapped clients, the AI SDK
method on the agent and the match on rendered text are gone; the
[CHANGELOG](../CHANGELOG.md) entry for this release maps each one to its
adapter. To keep placing the text yourself, leave out `slot` and call inside
`ap.attribute(rendered, fn)`. An Azure deployment or a gateway alias whose id
is not the release's needs `modelFor`, or nothing is measured.

Tested against clients shaped like the real ones and the real `ai` in CI,
and held to the recorded conformance fixtures (`conformance/frameworks`)
on the pinned versions in CI and on each framework's newest release weekly
(`.github/workflows/wrap-latest.yml`; `npm run test:wrap-live` runs the live
tests locally); the supported ranges are the package's `peerDependencies`.

**Writing an adapter.** `@airprompter/agent-sdk/frameworks/contract` is the
contract every adapter here follows: `acquireRun`, `chooseModel`,
`settingsFor`, `measureCall` / `beginMeasure`, `ADAPTER_EVENTS` and the run
types. It is public so a third-party adapter can
read it, but it is outside the stability promise: any release may change it
while the LangChain and OpenAI Agents adapters prove its shapes. See
[CONTRIBUTING.md › Adding a framework adapter](../CONTRIBUTING.md#adding-a-framework-adapter).

### LangChain

Add one line to the agent you already have. Your framework, tools and data stay where they are. [`examples/langchain-typescript/`](../examples/langchain-typescript/) is a whole agent to copy, runnable with no AirPrompter account.

```ts
import { createAgent } from "langchain";
import { airprompter } from "@airprompter/agent-sdk/frameworks/langchain";

const agent = createAgent({
  model: "openai:gpt-5",
  tools,
  middleware: [airprompter(ap, { slots: "support-reply" })], // last in the list
});

await agent.invoke({ messages }, { context: { airprompter: { subject: userId, tags: { plan }, variables: { team } } } });
```

- **What it does.** The system text and model on every provider request are the release's, and the sealed temperature, top-p, output cap and stop sequences go with them. One request is one run, one version, one `count`, with its tokens summed, however many model calls and tools it used.
- **Keep it last in `middleware`.** The list runs outermost first. Listed before `modelFallbackMiddleware`, the fallback model would receive the approved text. Middleware cannot see its neighbours, so nothing enforces this for you.
- **Keep what middleware before it adds: pass `ownPrompt`.** By default the approved text replaces the whole system message, including anything a middleware listed before it added, such as the Slack file-transfer rules LangSmith Managed Agents puts in front of your own middleware. LangChain never tells a middleware which part of the message is your own prompt. Pass it as `ownPrompt`, and the approved text replaces only that: `airprompter(ap, { slots: "support-reply", ownPrompt: SYSTEM_PROMPT })`. Everything around it reaches the model as received.
  - Pass the whole prompt you give the agent, exactly as you give it: the `systemPrompt` string or `SystemMessage` you gave `createAgent`. In LangSmith Managed Agents it is the text of your agent's `instructions.md` (or the `instructions` a factory entrypoint returns), which the runtime puts after its own platform prompt. Keep `instructions.md` deployed: `ownPrompt` does not take its place, it tells the middleware where it is.
  - Only the `ownPrompt` text is removed, matched exactly. Any other text of your own stays beside the approved text: text you join onto it (`SYSTEM_PROMPT + more`), the other parts of a Deep Agents `systemPrompt` given as `{ prefix, base, suffix }` (Deep Agents joins them; only the part you pass is swapped), or a fork subagent's own `systemPrompt`, which Deep Agents appends to the lead's.
  - Text kept from outside the `ownPrompt` text is not reviewed in AirPrompter: what a middleware or the harness adds, and any text of your own beyond `ownPrompt`, reaches the model as it is.
  - The swap happens only when the `ownPrompt` text appears exactly once across the message's text blocks, whole inside one of them. A `SystemMessage` with several text blocks is never matched, so give the prompt as one block. If it is blank, missing (a middleware rewrote it, or your copy drifted) or appears more than once, the whole message is replaced as without the option, and `adapter_own_prompt_not_found` is logged once per slot and reason, with `reason` `blank`, `not_found` or `ambiguous`. The `ownPrompt` text never runs beside the approved one.
  - Several agents on one middleware: give `ownPrompt` as a map keyed like `slots`, from each agent's `name` to its own prompt (`default` for the rest): `ownPrompt: { triage: TRIAGE_PROMPT, reply: REPLY_PROMPT }`. An agent the map does not name runs as if `ownPrompt` were unset: the whole message is replaced, and nothing is logged. A value that is not text (a number, `null`, an array), or a plain message or text block object (`{ role, content }`, `{ type, text }`), fails at `airprompter(...)`, not at a call: pass the string or the `SystemMessage`.
  - Deep Agents: a subagent declared with `mode: "fork"` inherits the lead's middleware, `airprompter(...)` included, so it runs on the lead's `slots` and `ownPrompt`. Any other subagent gets none of it: give it its own `airprompter(...)`.
- **Pass a subject.** `context.airprompter.subject` decides the arm. Without one it uses the `thread_id`, then the run's own id, so each request lands on its own. Under a test split by run the `thread_id`, then the run's own id, decides whatever the subject ([Runs](#runs) › Which arm). To build the input from your own context and state, use `input: (context, state) => ({ subject: context.userId, tags: { intent: state.intent } })` and list those keys in `contextSchema: z.object({ userId: z.string() })` and `stateSchema: z.object({ intent: z.string().optional() })`, because LangChain hands a middleware only the keys it declares. `input` is read again before each model call, so a tag a classifier step wrote to state reaches a slot placed later; a slot already pinned does not move. A `subject` that is not a string is dropped, not refused.
- **Several agents, one middleware.** `slots` is one slot, or a map from each agent's `name` to its slot: `airprompter(ap, { slots: { triage: "support.triage", reply: "support.reply" } })`, with `default` for the rest. An agent the map does not name runs untouched and unmeasured, logged once. A nested agent invoked in a tool joins the parent's run: one run, one reference with an entry per slot, and the agent's name is the step.
- **When nothing can be served,** your own prompt and model run, untouched, and nothing is written: nothing promoted, a staged release waiting for an unlock, a disable, or a slot that is not in the release. A release on a model LangChain cannot load also runs your own prompt and model, logs `model_unresolved` once, and writes one error row per run against that version, so the console shows a release it cannot serve.
- **The release's model wins.** On your provider your key and base URL stay, so a gateway keeps working. An id no provider claims runs only where you set your own base URL, and otherwise gives `model_unresolved`. On another provider, the model is built with `initChatModel` and nothing of yours: it uses that provider's environment key and default endpoint. With no key there, OpenAI fails as a model error at the call, and a provider that checks its key at build gives `model_unresolved`. An Azure deployment never moves to another model id: that is `model_unresolved`, because it would run on the wrong deployment or send your messages to the public endpoint.
- **`modelFor`.** `modelFor: (releaseModelId, callerModel) => model` maps the release's id onto a chat model you built (an Azure deployment, a gateway), or an id for `initChatModel`; `undefined` declines the slot as `model_unresolved`.
- **A thrown model error** reaches the console after the idle sweep (`runIdleTimeoutMs`, default 15 minutes), because LangChain has no hook after one. A recovered failure, such as one a retry middleware retried, counts as `ok`. Any `wrapModelCall` middleware makes LangChain wrap a thrown error in `MiddlewareError`, so `e.status` is gone and the provider's error is `e.cause`; middleware cannot avoid that.
- **Interrupts.** A resume in the same process is the same run. A resume after the idle sweep, or on another host, is a new run, and it counts again. It keeps its arm only if you pass the same `context` on the resume.
- **Tool errors** recover exactly as they do without AirPrompter, with LangChain's own text to the model, and count as failed tool calls.
- **Checkpoints.** AirPrompter writes only the run reference (`airprompter_run_ref`, ids only) into graph state. What LangChain itself stores in your own checkpoint stays yours. Nothing crosses to AirPrompter.

**Prompts as tools.** A prompt of your agent can be a tool the model calls. Name it in `tools`; you write no tool function and no second agent:

```ts
const agent = createAgent({
  model: "openai:gpt-5",
  middleware: [airprompter(ap, {
    slots: "support-routing",
    tools: {
      billing_help: { slot: "billing-reply", description: "Helps with a charge, an invoice or a refund.", arguments: { order_id: "The order the customer names." } },
      technical_help: { slot: "technical-reply", description: "Helps when the product does not work." },
    },
  })],
});
```

> **Warning: your agent's middleware does not cover a prompt tool.** It sees the call to `billing_help`, and nothing inside it: not the prompt's model calls, and not the calls of the tools you give the prompt. An approval, PII, call-limit or audit middleware on the agent does not apply there. Put it on the prompt tool as well, in `middleware`; it runs before AirPrompter's own.

```ts
import { humanInTheLoopMiddleware } from "langchain";

billing_help: {
  slot: "billing-reply", description: "Helps with a charge, an invoice or a refund.", tools: [refund],
  middleware: [humanInTheLoopMiddleware({ interruptOn: { refund: true } })], // a refund waits for a person
},
```

**An approval that may take over an hour, outlive a restart or be answered by another replica needs `toolModel`**, the model prompt tools run on. Without it, the prompt does not go on after the approval, and the agent is told so:

```ts
airprompter(ap, { slots: "support-routing", tools, toolModel: (context) => new ChatOpenAI({ model: "gpt-5", apiKey: keyOf(context.tenant) }) });
```

- **What a call does.** It runs the slot's approved prompt on its own model and settings, with the `request` the model writes as the user message, and answers with the prompt's text. The tool sees none of the rest of the conversation. The version is read at the call: a new release reaches the next request with no rebuild, and a run that has placed the slot stays on its version. The model is built from the parent request's, by the same rules (your key, your gateway, `modelFor`).
- **One run.** The call joins the request's run, with its subject, tags and arm. The prompt has its own row, its step is the tool's name, and the parent counts one tool call. A run reference holds 8 slots: with more prompts in one run, the later ones are counted but take no feedback.
- **Variables.** Each prompt takes, from the run's variables, those it declares. `arguments` names the ones the model fills, as required text in the tool's schema. Your own value and a registered source win over the model's, also when the source finds nothing; `modelWins: ["order_id"]` turns that round for a name. A model's value always renders fenced, as end-user text. A model can never set the subject or the tags. An argument the served version does not declare, and a run's variable no prompt of the agent declares, is logged once as `run_variable_undeclared`.
- **When it cannot answer** (the slot is disabled or not in the release, a required variable is missing, no model for the release's id, arguments that are missing or not text, an empty answer, a provider error) no model runs without a prompt: the agent reads an error result, "billing_help could not answer (slot_disabled). No action is confirmed. Do not say that anything was done; tell the user this could not be completed now.", and `adapter_prompt_tool_failed` logs the slot, the tool, the reason, the run and `acted`. A lookup that fails once fails that call, not the next one. `acted` is true, and the result says that some of its actions may have run, if one of the prompt's own tools had already been called; one a human rejected does not count, and when in doubt it is true. A tool the model provider runs itself (a hosted or MCP tool) is not seen here. The prompt's agent stops at its next model call: its middleware's start hooks still run, and a `modelRetryMiddleware` among them retries the refusal, with its delays, before the agent reads it. Nobody is asked to review an answer that is not there, except on a resumed call by middleware of your own that asks around the model call: it sees an empty one.
- **An approval inside the prompt** always gets its own answer, whatever a release or a deploy changed meanwhile: an approved action runs, once, a rejected one does not, and the answer never counts for another question, except one that middleware of your own asks around the model call of a resumed call. Keep the tool's name and the approval middleware through a deploy, though: as with any agent run inside a tool, an answer whose question is no longer in your code does nothing, unless a middleware calls `interrupt()` after the tool in the same step, which then receives it.
- **The model a call runs on.** With `toolModel`, always that one: a chat model, or a function (not async) of the runtime context, so each customer keeps its own key. Without it, the model whose answer asked for the tool, held in this process until the agent goes on or ends, for an hour at most, and never lent to another request. A call in progress always finds its model. Of the calls that wait on an approval (paused inside the tool, or not started for five minutes), a process keeps the newest 1,000.
- **When there is none** (an approval past the hour or the 1,000, a restart, another replica, a finished thread replayed, a `toolModel` that throws or answers no model), the prompt's model is not asked, and the agent reads the error result `caller_model_unknown`; `toolModel` is the remedy. An approved call of the prompt tool itself then calls no model and none of the prompt's tools. The other tools of that answer run as usual, once. The event's `error` says why `toolModel` gave none: the name of what it threw, or `not_a_chat_model`.
- **A middleware that calls `interrupt()` after a tool has answered** is not asked separately in LangGraph.js when something inside that tool was approved in the same step: it receives the same answer. That is so for any agent run inside a tool, with or without AirPrompter. Put the question in the prompt's `middleware`, or before the tool.
- **Options.** `tools` gives the prompt LangChain tools of its own, at most `maxModelCalls` model calls per call (10). That does not bound a prompt tool whose own tool calls the parent agent again: do not build that loop. `returnDirect: true` ends the turn with its answer; an error result still goes back to the agent. Streamed tokens carry the tool's name as `lc_agent_name` and the tag `airprompter:tool:<name>`.
- **Names.** One tool per slot, and never a slot in `slots`: `airprompter(...)` refuses it, and a name that is not a tool name. A tool of your own with the same name throws at the agent's first model call.
- **The description lives in your code.** A release does not carry it.

**Tools of your own.** Keep passing them to the agent; they and the prompt tools work side by side, and adding one needs
nothing in AirPrompter:

```ts
import { tool } from "langchain";
import { z } from "zod";

const refundOrder = tool(async ({ orderId }) => refunds.create(orderId), {
  name: "refund_order",
  description: "Refund an order.",
  schema: z.object({ orderId: z.string() }),
});
const agent = createAgent({ model: new ChatOpenAI({ model: "gpt-5" }), tools: [refundOrder], middleware: [airprompter(ap, { slots: "support-routing" })] });
```

Start with `reportTools: true` and the agent's Settings in AirPrompter lists them: name, description and input names,
never what a tool receives or returns. It is off by default. See
[docs/telemetry.md](../docs/telemetry.md#your-own-tools-on-the-settings-page-off-by-default).

Inside `ap.run(...)`, the middleware joins that run and `ap.run` ends it. Two agents called inside one `ap.run`, each with its own slot, are one run under one reference. Finish the work inside it, draining a stream there too: anything still going after `ap.run` returns is not part of that run. Python LangChain is the same middleware: see the Python SDK's README.

### LangGraph

A graph you wired by hand has no middleware list, so AirPrompter is its chat model. Wrap the model you already use, use the wrapper wherever the graph used the model, and put `ap.run` around the invocation. Nothing else in the graph changes.

```ts
import { ChatOpenAI } from "@langchain/openai";
import { MessagesAnnotation, StateGraph } from "@langchain/langgraph";
import { airprompterChatModel } from "@airprompter/agent-sdk/frameworks/langgraph";

const model = airprompterChatModel(ap, new ChatOpenAI({ model: "gpt-5" }), { slots: { research: "support.research", draft: "support.draft" } });
const researcher = model.bindTools(tools);
const graph = new StateGraph(MessagesAnnotation)
  .addNode("research", async (state) => ({ messages: [await researcher.invoke(state.messages)] }))
  .addNode("draft", async (state) => ({ messages: [await model.invoke(state.messages)] }))
  // … your edges and ToolNode, unchanged
  .compile();
const out = await ap.run({ subject: userId }, () => graph.invoke({ messages })); // one run, a step row per node
```

- **Slots by node.** `slots` is one slot for every node, or a map from node name to slot (`default` for the rest). The node name is the step. A node the map does not name passes through unmeasured, on your own prompt, and logs `run_step_unmapped` once.
- **What changes on the call.** The approved text replaces the first system message, or goes first. The release's model runs: your own when the ids match, the same provider's on your client's key and endpoint when they do not, or what `modelFor(releaseModelId, yourModel)` answers. A release on a model it cannot build runs your own prompt and model, logs `model_unresolved` once, and writes one error row. Sealed settings reach the provider, over your constructor's values. `bindTools` and `withStructuredOutput` bind on the release's model at call time, keeping the provider's own structured-output mode; a structured-output call takes no call options, so stop sequences and reasoning effort are left off there and logged once (`adapter_inference_unsupported`).
- **One run.** Inside `ap.run`, every model call in the graph is one run. With none open, each model call is its own one-call run, logged once as `run_scope_missing`. `graph.stream` returns before the graph runs, so consume it inside `ap.run`. In `messages` stream mode the tokens are the bare model's.
- **Tools.** A hand-built graph gives the model no tool hook, so a call counts the `ToolMessage`s after the last AI message it receives, once per `tool_call_id` (a retry does not recount), and `status: "error"` is a failure. A tool batch that no model call follows is not counted.
- **Interrupts.** A graph that interrupts owns its run: `const run = ap.openRun(input)`, `await ap.withRun(run, () => graph.invoke(state, config))`, then `run.end()`, or on `__interrupt__` `run.end({ interrupted: true })` to park it. Resume with `ap.openRun({ ...input, resume: run.runRef })` around `new Command({ resume })` and end that run: in the same process, before the idle sweep, it is the same run. After a sweep or on another host it is a new run on the same subject.
- **Graph state.** AirPrompter writes nothing into it. Your node returns the model's reply as it always did, and the system message goes to the provider only.

### Mastra

One processor, in both of the lists your agent already has. `@mastra/core` is an optional peer; this subpath imports nothing of it.

```ts
import { Agent } from "@mastra/core/agent";
import { RequestContext } from "@mastra/core/request-context";
import { airprompterProcessor } from "@airprompter/agent-sdk/frameworks/mastra";

const p = airprompterProcessor(ap, { slots: "support.reply" }); // or { triage: "support.triage", reply: "support.reply" } by agent id
const agent = new Agent({ id: "support", name: "support", instructions, model, tools, inputProcessors: [p], outputProcessors: [p] });

const requestContext = new RequestContext([["airprompter.subject", userId], ["airprompter.tags", { plan }], ["airprompter.variables", { team }]]);
await agent.generate(question, { requestContext }); // or agent.stream(...)
requestContext.get("airprompter.runRef"); // the run reference, for ap.feedback
```

- **What it does.** Each step's system text, model and sealed temperature, top-p, output cap and stop sequences are the release's (a reasoning effort goes in OpenAI's provider options, and is reported and not sent for other providers). One `generate` or `stream` is one run, however many steps, tools and delegated sub-agents it used. Each step's own usage is recorded once; the result's summed usage is never added on top. Tool calls come from each step's results, counted as the next step starts (the last step's at the end), and a tool that threw counts as a failed call while the run goes on, as Mastra feeds the error to the model.
- **Use the same object in both lists.** Mastra shares one `state` per request only within one processor object, and the run lives there. Listed in `inputProcessors` alone, the run is never ended by a hook and the idle sweep ends it. Two different processors on one agent need different `id`s.
- **List it first in `inputProcessors`.** It replaces the untagged system messages: your agent's `instructions`, a call-site `instructions`, and the call-site `system` option. A processor listed before it that adds an untagged system message (Mastra's tool search and skills guidance are untagged) would lose it; one listed after it keeps it. Tagged messages, such as memory's, always stay.
- **A sub-agent joins the run.** Give it the same processor. It reads `airprompter.active` from the `requestContext` Mastra copies to it, and adds its own slot to the parent's run: one run, one reference with an entry per slot. So does an agent a tool calls with the tool's own `requestContext`. The agent id is the slot map's key (else its name) and the run's step name. An agent the map does not name runs on its own prompt, unmeasured, and logs once.
- **A failed model call** ends the run with its class (`provider_rate_limited` for a 429, and so on), in `generate` and `stream`, with no extra list. A step Mastra retries counts once. `errorProcessors: [p]` is optional and gives the same class; Mastra then logs a warning about `maxProcessorRetries`, and this hook never asks for a retry.
- **A tool waiting for approval** (`requireApproval`) parks the run: the reference moves from `airprompter.active` to `airprompter.resume`. Resume it (`approveToolCall`, `resumeStream`) and the same run continues: Mastra restores the request's `requestContext` from its snapshot, and since it does not call `processInput` on a resume, whichever hook comes first picks the run up. Tools that ran before the pause are counted even if nobody resumes. Left alone, the idle sweep ends it as interrupted, not as an error. After a sweep, or on another host, the resume is a new run with the same run id and arm, and counts again.
- **What is stored.** AirPrompter writes only run references into `requestContext`. A `requestContext` reused for the next request opens a new run, even after a stream nobody read; give requests that run at the same time a `requestContext` each. When a run suspends, Mastra saves the message list in your own Mastra storage, and that snapshot holds the approved system text: the framework stores it, this adapter does not own that code path, and nothing crosses to AirPrompter.
- **The release's model wins.** The agent's model runs when its id is the release's (`gpt-5`, or `openai/gpt-5` for a model whose provider is `openai`). A release id with a provider (`openai/gpt-5`) goes to Mastra's model router, which resolves it at call time, so a missing key there fails as a model error. Otherwise pass `modelFor: (id) => model` (a model object or a router id; `undefined` declines), or the slot declines for the run (`model_unresolved`, one error row) and your own prompt and model run.
- **Streams.** A stream you break out of early still finishes the run. A stream you never read, or a request you abort, never reaches the result hook, so the idle sweep ends that run. Inside `ap.run(...)`, consume the stream inside the function: the processor joins that run and `ap.run` ends it.
- **No shadow mode.** A processor has no seam around the model call, so the adapter never makes a second call.

### OpenAI Agents SDK

Outside the stability promise for now, while `@openai/agents` is 0.x: any release may change it.

Govern the entry agent once. You get back a copy of it, and of every agent it can hand off to, whose model calls run on the approved prompt, model and settings of each agent's slot. Run it with your usual runner, inside `ap.run`:

```ts
import { Agent, run } from "@openai/agents";
import { governAgent, heldStream } from "@airprompter/agent-sdk/frameworks/openai-agents";

const billing = new Agent({ name: "billing", instructions: "Answer billing questions.", model: "gpt-5" });
const triage = new Agent({ name: "triage", instructions: "Route the request.", model: "gpt-5", handoffs: [billing] });
const governed = governAgent(ap, triage, { slots: { triage: "triage", billing: "billing-reply" } });

const result = await ap.run({ subject: userId }, () => run(governed, message)); // one run, across every agent, tool and handoff
const stream = await ap.run({ subject: userId }, (session) => heldStream(session, run(governed, message, { stream: true })));
for await (const event of stream) { /* … */ } // still that one run
```

- **What it does.** Each copy gets a wrapped `Model`. On every model call it places the agent's slot (`slots` maps agent names, `default` allowed, or one string for every agent), replaces the system text with the approved text, runs the release's model (built by `modelProvider`, or `modelFor`) with the sealed temperature, top-p, output cap and reasoning effort, and measures usage. A stop sequence has no Responses parameter: it is reported once (`adapter_inference_unsupported`), never sent. Every agent the walk reaches is copied, mapped or not, so no path leads back to an original; handoff cycles are fine. Your agents, their `model` and their `handoffs` are never changed.
- **One request is one run.** Inside `ap.run`, every agent, tool and handoff joins that run, with one step per agent name. With no run open, each model call is a one-call run (`run_scope_missing`, logged once). Nothing reads tracing, so measurement is the same with tracing off.
- **Your hooks still fire.** Each copy passes its lifecycle events on to your original agent's listeners, and tool calls are counted from the same events.
- **A custom model provider** you give your `Runner` goes in `modelProvider` too: the wrapped model never sees the Runner's config. A governed agent always runs its own model, so `RunConfig.model` no longer reaches it: an agent with no model of its own runs the provider's default model on a passthrough, not the run's. Give each agent its model. (In Python it is the other way round: `RunConfig.model` wins and runs ungoverned.)
- **Your own prompt runs** when nothing can be served (nothing promoted, an unlock, a disable, a slot that is not in the release, an agent with no slot): the request goes to your model as the Runner built it, with the Runner's implicit settings for a named model when the agent sets none of its own, and nothing is measured. A model your provider cannot build fails with the provider's own error, as it would without AirPrompter. A release model the provider cannot build declines for the run (`model_unresolved`).
- **Checkpoints.** The approved text is stripped from the provider data of every response and stream event, so a `RunState` you serialize never holds it. Your `callModelInputFilter` sees your own instructions, and an edit it makes to them does not reach a governed call.
- **Streams.** `run(…, { stream: true })` returns before the first model call. Consume the stream inside `ap.run`, or return it through `heldStream(session, …)`, which holds the run until the stream completes. Returned without it, the run ends at once and the stream breaks into several runs. A held stream that nothing records on for `runIdleTimeoutMs` ends at the idle sweep, and records after that are dropped (`run_late_record`).
- **Approvals.** A tool with `needsApproval` returns with `interruptions`. Open the run yourself so it stays open: `const session = ap.openRun(input); const out = await ap.withRun(session, () => run(governed, message));`, keep `session.runRef` if `out.interruptions.length`, else `session.end()`. Resume with `ap.openRun({ ...input, resume: ref })` and `RunState.fromString(governed, saved)`: in the same process before the sweep that is the same run; after it, or on another host, a new run with the same subject and arm.
- **Agents as tools.** Govern first, then make the tool: `governAgent(ap, sub, opts).asTool(…)`. `sub.asTool()` on the original runs ungoverned and uncounted; a name in `slots` the walk never reaches is logged once (`slot_unreached`), the usual sign of that mistake.
- **Limits.** A hosted tool (web search, file search) runs on the provider and fires no hook, so it is not counted. A failed function tool is an error only when it reports one of the SDK's fixed failure texts: a tool with its own `errorFunction` counts as a call, not an error. With tracing that includes data, the SDK records the system text it sent in its own spans, the approved text included; AirPrompter reads no trace and sends nothing there.

## Runs

A run is one user request, across every model call, tool, step and prompt it uses. Each slot it uses stays on one approved version for the whole run, chosen at that slot's first `place`. The run counts once per slot, and once for the agent.

```ts
const answer = await ap.run({ subject: userId, tags: { plan } }, async (run) => {
  const intent = await run.place("support.classify");
  // … call your model with intent.instructions, then:
  run.setTags({ intent: "billing" }); // a later slot's variant or audience rule can read it; a pinned slot never moves
  const reply = await run.place("support.reply");
  run.recordModelCall("support.reply", { step: "draft", model: reply.kind === "approved" ? reply.model : "own", latencyMs, usage, outputText });
  run.recordToolCall("support.reply", { step: "lookup", ok: true });
  return { text, runRef: run.runRef }; // one reference for the whole run
});
ap.feedback(answer.runRef, { thumbs: "up" });               // files on every slot the run used
ap.feedback(answer.runRef, { thumbs: "down" }, { slot: "support.reply" }); // or on one
ap.explain(answer.runRef);                                   // which version, arm and bucket each slot got
```

To let your users rate an answer (a thumbs up or down), keep `runRef` beside it and send `ap.feedback(runRef, { thumbs: "up" })` from your server: [Rate a run](../docs/telemetry.md#rate-a-run) says where each framework hands the reference back.

- **`place` never throws.** When nothing can be served it answers `passthrough` with a reason (`no_verified_release`, `awaiting_unlock`, `release_past_grace`, `slot_disabled`, `no_slot`, `slot_kind_unsupported`, `model_unresolved`, `variables_unfilled`) and your own prompt runs. A disable reaches a pinned slot at its next `place`; a ramp step or a new release reaches the next run.
- **`runRef` is a getter.** It grows an entry per slot (up to eight) and keeps one run id. Re-read it after each `place`. `ap.prompt` inside a run renders with the run's reference, and `ap.observe` folds into the run.
- **Rows.** Nothing is written until the run ends: then one run row per slot, `agentRun` 1 on the first, and a `step` row per named step. See [telemetry](../docs/telemetry.md#runs-and-steps-from-a-run-session).
- **Which arm.** A release splits an A/B test one of three ways, and this SDK reads all three. The wire value is `subjectKey` in the release. AirPrompter creates tests split by run only once its own release adds them; until then its tests are split by customer (the default) or by host.
  - **By customer** (`"request"`): `subject` decides the arm, so one customer stays on one version for the whole test. With no subject it is `conversationId`, then the run's own id.
  - **By host** (`"instance"`): the process's instance id decides, so one host stays on one version.
  - **By run** (`"run"`): `subject` is not used. Each run gets its own arm from the approved weights, so a customer gets a 50% version half the time like everyone else, and runs that name one `conversationId` land on one version while the test's weights and arms stay as they are (see the limits below).

  Under a split by run, **a run with no `conversationId` is assigned on its own**: two turns of one conversation, opened as two runs that name no conversation, can get different versions. Name it yourself with `ap.run({ conversationId }, fn)` or `ap.openRun({ conversationId })` (or return it from an adapter's `input` option, where it has one); an empty string names nothing. When they open the run, LangChain and Mastra name it for you from the thread id, as they always have (LangChain needs a **string** `thread_id`: it ignores a number; with no subject, a test split by customer uses it too). LangGraph (the graph's `configurable.thread_id`: a string or an integer), OpenAI Agents (the Runner's `conversationId`) and the OpenAI client (a Responses call's `conversation`) pass their id as `runSplitId`, which only a test split by run reads: a test split by customer or by host behaves exactly as before, and no variable source sees the id. The AI SDK and Anthropic adapters are given no conversation id, so open the run yourself. A run you open is yours to name: an adapter that joins it changes nothing. The SDK logs `run_split_unnamed` once per slot (ids only) when it assigns a run with no conversation named.

  **The limits of "one conversation, one version".** A later run of the same conversation that does not resume an earlier one is hashed again on the weights in force, so a weight change (a ramp step too) or a disabled arm can move it; only a resume from the run reference keeps a placement across such a change. Two things stay out of a test split by run (base version, counted in neither arm): a run an older SDK serves, and, in a resumed run, each prompt slot its reference recorded as in no test. A slot the reference does not hold is assigned when the resumed run places it, even if the run began before the test: a workflow slot that was in no test, a slot the run had not reached, or one past the reference's limit of eight slots. At that limit, slots in a test are kept ahead of slots in none.

  Whatever the split, a run keeps the version it started on. Outside a run, name the conversation on the call: `ap.prompt(tag, { conversationId: ticketId })` (and `ap.workflow`, and `getPrompt` in `/frameworks/steps`). Calls that name one conversation then share an arm under a test split by run; with none, each call takes a fresh one. It opens no run, no other kind of test reads it, and inside a run the run's own conversation stands. A host reads tests split by run when its heartbeat's `capabilities` lists `run_split`; an SDK that does not list it serves the base version for such a test and counts in neither arm.
- **Resume.** `ap.openRun({ resume: runRef })` returns the live run with that reference's id, or opens one with the same id. `run.end({ interrupted: true })` parks a run waiting for a person; a resume in the same process carries on as the same run and writes one row. A run resumed after the idle sweep (`runIdleTimeoutMs`, default 15 minutes) or on another host counts as a second run. Split by customer, it is assigned again from the `subject` this open names (with none, the run id, which hashes the same). Split by run, it keeps the arm its reference recorded while the same test is running and that arm is not disabled and still has a share (a weight above 0), even if the weights changed since; a prompt slot its reference recorded as in no test (the test had not begun, or an older SDK served it) stays out; and under a new test it is assigned again. The reference a resumed run mints keeps what the earlier one recorded for slots it has not placed again, apart from its entries: feedback on it reaches only the slots that open placed. Pass the same `conversationId` on every open, for a slot the run had not reached yet.
- **The sweep** ends a run nothing has touched for `runIdleTimeoutMs`, with the last model call's error class, else `interrupted`. Work inside `ap.withRun(run, fn)` (and `ap.run`) holds the run open, so a long tool does not end it. `stop()` ends open runs before the windows close.
- **Work that outlives `ap.run`.** `run.hold()` defers the run's end until the function it returns is called (once; with `{ errorClass }` when the work failed). A hold is not a scope: the sweep still ends a run nothing records on, and a release after that does nothing. The OpenAI Agents adapter's `heldStream` is built on it.
- **Nothing leaves.** Tag values, subjects, prompt text and output text never reach a row, a log line or the reference. `outputText` is read once for the slot's declared output checks and dropped.

### A version per segment (protocol 0.4.4)

A release may give a slot **variant rules**: "runs tagged `plan in [enterprise, business]` get version 7, everyone else the released version". The rules are signed into the release and read here, against tags your code sets; tag values never leave this process. At a slot's first `place` in a run the SDK merges process tags (`ap.setTags`), `RunInput.tags` and `run.setTags`, later winning, serves the one rule that matches (none, or a writer's overlap of two or more: the released version), and keeps that version for the run. A tag set after a slot's first `place` never moves it; one set before a later slot's first `place` reaches that slot's rules, as with `intent` above. `ap.prompt(tag, { tags })` outside a run is a one-call run. A slot served by a variant takes no experiment arm (`arm: "none"`). The rule is [`protocol/audiences.md` › Variant rules](../protocol/audiences.md#variant-rules).

### Branching your code by segment (optional)

Start with variables: a value that only goes into the prompt is a variable, filled from your own data, and it needs no segments. Segments (protocol 0.4.8) are for a group that needs a different prompt: a segment rule in the release names its full segment combination (Enterprise AND EU) and the version it serves, and the SDK picks it for you. Use `bySegment` only when your own code must branch too, for example on a tool, a model or a flow; it never picks the prompt. The prompt handle tells you which segments the run is in for this prompt:

```ts
const prompt = ap.prompt("ticket-triage", { tags: { plan: acct.plan, company_size: String(acct.seats) } });
prompt.servedSegments; // the served rule's segment combination: a sorted array of aud_ ids, empty when none
prompt.segments; // this prompt's segment per attribute (Unknown included): a sorted array of aud_ ids
const model = prompt.bySegment({
  "aud_PePY79gn1tb8BuqgSHUzuA&aud_ScKwx2LyMPIdsv2jDeCkEA": "large-model", // Enterprise AND 1001+ seats
  "aud_Pps6DHY_IvnUOAcvdEMQGA&aud_ScKwx2LyMPIdsv2jDeCkEA": "mid-model",   // Pro or Team AND 1001+ seats
}, { default: "small-model" });
```

- **A segment is an `aud_` id**: one bucket of an attribute (an attribute is read from one tag), or that attribute's Unknown for a missing or unlisted value. Copy the ids from AirPrompter. The segments are sealed into the release, so every instance measures the same buckets. Tag values never leave the process.
- **A key is one branch**: its ids joined by `&`, at most one per attribute, and it matches when the run is in all of them (Enterprise AND 1001+ seats). A key naming an attribute's Unknown never matches: a run in Unknown gets `default`, as it gets the default prompt. A single id is just the id. Every branch of one call names the same attributes, so at most one matches and the order of keys does not matter. With no match the call returns `default`, which is required (`null` is allowed). A matched value is returned as given, even `null`, `false` or `0`. A `Map` works as well as an object.
- **What the code alone shows is wrong throws** a `TypeError` whose `code` is `"segment_key_invalid"` (the message names the rule, never your key text), whatever is deployed: a part that is not an `aud_` id (an empty part, a stray `&`, spaces), an id twice in one key, keys with different numbers of ids, or two keys with the same ids.
- **What depends on the deploy never throws for its keys.** A key naming a segment the release no longer has, two ids of one attribute, or an Unknown, is set aside; if the remaining keys name different attributes, all are. The call then answers from what is left, else `default`, and logs `by_segment_ignored` (ids only) once per release, prompt and set of keys.
- **`servedSegments`** is the combination the serving segment rule names, a frozen copy, for logging or showing which rule served: empty when no segment rule served the slot (its own version, two rules that overlap, a forced run, or a rule without `segments` because the release has no block). Branch with `bySegment`, which reads `segments`, not this.
- **Per prompt, never per run**: each prompt is measured from its tags at its first `place`, so two prompts in one run can be in different segments. Reading `servedSegments`, `segments` or `bySegment` places the prompt, as `render` does, and throws what `render` throws (a disabled or removed slot). Inside `ap.run` they read the run's pin, so they never disagree with a render in that run; outside a run each call resolves on its own, so read and render inside one `ap.run`. A run forced to a version under test is served by no rule and in no segment: `servedSegments` and `segments` are empty and `bySegment` gives `default`. The rule is [`protocol/audiences.md` › Segments](../protocol/audiences.md#segments); the vectors are `protocol/vectors/segments.json`.

## Module map

| Module | What it holds |
| --- | --- |
| `packages/sdk/src/agent.ts` | `AirPrompterAgent`: start/boot fallback chain, `prompt().render()`, `workflow()`, `report()`, `feedback()`, `unlock()`, `rollback()`, `status()`, `invoke()` — the facade that wires the four packages below |
| `packages/sdk/src/core/protocol/` | Wire types, canonical JSON + SHA-256, the trust chain (RFC 7638 thumbprints, ES256/P1363, root metadata R1–R5, manifest M1–M14), sticky assignment and the ramp walk, workflow step order |
| `packages/sdk/src/core/release/` | `LoadedRelease` / `ReleaseReader` — the seam between the layers — and `BundleRelease`, a bundle the customer loads verified into one |
| `packages/sdk/src/core/bundle/` | `.apbundle` v1: HPKE X25519 / HKDF-SHA256 / AES-256-GCM (RFC 9180 vectors), AAD `agentId|target` so a bundle cannot be relabelled |
| `packages/sdk/src/core/render/` | `{{name}}` substitution with trust-aware fencing; `runRef` (HMAC, content-free) |
| `packages/sdk/src/core/checks/`, `golden/`, `judge/` | Declared output checks; golden sets (`runGoldenSet`: render → invoke → evaluate → count, the threshold); `ap.judge()`'s criteria list and prompt |
| `packages/sdk/src/core/telemetry/` | The row schemas (`window`, `refusal`, `dropped`), latency buckets, the feedback catalogue normaliser — pure, so the spool writer and the wrappers build on them without importing each other |
| `packages/sdk/src/core/control/` | `SyncClient`: edge pointer, manifest with ETag, payloads by hash, heartbeat, upload grants — the one HTTP client, shared by sync and telemetry |
| `packages/sdk/src/core/protocol/ports.ts`, `ports/` | The seams to the world: `FsPort`, `ClockPort`, `FetchPort` (pure types) and the Node implementations. The spool, the store and the uploader reach the filesystem only through `FsPort`; the spool never throws on the request path (`faults` counts what it could not keep, a `dropped` row says it) |
| `packages/sdk/src/core/testing/` (`@airprompter/agent-sdk/testing`) | The kit a customer's CI imports: `MemoryFs` (a filesystem that fills, fails and loses files), `FakeClock` (advances, skews), `FakeControlPlane` (signed manifests, refusals, lease, an expiring upload grant). Never loaded by the runtime |
| `packages/sdk/src/sync/store/` | `SlotStore`: two slots, stage → fsync → activate, AAD `agentId target generation contentHash` per payload, anti-rollback counter outside the slots, DEK wrapped by a `KeyProvider` (file key default; custom / KMS via `customKeyProvider`) |
| `packages/sdk/src/sync/sync/`, `apply/` | `syncOnce` (root → pointer → manifest → only the changed payloads → verify → stage → policy), `pullToDatastore`, the apply policy's update windows |
| `packages/sdk/src/runtime/release/` | `ReleaseResolver`: which slot a subject gets under which arm (the plan walked on this host's clock, a retreat honoured), the rendered text with its run reference — over any `LoadedRelease` |
| `packages/sdk/src/runtime/wrap/`, `adapter/`, `observe.ts` | What the adapters share, behind the internal barrel `runtime/adapter/` that only `frameworks/contract` imports: the client proxy and stream taps (`proxy.ts`), placement and measurement for a direct client (`instrument.ts`), `acquireRun` / `chooseModel` / `settingsFor` / `measureCall` / `beginMeasure` (`adapt.ts`), the log events (`events.ts`); the `ap.attribute` scope (`attribution.ts`) and the settings table (`inference.ts`) are on `/runtime`; `observeCall` (usage off the provider's answer, the closed error set) |
| `packages/sdk/src/frameworks/` | The adapters, one file each, translation only: `contract.ts` (re-exports what they may use), `openai.ts`, `anthropic.ts`, `ai-sdk.ts`, `openai-agents.ts`, `langchain.ts`, `langgraph.ts`, `mastra.ts`; `steps/` (the no-code automation core) |
| `packages/sdk/src/telemetry/spool/`, `uploader.ts` | Minute windows per dimension set, segment naming and rotation (`SegmentPlanner`), `DirectorySink` (0600, `.open` until fsync + rename, crash recovery, a manifest per closed segment) and `MemorySink`; `SpoolUploader` (grant, budget, quarantine, manifests, the marker); `spool/manifest.ts` (the daemon's `daemon.json` and the segment manifest) |

Every file in `protocol/vectors/` runs through these modules in `test/`;
the table under **Packages** says which suite exercises which vector.

### The pointer never extends trust

The edge pointer is unsigned and cacheable, so a party between your fleet
and the edge can pin it. It cannot keep you on the last release: the lease
renews only when a signed manifest is fetched or the origin answers an
authenticated request (the manifest route's `304`, the heartbeat), the
heartbeat's `latestGeneration` sends a runtime whose pointer lags straight
to the signed manifest (`pointer_behind` in the log), and nothing read
locally — the store, a datastore row, a bundle — ever counts as contact. `status().lastSyncOutcome` says `pointer_unchanged` for
the pointer's silence and `unchanged` for the origin's.

### Error identity is data, never the class

A lockfile can hold two copies of this package (a satellite resolved to a
different patch; a bundler duplicating a chunk), and an error thrown by one
copy is not `instanceof` the class from the other. Every SDK error therefore
sets `name` and carries a `code`, and the guards read those: `isStoreError`,
`isAgentStartError`, `isPayloadDecryptError`, and `errorNamed(error, name)` for your own checks.
Sinks say what they are with `kind` (`"directory"` | `"memory"`) and what
they can do with optional `drain()` / `depth()`; the runtime branches on
those, never on `instanceof MemorySink`. `test/discriminants.test.ts` pins
the rule on every source file, the CLI's included.

## What the SDK refuses to do

- Serve a release it has not verified against the pinned root, or one
  whose generation is below the stored counter (unless `rollback()` says
  so, and then it is stamped).
- Fetch anything on the render path.
- Write prompt text, model output, end-user identifiers or free-text
  feedback to the spool. The row shape has no field for them; unknown
  feedback signal names are rejected and logged as such.

## Building

```
npm ci                 # the workspace: the SDK, agent-otel and the five datastores, linked
npm run build          # the SDK, then the satellites: dist/esm + dist/cjs
npm run typecheck      # the whole tree as one program (subpaths resolve to source)
npm test               # lint-imports, then node:test over test/**
npm run size           # each subpath and satellite against its size budget
```

Optional key providers ship as separate packages:
`@airprompter/keyprovider-aws-kms`, `-vault`, `-os-keystore`. The framework
packages the adapters serve are optional peers: nothing outside
`frameworks/<name>` imports them; `npm run test:wrap-live` runs the adapter
suites against whichever are installed.
