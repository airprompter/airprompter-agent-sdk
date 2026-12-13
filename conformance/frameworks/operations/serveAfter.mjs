// Section `no-stranding` (AIR-2002): every case of protocol/vectors/no-stranding.json through the adapter's
// `serveAfter`. A host that verified a release keeps serving it whatever AirPrompter does — its key revoked, the
// service refusing or gone, a payload no longer stored, another protocol line or a capability it does not speak, a later
// or earlier patch, a root rotation, a lapsed lease, a restart through any of these, a new host from the fleet's copy
// (a datastore row or a vendored bundle, AIR-2673) — and a host with nothing verified starts and passes through. The SDK runs a real agent against its own fake control plane; the harness
// judges only what the agent serves afterwards and what its healthz says.
//
//   $ node harness.mjs --adapter adapters/agent-sdk.mjs --only no-stranding
//   $ node harness.mjs --adapter-command "python ../examples/conformance-adapter/python/adapter.py" --only no-stranding

import { join } from "node:path";

export default {
  section: "no-stranding",
  operations: ["serveAfter"],
  slow: ["serveAfter"],
  async run({ adapter, ok, fail, helpers }) {
    const { sameJson, short, readJson } = helpers;
    const file = readJson(join(helpers.PROTOCOL_DIR, "vectors", "no-stranding.json"));
    for (const c of file.cases) {
      const label = `no-stranding: ${c.name}`;
      const answer = await adapter.call("serveAfter", { slot: file.slot, verified: c.verified, events: c.events });
      if (answer.error) {
        fail(label, `serveAfter refused: ${answer.error.reason} ${answer.error.message ?? ""}`.trim());
        continue;
      }
      // An open case is one the SDKs do not meet yet (its `open` says why): passed while still missed, failed once met.
      if (c.open) {
        // Still missed only in the recorded way: the host started and healthz answered, never a refused start or a 503.
        if (answer.result.started !== true || !["ok", "degraded"].includes(answer.result.healthz)) fail(label, `an open case failed another way: ${short(answer.result)}`);
        else if (sameJson(answer.result, c.expected)) fail(label, "this SDK now gives the expected answer: remove `open` from the case in protocol/tools/gen_no_stranding_vectors.mjs");
        else ok(`${label} (open, still missed: ${c.open.split(":")[0]})`);
        continue;
      }
      // The guarantee before the details: a host that verified a release renders it, and nothing is ever refused by healthz.
      // A new host from a forged fleet copy verified nothing; past D39's grace (`pastGrace`) a host stops serving by design.
      const forged = c.events.some((e) => String(e.kind).startsWith("fleet_copy_"));
      if (c.verified && !forged && !c.pastGrace && answer.result.renders !== true) fail(label, `a host that verified a release stopped serving it: ${short(answer.result)}`);
      else if (sameJson(answer.result, c.expected)) ok(label);
      else fail(label, `got ${short(answer.result)}, expected ${short(c.expected)}`);
    }
  },
};
