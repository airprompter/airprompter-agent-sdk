/**
 * Version spellings and order, for both ecosystems: npm's `1.0.0-rc.8` and PEP 440's `1.0.0rc8` (also `RC8`, `.rc8`,
 * `-rc8`, `rc.8`) are one version. `compareVersions` orders them (a pre-release before its release); anything this
 * cannot read is `undefined`, never a guess. Pure.
 *
 * @example
 * ```ts
 * import { compareVersions, normalizeVersion } from "./versions.js";
 *
 * normalizeVersion("1.0.0RC8"); // "1.0.0-rc.8"
 * compareVersions("1.0.0-rc.7", "1.0.0rc8"); // -1
 * ```
 */

const PRE_RANK: Record<string, number> = { alpha: 0, a: 0, beta: 1, b: 1, rc: 2, c: 2 };

interface Parsed {
  release: [number, number, number];
  pre?: { kind: "alpha" | "beta" | "rc"; n: number };
}

/** Reads `1.2.3`, `1.2.3-rc.4`, `1.2.3rc4`, `1.2.3.rc4`, `1.2.3-RC4`, `v1.2.3`; anything else is undefined. */
export function parseVersion(text: string): Parsed | undefined {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-.]?(alpha|beta|rc|a|b|c)[-.]?(\d+))?$/i.exec(text.trim());
  if (!match) return undefined;
  const release: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  if (!match[4]) return { release };
  const kind = match[4].toLowerCase();
  const name = PRE_RANK[kind] === 0 ? "alpha" : PRE_RANK[kind] === 1 ? "beta" : "rc";
  return { release, pre: { kind: name, n: Number(match[5]) } };
}

/** npm's spelling of a version (`1.0.0-rc.8`), or undefined when it cannot be read. */
export function normalizeVersion(text: string): string | undefined {
  const v = parseVersion(text);
  if (!v) return undefined;
  return `${v.release.join(".")}${v.pre ? `-${v.pre.kind}.${v.pre.n}` : ""}`;
}

/** PEP 440's spelling (`1.0.0rc8`). */
export function pep440(text: string): string | undefined {
  const v = parseVersion(text);
  if (!v) return undefined;
  return `${v.release.join(".")}${v.pre ? `${v.pre.kind === "alpha" ? "a" : v.pre.kind === "beta" ? "b" : "rc"}${v.pre.n}` : ""}`;
}

/** -1, 0 or 1; undefined when either side cannot be read. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | undefined {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return undefined;
  for (let i = 0; i < 3; i += 1) if (x.release[i] !== y.release[i]) return x.release[i]! < y.release[i]! ? -1 : 1;
  if (!x.pre && !y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  const rank = PRE_RANK[x.pre.kind]! - PRE_RANK[y.pre.kind]!;
  if (rank !== 0) return rank < 0 ? -1 : 1;
  return x.pre.n === y.pre.n ? 0 : x.pre.n < y.pre.n ? -1 : 1;
}

/** Whether a version is on the 1.0.0 release-candidate line (`1.0.0-rc.8`, `1.0.0rc8`), which 0.x renumbers. */
export const isRcLine = (text: string): boolean => {
  const v = parseVersion(text);
  return !!v && v.release.join(".") === "1.0.0" && v.pre !== undefined;
};

/**
 * The AirPrompter SDK's own order: `compareVersions`, except that every `1.0.0` candidate sorts below every other
 * version, 0.x included (the candidates came first and were renumbered to 0.x). Use it only for AirPrompter SDK
 * versions; third-party floors use `compareVersions`.
 */
export function compareSdkVersions(a: string, b: string): -1 | 0 | 1 | undefined {
  if (!parseVersion(a) || !parseVersion(b)) return undefined;
  const x = isRcLine(a);
  const y = isRcLine(b);
  if (x !== y) return x ? -1 : 1;
  return compareVersions(a, b);
}

/** Whether `text` is a valid semver an npm package could carry (what may be named in a `npx …@version` line). */
export const isSemver = (text: string): boolean => /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(text);
