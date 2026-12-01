# Store format — `store.json` and the N/N-1 rule

`store.json` is the host's record of what it holds: the active and staged
slots, the generation, the accepted root document, the wrapped store key
and, from format 2, the apply-policy pin (S4) and the writer; from format 3,
the signed manifest whose disables stand while it is not activated
(`refusedDisables`, AIR-2610). It sits at
`<state>/airprompter/<agentId>/<target>/store.json` beside the two slots
(`slots/A`, `slots/B`: a signed manifest and encrypted payloads each) and
the spool. No prompt text is ever in it.

It is a **cross-package contract** (S8): the `airprompter` CLI (`apply`,
`unlock`, `rollback`, `policy set`) writes it, and the application's SDK
reads and writes it, and the two deploy on different days. (Before 0.3.0
the release-serving `airprompterd` wrote it too; a store it wrote still
opens, `writer.name: "airprompterd"`. The 0.3.0 daemon ships telemetry only
and never opens a store: `daemon.md`.) The SDK and the CLI ship separately
(`@airprompter/agent-sdk/core` reads, `airprompter` writes), so the format is
the seam between them and carries a version and a rule.

Status: **format 3** (`schemas/store.schema.json`; examples
`examples/store.v1.json`, `examples/store.v2.json`, `examples/store.v3.json`).
Readers at format 3 also keep reading format 1.

## The N/N-1 rule

A reader at format **N**:

1. **accepts N and N-1** — a file written by the previous format opens as
   it was written; a field the older format lacks is simply absent (the
   pin, the writer);
2. **writes N** — every write is in the reader's own format;
3. **migrates an N-1 file forward on its first write, never on open** —
   opening a store changes nothing on disk, so a writer upgraded and then
   rolled back before it wrote anything still finds the file it can read
   (**the N-1 read window is the rollback path**: bump readers first,
   writers last; roll writers back first);
4. **refuses N+1 with `store_newer`, naming the writer** — the file's
   `writer` (name and version) is in the error and its detail, so the
   operator knows which package to update (or roll back before its next
   write). The file is never touched, never guessed at.
   `AirPrompterAgent.start` raises `AgentStartError("store_newer")`.

A format bump is therefore a two-step deploy: readers first (they accept
both), writers last (they write the new one). Breaking a field's meaning
without a bump is not allowed; adding an optional field is a bump.

**Format 3 narrows rule 2.** A writer writes format 3 only while the file
holds `refusedDisables`, and format 2 for every other write, so a store that
says nothing only format 3 can say stays readable by a format-2 reader (an
SDK or CLI rolled back). The SDKs write the record by default
(`persistRefusedDisables` / `persist_refused_disables`, AIR-2631); `false`
writes none, and clears a kept record only when a newer release replaces
it. A reader honours a record it finds whatever its own option, and clears
it when it is superseded. An SDK or `airprompter` CLI that reads formats 1
and 2 only (1.0.0-rc.6 and older) refuses a store holding the record with
`store_newer`: the runtime does not start and the CLI refuses the store. It
fails closed, since the record is a standing Freeze. It opens the store
again once a release at or above the record's generation has activated
(the store is format 2 again), or once an operator, with every process
that uses the store stopped, removes `refusedDisables` by hand and sets
`"version": 2` (an older reader refuses on the version alone), which drops
that Freeze on purpose. Upgrade the CLI before or with the SDK; when
rolling back, roll the SDK back first and the CLI last. Readers and the
default writer ship in the same release (1.0.0-rc.7) by an owner waiver
(2026-12-01) of the readers-first rule above, for that release only: it is
not a precedent, and a later bump goes back to readers first.

## Format 2

| Field | Type | Meaning |
|---|---|---|
| `version` | `2` | the format |
| `writer` | `{ name, version }` | the package that last wrote the file (`agent-sdk-typescript 0.1.0`, `agent-sdk-python 0.1.0`, `airprompterd 0.1.0`, `airprompter-cli 0.1.0`) |
| `agentId`, `target` | | the scope; a file for another agent or target is `store_corrupt` |
| `instanceId` | | the **store's** identity (S6): the seed of the `runRef` key every process on the host shares; never a process's instance id |
| `wrappedDek` | base64url | the store key, wrapped by the key provider (`key-handling.md`) |
| `storageProtection` | enum | how the key is held: `os_keystore`, `kms`, `vault`, `custom`, `file_key` |
| `active`, `staged` | `A` / `B` / `null` | the serving slot and the verified-but-not-activated one |
| `generation` | integer | what `active` holds; anti-rollback compares against it |
| `root` | key-set / `null` | the last accepted root document |
| `forcedDowngrade` | boolean, optional | a local `rollback --force` stamped on evidence |
| `heldBackBelow` | integer, optional | a local rollback stepped down from this generation; sync holds it (and older) back until the control plane moves past it |
| `applyPolicyPin` | object, optional | S4: `{ value, source: manifest \| operator, generation, setAt }` — the apply policy this host holds |
| `updatedAt` | timestamp | the last write |

Format 1 (0.2.0–0.2.5) is format 2 without `writer` (and, in practice,
without the pin). Format 1 files are read by every current reader and
rewritten as format 2 on their first write.

## Format 3

Format 2 plus one required member:

| Field | Type | Meaning |
|---|---|---|
| `version` | `3` | the format |
| `refusedDisables` | `{ manifest, recordedAt }` | the newest generation this host verified and has not activated (refused, held back, a payload missing, or staged and waiting for its unlock) whose `disable` directives stand on top of the active release. `manifest` is the manifest **as signed** (`manifest.schema.json`), never rewritten |

The record exists so a restart during an outage keeps a Freeze a refused or
held-back generation carried (AIR-2610); a staged slot's own directives are
taken again at start whether or not a record exists. Its rules:

- **Re-verified at start.** Before its disables apply again, the manifest's
  envelope is verified against the trusted root (signature, scope, a
  generation not below the stored one; a lapsed root does not drop it, as a
  stored slot is not dropped). A record that fails is dropped, the reason
  logged (`refused_disables_rejected`), and the release in hand keeps
  serving. Someone with write access to `store.json` can therefore remove a
  kept disable, as they can remove the store, but cannot forge, widen or
  move one.
- **Disables only.** Only its `disable` directives apply, on top of the
  held release's own (the staged one above the active one, else the active
  one), as for a manifest refused for a capability. A record at or below a
  staged generation is superseded too. Never a
  lift: a lift waits until its release is staged (`trust-chain.md` › The
  apply policy is the customer's, rule 6).
- **Superseded, then cleared.** An active release at or above its
  generation clears it; a newer verified manifest replaces it, or clears it
  when it carries no disable; an older one changes nothing.

## Vectors

`sdk-typescript/test/storeFormat.test.ts` and
`sdk-python/tests/test_store_format.py` open the protocol's three examples
and a format-4 file: format 1 opens unchanged and migrates on first write
to format 2 with the writer named; format 2 opens as written; a fresh store
is written at format 2; format 3 opens as written, keeps its format while
the record is held, and is written as format 2 once it clears; format 4 is
refused with `store_newer` naming the writer (and "an unknown writer" for a
hand-edited file), and the runtime's start says the same.
`sdk-typescript/test/refusedDisables.test.ts`,
`sdk-python/tests/test_refused_disables.py` and
`cli/test/storeFormat3.test.ts` cover the record end to end: a restart
keeps a disable, a tampered or foreign record is rejected at start with the
reason logged, and the CLI reads and keeps a format-3 store. The
conformance run validates the three examples against `store.schema.json`
and refuses a format-4 file, a format-2 file without its writer, a
format-2 file carrying the record, a format-3 file without it, a record
whose manifest is unsigned, and a file with a free-form member.
