/**
 * The TypeScript side of the `no-stranding` section (AIR-2002): `serveAfter` runs one case of
 * protocol/vectors/no-stranding.json on a real agent. A fake control plane seals the release the host verifies, then
 * the case's events happen to it — the API key revoked, the service refusing or gone, a payload it no longer stores,
 * a release at a protocol major or with a capability this SDK does not speak, a later or earlier minor, the root
 * rotated, the lease lapsing, a restart — and the answer says what the host serves afterwards and what its healthz
 * reports. Nothing AirPrompter does may make a host that verified a release stop serving it.
 *
 * The SDK comes in as a parameter, so the same driver runs the built dist (agent-sdk.mjs), the source
 * (sdk-typescript/test/noStranding.test.ts) and an earlier published SDK against this one's control plane
 * (sdk-typescript/test/noStrandingAcrossVersions.test.ts).
 *
 * @example
 * ```js
 * import { noStrandingOps } from "./no-stranding.mjs";
 * const { serveAfter } = noStrandingOps({ agent: sdk, plane: testing, core });
 * const answer = await serveAfter({ slot: "support.reply", verified: { text: "Reply" }, events: [{ kind: "control_plane", status: 503, failures: 3 }] });
 * // { started: true, renders: true, placement: "approved", text: "Reply", generation: 1, healthz: "degraded", healthzReasons: ["sync_failing"], … }
 * ```
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCOPE = { organizationId: "org_ns", agentId: "agt_no_stranding", target: "prod" };
const ROOT_URL = "https://edge.test/roots/prod/root.json";

/** A response the SDK's `fetch` port takes. */
function respond(status, body = "") {
  const bytes = Buffer.from(body, "utf8");
  return { status, headers: { get: () => null }, arrayBuffer: async () => new Uint8Array(bytes).buffer, text: async () => body };
}

/**
 * The driver over one SDK. `agent` names `AirPrompterAgent`; `plane` the testing kit (`FakeControlPlane`, `newKey`,
 * `rootDocument`); `core` the signing primitives (`publicJwkOf`, `keyThumbprint`, `signBytes`, `canonicalBytes`).
 * `restartAgent`, when given, is the `AirPrompterAgent` a `restart` event starts (another SDK version on the same store).
 */
export function noStrandingOps({ agent, plane: kit, core, restartAgent = null }) {
  async function serveAfter({ slot, verified, events }) {
    const work = mkdtempSync(join(tmpdir(), "ap-no-stranding-"));
    const plane = new kit.FakeControlPlane(SCOPE);
    // The agent's clock starts at the wall's (the fake seals `issuedAt` from the wall) and moves only by the case's events.
    const clock = { ms: Date.now() };
    plane.now = () => clock.ms;
    // What the service does now: answers, refuses (a status), or is gone (`timeout`); and whether this host's key still works.
    let outage = null;
    let revoked = false;
    let rootDocument = plane.root;
    let rootKey = plane.rootKey;
    let signer = plane.signingKey;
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
    const start = (AgentClass) =>
      AgentClass.start({ ...SCOPE, apiKey: plane.apiKey, baseUrl: "https://api.test", stateDir: work, root: { pinned: core.publicJwkOf(plane.rootKey) }, sync: { mode: "on_invoke", rootUrl: ROOT_URL }, fetch, now: () => clock.ms, random: () => 0.5, telemetry: { upload: false }, logger: () => {} });
    const passes = async (ap, n) => {
      for (let i = 0; i < n; i += 1) await ap.syncNow();
    };

    let ap = null;
    try {
      // A cold start (`verified: null`): the events are in force from the first request, the start's own pass included.
      if (verified) promote(verified.text, { leaseSeconds: verified.leaseSeconds ?? 3600 });
      else for (const event of events) apply(event);
      try {
        ap = await start(agent.AirPrompterAgent);
      } catch (error) {
        return { started: false, renders: false, placement: "passthrough", reason: error?.code ?? "start_failed", generation: 0, healthz: "degraded", healthzReasons: [], refusal: null, rootRefusal: null };
      }
      for (const event of events) {
        if (event.kind === "restart") {
          await ap.stop();
          ap = null;
          ap = await start((restartAgent ?? agent).AirPrompterAgent);
          await passes(ap, event.failures ?? 0);
          continue;
        }
        if (verified) apply(event);
        if (event.kind !== "lease_lapsed" && event.kind !== "recovered") await passes(ap, event.failures ?? 1);
      }
      return await answer(ap, slot);
    } finally {
      if (ap) await ap.stop();
      rmSync(work, { recursive: true, force: true });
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
          // A ceremony: root version + 1 lists a new signing key (and, unless `retireOldKey`, the old one beside it),
          // signed by the root key the host trusts. With `newRootKey` the root key itself moves too (R4).
          const next = kit.newKey();
          const nextRoot = event.newRootKey ? kit.newKey() : rootKey;
          const document = kit.rootDocument({ rootKey: nextRoot, signingKeys: event.retireOldKey ? [next] : [signer, next], environment: "prod", version: rootDocument.signed.version + 1 });
          // A moved root key signs with the old key (which authorizes it) and the new one (which the next document needs).
          rootDocument = nextRoot === rootKey ? document : { signed: document.signed, signatures: [{ keyId: core.keyThumbprint(rootKey), alg: "ES256", sig: core.signBytes(core.canonicalBytes(document.signed), rootKey) }, ...document.signatures] };
          rootKey = nextRoot;
          signer = next;
          return;
        }
        case "root_untrusted": {
          // A root document the host cannot follow (not signed by a key it trusts), and releases signed under it.
          const strangerRoot = kit.newKey();
          const next = kit.newKey();
          rootDocument = kit.rootDocument({ rootKey: strangerRoot, signingKeys: [next], environment: "prod", version: rootDocument.signed.version + 1 });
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
