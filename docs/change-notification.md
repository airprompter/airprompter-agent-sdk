# Change notification: how a fleet learns a release moved

**Status: design note, 2026-09-17.** The pointer-first pull (§2) is shipped
in SDKs 0.2.8. The nudge (§3) is proposed; the channel is the open decision.

## 1. The rule this cannot bend

Every connection is opened by the customer's side, outbound. AirPrompter
never reaches into a customer's network, and nothing AirPrompter sends is
trusted until the puller has fetched the release and verified the whole
chain (`trust-chain.md`). Any notification is therefore at most *"there may
be something newer — check"*; it can never carry the release, a generation
number a runtime would act on, or anything a runtime would apply.

That rules out "AirPrompter POSTs to the client" as the mechanism of
record. A customer in a VPC with no inbound path — the common case — must
get the same service as one with a public endpoint.

## 2. What is shipped: poll the edge, not the API

The control plane writes a few hundred bytes per target behind a CDN after
every promotion or rollback:

```
GET https://<edge>/g/<targetToken>/generation.json      → 200 { generation, releaseDigest, leaseSeconds, issuedAt }
GET …  If-None-Match: <etag>                               → 304
```

The URL is unguessable (a 43-character token per environment) and unsigned:
it can say "nothing moved", never extend trust. Every manifest answer names
it (`x-agent-edge-pointer-url`, protocol 0.3.3) and so does the heartbeat
(`edgePointerUrl`), so no client is configured with it.

`pullBundle` / `pull_bundle` (0.2.8) use it when the caller hands the last
result's `edge` state back:

| Pull | What happens | Cost |
|---|---|---|
| first | origin, once; learns the pointer URL and the manifest ETag | 1 API request |
| idle | pointer with ETag → 304, or a generation the table holds → `unchanged` via `pointer` | 1 CDN 304 |
| moved | pointer says a higher generation → origin, conditional → new bundle | 1 CDN 200 + 1 API request + payloads |
| nudged (`skipPointer`) | origin, conditional → `unchanged` via `origin` or a new bundle | 1 API request |
| no edge on the deployment | origin, conditional, every pull | 1 API request (304) |

`nextPullDelayMs` stretches the interval while nothing changes (doubling,
capped at five minutes by default) and snaps back on any change, refusal or
outage.

Three rules keep the pointer honest, since it is unsigned and a CDN (or a
party between the fleet and the edge) can pin it:

- **A stuck pointer has a bound.** The puller trusts "nothing moved" only
  for `maxPointerAgeMs` (one hour by default) after the origin last
  answered; past that it reads the origin once, conditionally — one API
  304 per puller per hour when nothing moved. A pinned pointer, or one the
  control plane failed to write, can hide a promotion for at most that long.
- **Nothing advances past an answer the origin did not confirm.** The
  pointer's ETag is kept only when the pull ends in `unchanged` or `ok`; a
  pull that fails after the pointer moved returns the state it was given, so
  the next pull sees the move again instead of a 304 that hides it.
- **A CDN outage or a malformed pointer is not an answer.** Either falls
  through to the origin.

And one rule for the caller: persist `edge` **with** the row it came back
beside, never before it — a saved manifest ETag for a row that was never
written makes the next origin read a 304. For scale: a puller at a 30 s base interval that has seen no change
for an hour makes ~12 CDN requests an hour; ten thousand of them cost
roughly $3 a month at CDN rates, against ~$3,000 for the same cadence
against API Gateway + Lambda. The API sees one request per puller per
*promotion*, which is the only number that grows with real activity.

A CloudFront 304 also carries no per-organization Lambda concurrency, so a
fleet of pullers cannot starve the long-poll gate.

### A resident host

A resident host's timer does the same with no configuration: from the first
heartbeat answer that names `edgePointerUrl` on, it polls that URL. Its first
sync, and any poll before that answer, read the API. A host whose heartbeats
are refused or not answered takes the URL from the manifest answer instead
(`x-agent-edge-pointer-url`), at its next poll. Its host name:

| Environment | API | CDN |
|---|---|---|
| production | `api.airprompter.com` | `edge.airprompter.com` |
| AirPrompter's dev | `api.airprompter.dev` | `edge.airprompter.dev` |

Behind an egress allow-list, allow both, on port 443. The pointer request
carries no key.

| Poll | API requests | CDN requests |
|---|---|---|
| nothing moved | 0 (2 without a pointer: the root document and the manifest) | 1 |
| the pointer names a newer generation | 2 and the changed payloads | 1 |
| the refresh, once in at most half the lease (every 24 to 29 minutes at the default one-hour lease, 26 on average) | 2 | 1 |

The heartbeat (every 5 minutes, ±20 %) is apart from this and unchanged.
With it, one host at the defaults (a 30-second poll, a one-hour lease) asks
the API about:

| Host | Heartbeats an hour | Polls' API requests an hour | Together |
|---|---|---|---|
| idle, the pointer answers | 12 | 4 to 5 | 17 |
| idle, the CDN stopped answering | 12 | 15 | 27 |
| its heartbeats get a 403 (a key with `agent.bundle.read` alone, a live copy over the key's cap), the pointer answers | 12 | about 24 | 36 |
| no pointer, or one it can never reach | 12 | 240 | 252 |

A promotion adds 2 requests and the changed payloads per host. A host that
starts while a rollout holds a step adds one early refresh.

- **Which URL.** `sync.edgePointerUrl` / `sync.edge_pointer_url` wins when you
  set it. `false` / `False` turns the pointer off: every poll reads the API.
  Left out, the server's is used. A heartbeat answer that names a
  `latestGeneration` and no URL withdraws it: the host is back on the API at
  its next poll. An answer with neither says nothing about the pointer (the
  server could not read its record), so the host keeps the one it has. The
  manifest answer's header counts only while the last heartbeat was not
  accepted, under the same URL rules; there a missing header withdraws the
  pointer only if an earlier answer carried one, because not every service
  sends it.
- **Withdrawing the pointer costs the API.** Each host is then back to about
  2 API requests every 30 seconds: 1,000 hosts make about 67 a second. Do it
  when the pointer is wrong, not when the CDN is merely down: hosts already
  space their API reads then.
- **What it costs in time.** The pointer may be cached for 30 seconds, and
  AirPrompter invalidates it at every promotion, rollback, Freeze and hold
  change. So a change lands within one poll plus normally a few seconds, at
  most 30 more. If the CDN is stuck on an old answer, the heartbeat names the
  newer generation and the host goes straight to the API: one heartbeat
  interval at most. A refused heartbeat (other than a 401) or an unanswered
  one names no generation, so the host asks the API at its next poll instead,
  at most about every 5 minutes.
- **The fast stop behind a stuck CDN is a Freeze**, not a rollout hold: a
  Freeze moves the generation, so the heartbeat names it.
- **A rollout hold** moves no generation and is not in the heartbeat. With a
  healthy CDN it lands like any change: within one poll plus at most 30
  seconds. Behind a stuck pointer it waits for the refresh, up to 30 minutes
  at the defaults. From that API answer on, the stuck pointer's holds are
  ignored until the pointer changes, so they never undo it. Holds carry no
  revision, so a host that cannot tell which side is newer asks the API on
  that same poll: after a restart while a rollout holds a step, when its first
  pointer disagrees with the API, and when a pointer goes back to an earlier
  document (that at most about every 5 minutes), whose holds are ignored until
  the API answers. That is a CDN location that lags behind another, or a hold
  set back exactly as it was. A host remembers the last 16 documents. One case
  is left to the next refresh: a CDN that serves an old document this host has
  not seen, or has forgotten. A service whose manifest answers carry no holds
  cannot settle the order: there the pointer's holds always count.
- **A new root document alone** (a key rotation with no new release) no longer
  arrives within one poll. It arrives with the next generation or the refresh,
  up to 30 minutes at the defaults; `ap.syncNow()` / `ap.sync_now()` reads it
  at once (with a pointer URL you set yourself too).
- **`ap.syncNow()` / `ap.sync_now()`** reads the API, never the pointer the
  server named, so it sees the newest release. A URL you set yourself is
  read first, as before, unless the API's last pass failed, a heartbeat named
  a newer generation, or a heartbeat was refused (other than a 401) or not
  answered (that last one at most every 5 minutes).
- **The API stops answering, or refuses the key.** A quiet pointer is no word
  from the API: it never clears `consecutiveSyncFailures` nor replaces the
  failed `lastSyncOutcome`. Only a pass the API answers does. `healthz` turns
  `degraded`, and the release in hand keeps serving:

  | What fails | Reason | When, at the defaults |
  |---|---|---|
  | the key is revoked or wrong (401) | `heartbeat_refused` | the next heartbeat: 5 minutes, 6 with its jitter |
  | the key no longer reaches this agent or environment (403 from the heartbeat and the manifest API) | `heartbeat_refused` | the next heartbeat, and the poll after it that asks the manifest API |
  | the heartbeat alone gets a 403 | none | `status().heartbeat` shows the code (`lastRefusal` / `last_refusal`) |
  | the API is down | `sync_failing` | the next heartbeat, which sends the next poll to the API, plus 2 to 4 minutes for three failed passes: 10 at most, and the requests' own timeouts |
  | the heartbeat alone | `heartbeat_failing` | the third failed one: 15 minutes, 18 with jitter |
  | the manifest route alone | `sync_failing` | the refresh that finds it, plus 2 to 4 minutes: up to 34 |

  A 403 from the heartbeat alone is a healthy host: `scope_missing` (a key
  with `agent.bundle.read` and without `agent.telemetry.write`, which is
  allowed) or `instance_cap_reached` (one live copy over the key's cap). It
  syncs and serves; it is missing from the fleet view.

  Failed passes are retried after 30 seconds, then 1, 2 and 4 minutes, then
  every 5: at most 20 passes in the first hour of an outage and 15 in each
  hour after it, of 2 requests each. That holds for every poll of a host whose
  pointer has answered, whatever sent it to the API: a failed `syncNow()` /
  `sync_now()`, a pointer adopted while the API was down, a generation the
  heartbeat named, a stored release to fetch again. The first ask is at the
  next poll. An accepted heartbeat that names a generation this host lacks
  makes one more pass at once (about 12 an hour), so a Freeze lands with the
  first heartbeat after the manifest API answers again. The timer of a host
  with no pointer, or one it could never reach, asks at each poll, so it says
  `sync_failing` after three polls, about 90 seconds, as before. A `syncNow()`
  / `sync_now()` always makes its pass, and while the API's last one failed it
  skips the pointer, a URL of your own too. So `sync_failing` ends with the
  first answer on every host, `on_invoke` included.
- **The CDN stops answering.** The host reads the manifest from the API at
  most every 5 minutes instead of at every poll, the first time at a random
  moment in those 5 minutes, so an outage does not move a fleet to the API
  together. A new release or a Freeze then lands within the shorter of that
  and the heartbeat interval. The pointer is tried again every 5 minutes.
- **The CDN was never reachable** (a firewall that allows the API host
  only): the host polls the API at its poll interval, as it did before. It
  tries the pointer again after 5 minutes, then ever more rarely, up to an
  hour apart, and waits at most a few seconds for it. To spare the API, allow
  the edge host too; to stop the tries, set `false`.
- **The log** says each change once, never the URL: `edge_pointer_adopted`,
  `edge_pointer_unavailable`, `edge_pointer_restored`,
  `edge_pointer_withdrawn`, `edge_pointer_refused` (not a plain https URL).
- **`on_invoke` hosts stay on the API.** The sync before a handler is the
  only one sure to finish before the platform freezes the process, so a CDN
  that does not answer would delay the response, and a timer to space the
  fallback does not exist there. A URL you set yourself is still used, with
  the exceptions above.

## 3. Proposed: an optional nudge on a channel the customer owns

Some customers want a kill to land in seconds, not at the next poll. For
them, a **nudge**: on every promotion, rollback, dial move or arm disable
the control plane publishes one content-free message

```json
{ "agentId": "agt_…", "target": "prod", "generation": 28, "issuedAt": "…" }
```

to a channel the customer registers for the environment. The puller, on a
nudge, runs one pull with `skipPointer: true`. Nothing else changes: the
pull verifies as always, the pointer poll keeps running, a lost nudge costs
one poll interval of latency and nothing else. A nudge is a *timing hint*,
and the generation in it is informational — a puller that receives
"generation 28" and pulls generation 27 has been told nothing it acts on.

### Channel options

| Channel | Works from a VPC with no inbound | AirPrompter needs | Customer needs | Notes |
|---|---|---|---|---|
| **Amazon SQS queue** in the customer's account | yes (the puller long-polls its own queue) | `sqs:SendMessage` on that queue (cross-account queue policy) | a queue + a policy line | the strongest default: no endpoint, no secret, long-poll is free |
| **Amazon SNS topic** in the customer's account | yes (fan-out to their SQS / Lambda) | `sns:Publish` on the topic | a topic policy | for customers who want several subscribers |
| **Amazon EventBridge** (their bus) | yes | `events:PutEvents` on the bus | a bus policy + rule | native for platform teams already on EventBridge |
| **Webhook URL** (HTTPS POST) | no | to reach the URL | a public or VPN-reachable endpoint; a shared secret to verify the signature | the familiar option; signed with the environment's key so a forged nudge is ignored (it would only cause a pull anyway) |
| **Long poll on the API** (`?wait=25`, exists today) | yes | nothing new | nothing | reaction in ≤ 25 s, but each open request holds a Lambda: bounded per organization, and it is the expensive path this note exists to avoid |

Recommendation: ship **SQS first** (it is the one that needs no endpoint,
no secret and no new surface on our side beyond a delivery), **webhook
second** (customers who ask for it), SNS/EventBridge as the customer's own
fan-out from SQS. Registration lives on the environment's policy
(Settings › Environments), one channel per environment, with a "send test
nudge" button.

### What the control plane does

- One delivery per event, at-least-once, from the same place the edge
  pointer is written (`agentPointerRouteHelpers` after the generation
  commits). A failed delivery is logged and retried a few times; the
  pointer is the fallback and always moves.
- The message carries the four fields above and nothing else — no prompt
  text, no digest (the digest is in the signed manifest the puller
  fetches), no secret.
- A per-environment rate cap (a dial ramp moving every minute is fine; a
  runaway loop is not).

### What the SDK does

- `pullBundle` already takes `skipPointer`. The puller job wires the
  channel: an SQS long-poll loop (or an HTTP handler) that calls the pull.
  The puller's own poll loop (`pullToDatastore` with `nextPullDelayMs`,
  [datastore.md](datastore.md)) stays; the nudge is a second trigger into
  the same pass.
- A resident runtime takes the same nudge in process (an SQS long-poll or
  a webhook the application already runs calling `ap.syncNow()`), and a
  datastore-hydrated fleet reacts through `ap.hydrate()` on the customer's
  own `LISTEN` / bus. (The telemetry daemon serves no release, so it has
  nothing to nudge: `../protocol/daemon.md`.)

### Open decisions

1. SQS-first, then webhook? Or webhook-first because it is what customers
   expect to see in a settings page?
2. Should a nudge also carry the *kind* (`promote`, `rollback`, `dial`,
   `disable`) so a customer can page on `disable`? It is content-free
   either way.
3. Per-environment or per-agent registration? (Per-environment matches
   where keys and policy live.)
