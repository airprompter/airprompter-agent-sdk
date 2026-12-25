# Your datastore carries the release

The fleet pattern without glue code: hand the SDK a datastore you already
run — an S3 bucket, an Azure Blob container, a Cloud Storage bucket, a
Postgres table, a Redis, a directory — and the puller
writes every sealed release into it while every runtime **hydrates** from
it: the release, its dial-up percentages and ramp, the fleet's rollback, and
the region. The SDK opens no connection of its own; the client is yours.

```
AirPrompter ──pull (Agent key)──▶ pullToDatastore ──release, then edge──▶ your datastore
                                                                            │
                           runtimes (no Agent key) ◀──hydrate (verify)──────┘
```

## Pick a backend

Two layers, so any datastore can join:

1. **`KvStore`** — four operations every backend already has: `get` (a value
   and an opaque version), a **conditional** `put` (`ifAbsent`, or
   `ifVersion` — the version last read), `list` by prefix, `delete`. No
   transactions.
2. **`kvReleaseDatastore(kv)`** (`kv_release_datastore`) — the SDK's
   `ReleaseDatastore` over any `KvStore`, in one shared format
   ([`protocol/datastore-format.md`](../protocol/datastore-format.md)): the
   same keys and the same canonical records from every SDK and every
   adapter, so a Python puller and a TypeScript runtime share one bucket.

| Backend | TypeScript | Python | Conditional writes |
|---|---|---|---|
| S3 (and MinIO, R2) | `@airprompter/datastore-s3` → `s3KvStore({ client, bucket })` | `airprompter-datastore-s3` → `s3_kv_store(client=, bucket=)` | `If-None-Match: *`, `If-Match: <ETag>` |
| PostgreSQL 11+ | `@airprompter/datastore-postgres` → `postgresKvStore({ client })` | `airprompter-datastore-postgres` → `postgres_kv_store(connection=)` | `INSERT … ON CONFLICT DO NOTHING`, `UPDATE … WHERE version = $n` |
| Redis 6.2+ / Valkey | `@airprompter/datastore-redis` → `redisKvStore({ command })` | `airprompter-datastore-redis` → `redis_kv_store(client=)` | one Lua `EVAL` per write |
| Azure Blob Storage | `@airprompter/datastore-azure-blob` → `azureBlobKvStore({ containerClient })` | `airprompter-datastore-azure-blob` → `azure_blob_kv_store(container_client=)` | `If-None-Match: *`, `If-Match: <ETag>` |
| Google Cloud Storage | `@airprompter/datastore-gcs` → `gcsKvStore({ bucket })` | `airprompter-datastore-gcs` → `gcs_kv_store(bucket=)` | `ifGenerationMatch=0`, `ifGenerationMatch=<generation>` |
| A directory | `fsKvStore(dir)` (in `@airprompter/agent-sdk/sync`) | `FileKvStore(dir)` | single writer per directory |
| Tests | `MemoryKvStore`, `MemoryReleaseDatastore` | the same names | — |

The adapters bundle no client library: pass the `S3Client`, `pg.Pool`,
`redis` / `ioredis` client, `ContainerClient`, `Bucket` (TypeScript) or boto3, psycopg / psycopg2, redis-py
client, `ContainerClient`, `Bucket` (Python) you already configure. The container or bucket must already exist.
In Python, a Cloud Storage value is at most 8 MiB (past that its client would not write in one request).

**Another backend** (DynamoDB, etcd, Consul, MySQL…) is a `KvStore` of a
few dozen lines. Prove it with the suite this repository runs against every
adapter: `await checkKvStore(kv)` / `check_kv_store(kv)` → `{ ok, failures }`.
It checks conditional writes, exact prefix listing (no `%`, `_`, `*`, `?` or
`[` is a wildcard), non-ASCII and large values, and — what a hand-rolled
adapter gets wrong — racing writers: of N concurrent `ifAbsent` puts, or N
puts on one version, exactly one wins.

Implement `ReleaseDatastore` directly only for a schema of your own (real
columns to query the rollout by); rows written that way are yours alone.

## What a release holds

| Field | What it is |
|---|---|
| `generation` | the signed generation; one record per generation per key, immutable once written |
| `releaseDigest` | the release's digest, for your own queries |
| `bundle` | the `.apbundle` — **ciphertext** to the fleet's distribution key off the dev target, signed end to end |
| `createdAt`, `notAfter` | when it was sealed; how long it stays usable as a fallback |
| `rollout` | a content-free copy of what the signed manifest says: each experiment's arms and base weights (the dial-up percentages), its ramp steps, the apply policy and the `disable` directives — for your dashboards; **never read when serving** |

The datastore is a carrier, never a root of trust: a runtime verifies every
release (root, signatures, scope, every payload's hash) before a byte is
served. The ramp keeps walking on each host's clock exactly as the signed
manifest says, so a release written once still dials up on schedule.

Beside the releases the datastore keeps a `latest.json` pointer (moved
forward only), the puller's **edge state** (the pointer URL and ETags,
[change-notification.md](change-notification.md)) — written **after** the
release it describes, never before, so it can never hide a release that was
not written — one **control** per key: the rollback in force, and
`disables.json`: the disables of a release the puller verified and could
not carry (below). A record from a newer format is refused
(`datastore_record_newer`), never served.

`pruneDatastore({ datastore, key, keep })` (`prune_datastore`) deletes all
but the newest `keep` releases, never the one a rollback names, and never
`disables.json`.

## The puller

```ts
const result = await pullToDatastore({ datastore, region: "eu-west-1", client, scope, trustedRoot, fetchRoot, now, distributionPublicKey: fleetPublicRaw });
// result.status: "ok" (result.stored: true) | "unchanged" | "nothing_promoted" | "refused" | "unavailable" | "datastore_unavailable"
```

```python
result = pull_to_datastore(datastore=releases, region="eu-west-1", client=client, scope=scope, trusted_root=root,
                           fetch_root=fetch_root, now=now_iso, distribution_public_key=fleet_public_raw)
```

It reads the edge state and the newest generation from the datastore, pulls
(`pullBundle` / `pull_bundle`: an older answer from the control plane is
`generation_rollback`, never a quiet row), and writes the release, then its
edge state. A datastore that cannot be read or written is `datastore_unavailable`
with `stage: "read" | "write"`; nothing is half-written.

## The runtime

```ts
const ap = await AirPrompterAgent.start({ organizationId, agentId, target: "prod", root, distributionKey, datastore: { store: datastore, region: "eu-west-1", pollSeconds: 30 } });
await ap.hydrate(); // on your LISTEN / bus event; → { outcome: "activated" | "staged" | "unchanged" | "rolled_back" | "held_back" | "refused" | "empty" | "unavailable", generation }
ap.status().datastore; // { region, lastHydrateAt, lastOutcome, newestGeneration, rowsFrom: "region" | "global", rollback }
```

```python
ap = AirPrompterAgent.start(..., distribution_key=fleet_key, datastore={"store": releases, "region": "eu-west-1", "poll_seconds": 30})
ap.hydrate()
```

At start the runtime reads its own store first, then hydrates from the
datastore, then the vendored bundle, then (with a key) the network. A
newer row is an update like any `applyBundle`: verified, then the apply
policy decides (`auto` activates, `unlock_required` stages). An **older**
row is never applied on its own — a stale replica or a restored backup
cannot move a host backwards. The datastore being down is `unavailable`:
the host keeps serving what it holds, and a restart serves from its own
store. Without `pollSeconds` the host reads the datastore again on its
own (5 seconds, doubling to 5 minutes) until it answers. To refuse to
start instead when the first read fails (`disables.json` included), opt
in with `datastore: { requireAtBoot: true }` (`require_at_boot=True`):
`start()` throws `AgentStartError` with code `datastore_unavailable`. A
`disables.json` written in a newer format than this SDK reads counts as
unreadable there too: update the SDK.

### A disable reaches the whole fleet

When the puller verifies a release's signature but cannot carry it (a
payload missing or refused), it cannot write a row, yet the release's
`disable` directives still stand. The puller writes them to
`disables.json` beside the rows: the signed manifest, forward only (a
higher generation wins). Every runtime that hydrates checks that
manifest against its own pinned root and its own agent and target, and
takes its disables only — never a lift. A host that has staged a release
at or above that generation ignores the record. The record is never
deleted; a later release that lifts the disable lifts it when staged.
So a host that never saw the refused release, a fresh one with an empty
disk included, still disables what the fleet disabled once it can read
the record. The record also carries the refusal (`reason`, such as
`payload_missing`) for your own queries. Logged:
`datastore_disables_applied`, `datastore_disables_rejected` (did not
verify; the release in hand keeps serving), `datastore_disables_unreadable`
(read again with the backoff above), `datastore_disables_unusable`.

A newer refused generation with disables replaces the record, as a newer
refused release replaces the last one on a host (`protocol/trust-chain.md`
rule 6); a refused generation with no disable is not written, so a host that saw
that generation itself has lifted the older disable while a host that
only reads the datastore keeps it until it stages a release. Anyone who
can write to the datastore can delete `disables.json`; only a host's own
`store.json` keeps the disable then.

A host keeps a shared disable across a restart while the datastore and
the control plane are both down through `store.json`
(`persistRefusedDisables` / `persist_refused_disables`, on by default).

Known gap: a fresh host with an empty disk, started while both the
datastore and the control plane are down, has nothing that tells it
about a shared disable. It serves its vendored bundle, if it has one,
until either comes back.

## Rollback, fleet-wide

```ts
await rollbackDatastore({ datastore, key: { ...scope, region: null }, reason: "INC-4312" }); // one row down from what serves
await rollbackDatastore({ datastore, key, toGeneration: 41 });
await clearDatastoreRollback({ datastore, key });
```

A control `{ generation, heldBackBelow }` says: serve `generation` while the
newest row is at or below `heldBackBelow` (the newest generation when the
rollback was set). Every runtime that hydrates next steps down — the older
row verified through the whole chain, the step stamped as a forced
downgrade (`forcedDowngrade`, a `forced_downgrade` spool row, `healthz`
degraded) — and holds the newer generations back. It ends when you clear
it, or when a generation **above** `heldBackBelow` is promoted: the fleet
moves past it on its own, as a host-local `rollback()` does.

Two operators at once cannot overwrite each other: the rollback is written
only if the control is still what was read, and the loser gets
`{ ok: false, reason: "conflict" }` — read again and decide.

Who can write the control can move the fleet down to any older release the
datastore holds (still signed, still verified, stamped as a forced
downgrade). Give runtimes read-only access to the datastore; only the puller
and your operators need to write.

With a datastore configured the datastore is the fleet's word on rollback:
a host-local `ap.rollback()` holds until the next hydrate, which releases
the local hold when the datastore names no rollback. Roll the fleet back
through the datastore.

## Regions

Every row and control is keyed by region (`null`: global).

- **Rows** — a region with rows of its own (a regional puller,
  `region: "eu-west-1"`) serves them; a region with none reads the global
  rows. `status().datastore.rowsFrom` says which.
- **Rollback** — a region's own control binds that region; a global control
  binds every region without one of its own. Clearing a region's control
  leaves the global one (if any) in force there.

Regions are the customer's notion, not the protocol's: every region's rows
carry the same signed scope (`organizationId`, `agentId`, `target`), so a
row cannot be relabelled for another target by moving it between keys.
