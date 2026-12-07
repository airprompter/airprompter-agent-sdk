// The burned-number rule tag-release.yml applies (scripts/burned-tags.mjs), tag by tag.
//
//   $ node --test scripts/burned-tags.test.mjs

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { burnedTag } from "./burned-tags.mjs";

test("n8n and conformance keep their own versions; the SDK, the CLI and the protocol refuse their burned numbers", () => {
  for (const tag of ["n8n/v0.1.1", "n8n/v0.2.0", "conformance/v0.2.0", "sdk-python/v0.4.9", "protocol/v0.4.9", "sdk-typescript/v0.7.0-rc.1", "protocol/v0.4.8", "sdk-typescript/v0.4.8", "cli/v0.4.8", "sdk-typescript/v1.0.0"]) {
    assert.equal(burnedTag(tag), null, tag);
  }
  for (const tag of ["sdk-typescript/v0.6.1", "sdk-python/v0.5.0", "cli/v0.4.1", "sdk-typescript/v0.3.0", "protocol/v0.4.7", "protocol/v0.3.5", "protocol/v0.5.0", "protocol/v0.6.2"]) {
    assert.ok(burnedTag(tag), tag);
  }
});

test("a guarded tag the rule cannot read is refused, never waved through; an unguarded one is not its business", () => {
  for (const tag of ["sdk-python/v0.5.0rc1", "sdk-typescript/v0.7.0+build.1", "cli/v0.7", "protocol/v0.4.08", "sdk-typescript/v0.7.0-rc.1-evil"]) assert.match(burnedTag(tag), /not a version this rule can read/, tag);
  for (const tag of ["n8n/v0.2.0rc1", "conformance/vnext"]) assert.equal(burnedTag(tag), null, tag);
});

test("the script exits 1 on a burned tag, naming it, and 0 otherwise", () => {
  const script = fileURLToPath(new URL("./burned-tags.mjs", import.meta.url));
  const refused = spawnSync(process.execPath, [script, "n8n/v0.2.0", "cli/v0.6.0"], { encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /cli\/v0\.6\.0: 0\.5 and 0\.6 are spent/);
  assert.doesNotMatch(refused.stdout, /n8n/);
  assert.equal(spawnSync(process.execPath, [script, "sdk-typescript/v0.4.9", "conformance/v0.2.0"]).status, 0);
});
