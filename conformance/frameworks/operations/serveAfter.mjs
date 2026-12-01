// Section `no-stranding` (AIR-2002): every case of protocol/vectors/no-stranding.json through the adapter's
// `serveAfter`. A host that verified a release keeps serving it whatever AirPrompter does — its key revoked, the
// service refusing or gone, a payload no longer stored, a protocol major or a capability it does not speak, a later
// or earlier minor, a root rotation, a lapsed lease, a restart through any of these — and a host with nothing
// verified starts and passes through. The SDK runs a real agent against its own fake control plane; the harness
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
      // The guarantee before the details: a host that verified a release renders it, and nothing is ever refused by healthz.
      if (c.verified && answer.result.renders !== true) fail(label, `a host that verified a release stopped serving it: ${short(answer.result)}`);
      else if (sameJson(answer.result, c.expected)) ok(label);
      else fail(label, `got ${short(answer.result)}, expected ${short(c.expected)}`);
    }
  },
};
