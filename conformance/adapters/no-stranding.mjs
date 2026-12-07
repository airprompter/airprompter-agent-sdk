/**
 * The TypeScript side of the `no-stranding` section (AIR-2002): `serveAfter` runs one case of
 * protocol/vectors/no-stranding.json on a real agent. A fake control plane seals the release the host verifies, then
 * the case's events happen to it — the API key revoked, the service refusing or gone, a payload it no longer stores,
 * a release at another protocol line or with a capability this SDK does not speak, a later or earlier patch, the root
 * rotated, the lease lapsing, a restart (on the same state directory, or a new host from the fleet's datastore or a
 * vendored bundle) — and the answer says what the host serves afterwards and what its healthz reports. Nothing
 * AirPrompter does may make a host that verified a release stop serving it.
 *
 * The SDK comes in as a parameter, so the same driver runs the built dist (agent-sdk.mjs), the source
 * (sdk-typescript/test/noStranding.test.ts) and an earlier published SDK against this one's control plane
 * (sdk-typescript/test/noStrandingAcrossVersions.test.ts).
 *
 * @example
 * ```js
 * import { noStrandingOps } from "./no-stranding.mjs";
 * const { serveAfter } = noStrandingOps({ agent: sdk, plane: testing, core, sync });
 * const answer = await serveAfter({ slot: "support.reply", verified: { text: "Reply" }, events: [{ kind: "control_plane", status: 503, failures: 3 }] });
 * // { started: true, renders: true, placement: "approved", text: "Reply", generation: 1, healthz: "degraded", healthzReasons: ["sync_failing"], … }
 * ```
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCOPE = { organizationId: "org_ns", agentId: "agt_no_stranding", target: "prod" };
const ROOT_URL = "https://edge.test/roots/prod/root.json";

/** Events that only move the clock, the service's state or the fleet's copy: no sync pass follows them. */
const CLOCK_ONLY = new Set(["lease_lapsed", "root_expired", "recovered", "fleet_copy_resigned", "fleet_copy_reissued", "fleet_copy_issued_at", "fleet_copy_backdated"]);

/**
 * `fleet_copy_issued_at`: the copy's own `issuedAt`, written looser than RFC 3339 (a date alone, a space, an extended
 * year, no offset) or wrapped in what a lenient reader would trim (a byte-order mark, U+0085, a leading space).
 */
const LOOSE = { date_only: (t) => t.slice(0, 10), space_separator: (t) => t.replace("T", " "), extended_year: (t) => `+00${t}`, no_offset: (t) => t.replace(/Z$/, ""), bom: (t) => `\ufeff${t}`, next_line: (t) => `${t}\u0085`, leading_space: (t) => ` ${t}` };

/** A response the SDK's `fetch` port takes. */
function respond(status, body = "") {
  const bytes = Buffer.from(body, "utf8");
  return { status, headers: { get: () => null }, arrayBuffer: async () => new Uint8Array(bytes).buffer, text: async () => body };
}

/**
 * The driver over one SDK. `agent` names `AirPrompterAgent`; `plane` the testing kit (`FakeControlPlane`, `newKey`,
 * `rootDocument`); `core` the signing primitives (`publicJwkOf`, `keyThumbprint`, `signBytes`, `canonicalBytes`) and
 * `createPlaintextBundle`; `sync` the `MemoryReleaseDatastore` a `restart` `from: "datastore"` reads (AIR-2673).
 * `restartAgent`, when given, is the `AirPrompterAgent` a `restart` event starts (another SDK version on the same store).
 */
export function noStrandingOps({ agent, plane: kit, core, sync, restartAgent = null }) {
  async function serveAfter({ slot, verified, events }) {
    const dirs = [mkdtempSync(join(tmpdir(), "ap-no-stranding-"))];
    const plane = new kit.FakeControlPlane(SCOPE);
    // The agent's clock starts at the wall's (the fake seals `issuedAt` from the wall) and moves only by the case's events.
    const clock = { ms: Date.now() };
    plane.now = () => clock.ms;
    // What the service does now: answers, refuses (a status), or is gone (`timeout`); and whether this host's key still works.
    let outage = null;
    let revoked = false;
    // Every root document expires a year after its ceremony on the case's clock, never on a fixed date.
    const rootExpires = () => new Date(clock.ms + 365 * 86_400_000).toISOString();
    let rootDocument = kit.rootDocument({ rootKey: plane.rootKey, signingKeys: [plane.signingKey], environment: "prod", expires: rootExpires() });
    let rootKey = plane.rootKey;
    let signer = plane.signingKey;
    // The fleet's copy of the release this host verified, taken when it was sealed: what a puller writes to the customer's
    // datastore, or a bundle committed beside the code. Its notAfter is two years on, past the root's own expiry.
    let fleetCopy = null;
    // The key that sealed that copy: a rotation may retire it, and a thief may still hold it (`fleet_copy_backdated`).
    let fleetSigner = null;
    const served = plane.fetch();
    const fetch = async (url, init) => {
      if (outage === "timeout") throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      if (outage !== null) return respond(outage, JSON.stringify({ error: "unavailable" }));
      const path = new URL(url).pathname;
      if (path.endsWith("/root.json")) return respond(200, JSON.stringify(rootDocument));
      if (revoked && path.startsWith("/v1/")) return respond(401, JSON.stringify({ error: "Unauthorized" }));
      return served(url, init);
    };
    const promote = (text, options = {}) => {
      const sealed = plane.slot({ tag: slot, text });
      if (options.dropPayload) plane.payloads.delete(sealed.contentHash);
      return plane.promote([sealed], { signWith: signer, ...(options.protocol ? { protocol: options.protocol } : {}), ...(options.requiredCapabilities ? { requiredCapabilities: options.requiredCapabilities } : {}), ...(options.leaseSeconds ? { leaseSeconds: options.leaseSeconds } : {}) });
    };
    const start = (AgentClass, from = null) =>
      AgentClass.start({ ...SCOPE, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: dirs.at(-1), root: { pinned: core.publicJwkOf(plane.rootKey) }, sync: { mode: "on_invoke", rootUrl: ROOT_URL }, fetch, now: () => clock.ms, random: () => 0.5, telemetry: { upload: false }, logger: () => {}, ...from });
    /** A new host on an empty disk, its release from the fleet's copy: a datastore row, or a vendored bundle. */
    const fromFleetCopy = async (from) => {
      dirs.push(mkdtempSync(join(tmpdir(), "ap-no-stranding-")));
      const bundle = core.createPlaintextBundle(fleetCopy);
      if (from === "vendored_bundle") return { vendoredBundle: { bundle } };
      const store = new sync.MemoryReleaseDatastore();
      const { manifest, createdAt, notAfter } = fleetCopy;
      await store.putRelease({ ...SCOPE, region: null }, { generation: manifest.payload.generation, releaseDigest: manifest.payload.releaseDigest, bundle: JSON.stringify(bundle), createdAt, notAfter, rollout: { applyPolicy: "auto", experiments: [], disabled: { agent: false, slots: [], arms: [] } } });
      return { datastore: { store } };
    };
    const passes = async (ap, n) => {
      for (let i = 0; i < n; i += 1) await ap.syncNow();
    };

    let ap = null;
    try {
      // A cold start (`verified: null`): the events are in force from the first request, the start's own pass included.
      if (verified) {
        promote(verified.text, { leaseSeconds: verified.leaseSeconds ?? 3600 });
        const manifest = plane.manifest;
        const payloads = [...plane.payloads].map(([contentHash, bytes]) => ({ contentHash, byteLength: bytes.length, bytes: Buffer.from(bytes).toString("base64url") }));
        fleetSigner = signer;
        fleetCopy = { createdAt: new Date(clock.ms).toISOString(), notAfter: new Date(clock.ms + 2 * 365 * 86_400_000).toISOString(), manifest, keySet: rootDocument, payloads };
      } else for (const event of events) apply(event);
      try {
        ap = await start(agent.AirPrompterAgent);
      } catch (error) {
        return { started: false, renders: false, placement: "passthrough", reason: error?.code ?? "start_failed", generation: 0, healthz: "degraded", healthzReasons: [], refusal: null, rootRefusal: null };
      }
      for (const event of events) {
        if (event.kind === "restart") {
          await ap.stop();
          ap = null;
          ap = await start((restartAgent ?? agent).AirPrompterAgent, event.from ? await fromFleetCopy(event.from) : null);
          await passes(ap, event.failures ?? 0);
          continue;
        }
        if (verified) apply(event);
        if (!CLOCK_ONLY.has(event.kind)) await passes(ap, event.failures ?? 1);
      }
      return await answer(ap, slot);
    } finally {
      if (ap) await ap.stop();
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }

    function apply(event) {
      switch (event.kind) {
        case "key_revoked":
          revoked = true;
          return;
        case "control_plane":
          outage = event.status;
          return;
        case "recovered":
          outage = null;
          revoked = false;
          return;
        case "lease_lapsed":
          clock.ms += event.seconds * 1000;
          return;
        case "root_expired":
          // The clock moves a day past the root document's own expiry (and with it every lease).
          clock.ms = Date.parse(rootDocument.signed.expires) + 86_400_000;
          return;
        case "payload_missing":
          promote(event.text, { dropPayload: true });
          return;
        case "next_manifest":
          promote(event.text);
          return;
        case "next_manifest_protocol":
          promote(event.text, { protocol: event.protocol });
          return;
        case "next_manifest_capability":
          promote(event.text, { requiredCapabilities: [event.capability] });
          return;
        case "root_rotated": {
          // A ceremony: root version + 1 lists a new signing key that signs from then on, signed by the root key the host
          // trusts. The old signing key stays beside it unless `retireOldKey`; with `notAfterSeconds` it stays with a
          // `notAfter` that many seconds from now, with `notBeforeSeconds` a `notBefore` that many seconds from now. With `newRootKey` the root key itself moves (R4): the old root key
          // signs to authorize the new one, and the new one signs as the next document will need.
          const next = kit.newKey();
          const nextRoot = event.newRootKey ? kit.newKey() : rootKey;
          const document = kit.rootDocument({ rootKey: nextRoot, signingKeys: event.retireOldKey ? [next] : [signer, next], environment: "prod", version: rootDocument.signed.version + 1, expires: rootExpires() });
          if (event.notAfterSeconds !== undefined) document.signed.keys[core.keyThumbprint(signer)].notAfter = new Date(clock.ms + event.notAfterSeconds * 1000).toISOString();
          if (event.notBeforeSeconds !== undefined) document.signed.keys[core.keyThumbprint(signer)].notBefore = new Date(clock.ms + event.notBeforeSeconds * 1000).toISOString();
          const signers = nextRoot === rootKey ? [rootKey] : [rootKey, nextRoot];
          rootDocument = { signed: document.signed, signatures: signers.map((key) => ({ keyId: core.keyThumbprint(key), alg: "ES256", sig: core.signBytes(core.canonicalBytes(document.signed), key) })) };
          rootKey = nextRoot;
          signer = next;
          return;
        }
        case "fleet_copy_resigned": {
          // The fleet's copy re-signed by a key its own root does not list: no host may take it, expired root or not.
          const stranger = kit.newKey();
          const { payload } = fleetCopy.manifest;
          fleetCopy = { ...fleetCopy, manifest: { ...fleetCopy.manifest, payload, signatures: [{ keyId: core.keyThumbprint(stranger), alg: "ES256", sig: core.signBytes(core.canonicalBytes(payload), stranger) }] } };
          return;
        }
        case "fleet_copy_reissued": {
          // The fleet's copy issued now, after its root expired, by a key that root lists: a new release, not the one in hand.
          const payload = { ...fleetCopy.manifest.payload, issuedAt: new Date(clock.ms).toISOString() };
          fleetCopy = { ...fleetCopy, manifest: { ...fleetCopy.manifest, payload, signatures: [{ keyId: core.keyThumbprint(signer), alg: "ES256", sig: core.signBytes(core.canonicalBytes(payload), signer) }] } };
          return;
        }
        case "fleet_copy_issued_at": {
          // The fleet's copy with its own issuedAt written loosely, re-signed by the key that sealed it.
          const payload = { ...fleetCopy.manifest.payload, issuedAt: LOOSE[event.form](fleetCopy.manifest.payload.issuedAt) };
          fleetCopy = { ...fleetCopy, manifest: { ...fleetCopy.manifest, payload, signatures: [{ keyId: core.keyThumbprint(fleetSigner), alg: "ES256", sig: core.signBytes(core.canonicalBytes(payload), fleetSigner) }] } };
          return;
        }
        case "fleet_copy_backdated": {
          // The key that sealed the copy, retired since, re-signs it with issuedAt an hour before its own root's expiry.
          const payload = { ...fleetCopy.manifest.payload, issuedAt: new Date(Date.parse(fleetCopy.keySet.signed.expires) - 3_600_000).toISOString() };
          fleetCopy = { ...fleetCopy, manifest: { ...fleetCopy.manifest, payload, signatures: [{ keyId: core.keyThumbprint(fleetSigner), alg: "ES256", sig: core.signBytes(core.canonicalBytes(payload), fleetSigner) }] } };
          return;
        }
        case "root_untrusted": {
          // A root document the host cannot follow (not signed by a key it trusts), and releases signed under it.
          const strangerRoot = kit.newKey();
          const next = kit.newKey();
          rootDocument = kit.rootDocument({ rootKey: strangerRoot, signingKeys: [next], environment: "prod", version: rootDocument.signed.version + 1, expires: rootExpires() });
          signer = next;
          return;
        }
        default:
          throw Object.assign(new Error(`unknown event ${event.kind}`), { reason: "unsupported" });
      }
    }
  }

  return { serveAfter };
}

/** What the host serves now: the placement a run gets, the release behind it, and healthz in its own words. */
async function answer(ap, slot) {
  const run = ap.openRun({});
  let placed;
  try {
    placed = await run.place(slot);
  } finally {
    run.end();
  }
  const status = ap.status();
  const health = ap.healthz();
  return {
    started: true,
    renders: placed.kind === "approved",
    placement: placed.kind,
    ...(placed.kind === "approved" ? { text: placed.instructions } : { reason: placed.reason }),
    generation: status.generation,
    healthz: health.status,
    healthzReasons: health.reasons,
    refusal: status.lastRefusal,
    rootRefusal: status.rootRefusal?.reason ?? null,
  };
}
