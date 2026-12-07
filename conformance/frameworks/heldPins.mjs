/**
 * @fileoverview The integrations held back while they pin an SDK of the retired 4.x numbering (the beta renumber).
 *
 * An integration (Zapier, n8n) runs on the SDK its own package pins from npm, never on this repository's build. At the
 * renumber they pin `1.0.0-rc.6`, which reads only the retired 4.x numbering and refuses every 0.4 release this
 * repository seals, until SDK 0.4.8 is published and the pin is bumped. While an integration's pin is exactly the
 * string listed here, the conformance harness and Zapier's tests hold its checks (reported "held", never passed or
 * failed), and its publish steps refuse. The bump (the integration's package pin, and its fixtures'
 * `packages["@airprompter/agent-sdk"]`, which `conformance/test/frameworks.test.mjs` holds to the pin) ends the hold.
 * The hold expires: once this repository's SDK is past 0.4.8, a pin still held is a failure.
 *
 *   import { heldPin } from "./heldPins.mjs";
 *   const held = heldPin("zapier"); // null, or "held: zapier pins SDK 1.0.0-rc.6 …"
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

/** framework → the exact SDK pin that is held. Remove an entry when its integration is bumped. */
export const HELD_PINS = Object.freeze({ zapier: "1.0.0-rc.6", n8n: "1.0.0-rc.6" });
/**
 * The only SDK release of this repository a hold may stand on (the first release of the line the integrations have not
 * reached yet), compared without a prerelease part, so its candidates (0.7.0-rc.N for 0.7.0) hold too.
 */
export const HELD_UNTIL_SDK = "0.4.8";

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/**
 * The hold on `framework`'s integration, as one line naming why, or null when its pin is not the held one. Throws once
 * this repository's SDK is past `HELD_UNTIL_SDK` while the pin is still held: the bump is overdue.
 */
export function heldPin(framework, { root = repo } = {}) {
  if (!Object.hasOwn(HELD_PINS, framework)) return null;
  const held = HELD_PINS[framework];
  const pin = readJson(join(root, "integrations", framework, "package.json")).dependencies?.["@airprompter/agent-sdk"];
  if (pin !== held) return null;
  const sdk = readJson(join(root, "sdk-typescript", "packages", "sdk", "package.json")).version;
  if (sdk.split(/[-+]/)[0] !== HELD_UNTIL_SDK) throw new Error(`${framework} still pins SDK ${held} while this repository is SDK ${sdk}: bump integrations/${framework} to the current release and remove it from HELD_PINS (conformance/frameworks/heldPins.mjs)`);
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
