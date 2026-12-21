/**
 * @fileoverview The integrations held back while they pin an SDK of an older protocol line than this repository's.
 *
 * An integration (Zapier, n8n) runs on the SDK its own package pins from npm, never on this repository's build. When
 * this repository opens a new line (0.7, say), an integration still pinned to the old line refuses every release sealed
 * here until the new line's first SDK is published and the pin is bumped. While an integration's pin is exactly the
 * string listed in `HELD_PINS`, the conformance harness and Zapier's tests hold its checks (reported "held", never
 * passed or failed), and its publish steps refuse. The bump (the integration's package pin, and its fixtures'
 * `packages["@airprompter/agent-sdk"]`, which `conformance/test/frameworks.test.mjs` holds to the pin) ends the hold.
 * The hold expires: once this repository's SDK is past `HELD_UNTIL_SDK`, a pin still held is a failure.
 *
 * History: at the beta renumber both integrations pinned `1.0.0-rc.6` (the retired 4.x numbering) and were held until
 * SDK 0.4.8 was published; both pin the current line now, so nothing is held. CONTRIBUTING.md › Opening a new line says when to
 * list one again.
 *
 *   import { heldPin } from "./heldPins.mjs";
 *   const held = heldPin("zapier"); // null, or "held: zapier pins SDK <pin> …"
 *
 *   $ node conformance/frameworks/heldPins.mjs --refuse n8n   # exit 1 while n8n is held (release.yml, Zapier's push)
 *
 * `--refuse` also refuses an integration whose installed SDK speaks another protocol line than `protocol/VERSION`, listed
 * here or not (a bump to another release of the retired numbering, say).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");

/** The line of a protocol version: `major.minor` while the major is 0, else the major; null for a non-version. */
const lineOf = (version) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? "").trim());
  return m ? (m[1] === "0" ? `0.${m[2]}` : m[1]) : null;
};

/** Why an integration's installed SDK cannot read this repository's protocol, or null (nothing installed reads as null). */
export function installedLineMismatch(framework, { root = repo } = {}) {
  const dir = join(root, "integrations", framework, "node_modules", "@airprompter", "agent-sdk");
  const constant = ["esm", "cjs"].map((flavour) => join(dir, "dist", flavour, "core", "protocol", "version.js")).find(existsSync);
  if (!constant) return null;
  const speaks = /PROTOCOL_VERSION = "([^"]+)"/.exec(readFileSync(constant, "utf8"))?.[1];
  const current = readFileSync(join(root, "protocol", "VERSION"), "utf8").trim();
  return lineOf(speaks) === lineOf(current) ? null : `${framework}: its installed SDK speaks protocol ${speaks ?? "(unknown)"}, not this repository's line ${lineOf(current)}`;
}

/**
 * framework → the exact SDK pin that is held. Remove an entry when its integration is bumped. Empty while every
 * integration pins the current line (zapier and n8n left it when they moved from 1.0.0-rc.6 to 0.4.8).
 */
export const HELD_PINS = Object.freeze({});
/**
 * The only SDK release of this repository a hold may stand on (the first release of the line the integrations have not
 * reached yet), compared without a prerelease part, so its candidates (0.7.0-rc.N for 0.7.0) hold too. It names the
 * last hold's release while `HELD_PINS` is empty; set it with the next entry.
 */
export const HELD_UNTIL_SDK = "0.4.8";

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/**
 * The hold on `framework`'s integration, as one line naming why, or null when its pin is not the held one. Throws once
 * this repository's SDK is past `HELD_UNTIL_SDK` while the pin is still held: the bump is overdue. `pins` and `until`
 * default to `HELD_PINS` and `HELD_UNTIL_SDK`; a test passes its own so the mechanism is checked while nothing is held.
 */
export function heldPin(framework, { root = repo, pins = HELD_PINS, until = HELD_UNTIL_SDK } = {}) {
  if (!Object.hasOwn(pins, framework)) return null;
  const held = pins[framework];
  const pin = readJson(join(root, "integrations", framework, "package.json")).dependencies?.["@airprompter/agent-sdk"];
  if (pin !== held) return null;
  const sdk = readJson(join(root, "sdk-typescript", "packages", "sdk", "package.json")).version;
  if (sdk.split(/[-+]/)[0] !== until) throw new Error(`${framework} still pins SDK ${held} while this repository is SDK ${sdk}: bump integrations/${framework} to the current release and remove it from HELD_PINS (conformance/frameworks/heldPins.mjs)`);
  return `held: ${framework} pins SDK ${held} (an older line), until it is bumped to the current release after publish`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [flag, framework] = process.argv.slice(2);
  if (flag !== "--refuse" || !framework) {
    console.error("usage: heldPins.mjs --refuse <framework>");
    process.exit(2);
  }
  try {
    const held = heldPin(framework) ?? installedLineMismatch(framework);
    if (held) {
      console.error(`${held}: not published while held`);
      process.exit(1);
    }
    console.log(`${framework}: not held`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
