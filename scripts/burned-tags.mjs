#!/usr/bin/env node
/**
 * @fileoverview Refuses a release tag whose number is burned by the beta renumber (CONTRIBUTING.md › Releasing).
 *
 * The SDK (`sdk-typescript/`, `sdk-python/`) and the CLI (`cli/`) published 0.5.0 and 0.6.0 and 0.4.1 and older before
 * the 0.4 line, so 0.5.x, 0.6.x and anything at or below 0.4.1 are refused there; the next breaking line is 0.7. The
 * protocol's 0.4.0 through 0.4.7 are its renumbered 4.Y.0 history, so `protocol/` refuses anything at or below 0.4.7,
 * and, sharing the 0.MINOR line with the SDK, 0.5.x and 0.6.x too. A guarded tag it cannot read (a PEP 440 `0.5.0rc1`,
 * `+build` metadata) is refused.
 * `n8n/` and `conformance/` keep versions of their own and are never refused here. tag-release.yml runs it before it
 * pushes a tag. Plain Node, no dependencies:
 *
 *   $ node scripts/burned-tags.mjs sdk-typescript/v0.4.9 protocol/v0.4.9   # exit 1, naming each burned tag
 */

import { fileURLToPath } from "node:url";

const SDK_PREFIXES = new Set(["sdk-typescript", "sdk-python", "cli"]);
/** The prefixes this rule guards; any other (`n8n`, `conformance`) is never refused here. */
const GUARDED = new Set([...SDK_PREFIXES, "protocol"]);

/** Why `tag` is burned, or null when it may be pushed. A guarded tag this rule cannot read is refused, never waved through. */
export function burnedTag(tag) {
  const prefix = /^([a-z-]+)\//.exec(tag)?.[1];
  if (!prefix || !GUARDED.has(prefix)) return null;
  // The npm form only: `X.Y.Z` or `X.Y.Z-label.N`. A PEP 440 prerelease (`0.5.0rc1`) or build metadata (`+build`) is not read.
  const m = /^[a-z-]+\/v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:alpha|beta|rc)\.(0|[1-9][0-9]*))?$/.exec(tag);
  if (!m) return `${tag}: not a version this rule can read (X.Y.Z or X.Y.Z-rc.N); refused rather than let through`;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (major !== 0) return null;
  // The SDK and the protocol share the 0.MINOR line: 0.5 and 0.6 are spent for both.
  if (minor === 5 || minor === 6) return `${tag}: 0.5 and 0.6 are spent (the SDK published 0.5.0 and 0.6.0); the next free line is 0.7`;
  if (SDK_PREFIXES.has(prefix) && (minor < 4 || (minor === 4 && patch <= 1))) return `${tag}: 0.4.1 and older predate the 0.4 line (published in 2026); use 0.4.9 or later, or 0.7 for a breaking change`;
  if (prefix === "protocol" && (minor < 4 || (minor === 4 && patch <= 7))) return `${tag}: protocol 0.4.7 and older are the renumbered 4.Y.0 history; tag 0.4.8 or later`;
  return null;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const burned = process.argv.slice(2).map(burnedTag).filter(Boolean);
  for (const line of burned) console.log(`::error::${line}`);
  process.exit(burned.length ? 1 : 0);
}
