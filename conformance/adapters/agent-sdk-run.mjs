// The TypeScript SDK's answers to the framework sections (AIR-2233):
// `sessionScenario` runs a run-session vector on a real offline agent (memory
// sink, fake clock, the harness's sealed bundle through `applyBundle`), and
// `driveRun` starts the same agent and hands it to the framework's driver in
// ../frameworks/drivers/, which builds the framework as a developer would.
// Everything is loaded from the built dist, as agent-sdk.mjs is. A no-code step's driver (AIR-2559) also gets
// `host.airprompter()`, the service its Steps client pulls from and reports to; an integration's driver loads from
// the integration's own folder, on the SDK version it pins (`loaderFor(home)`).
//
//   import { runOps } from "./agent-sdk-run.mjs";
//   export const ops = { ...protocolOps, ...runOps };   // sessionScenario, unavailableReasons, driveRun
//   const answer = await runOps.sessionScenario(script);

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const sdkRoot = join(here, "..", "..", "sdk-typescript");
const driversDir = join(here, "..", "frameworks", "drivers");

// ---------------------------------------------------------------------------
// `load`: what a driver imports, resolved as a developer's project would resolve it. The SDK's own package from
// this repository's build; everything else from sdk-typescript/node_modules, where the SDK's dist resolves the same
// names (the weekly job installs the latest framework versions there), so the driver and the adapter share one
// module instance of each. ESM conditions throughout.

const nodeModules = join(sdkRoot, "node_modules");
const repoRoot = join(here, "..", "..");

/**
 * Where a package resolves. By default the SDK's own package from this repository's build and everything else from
 * sdk-typescript/node_modules. With `home` (an integration's folder, run.mjs FRAMEWORK_HOMES), the integration's own
 * package is that folder and everything else, the SDK included, resolves from its node_modules: the version the
 * integration pins, never this repository's build.
 */
function packageDir(name, home = null) {
  if (home) {
    const homeDir = join(repoRoot, home);
    if (name === JSON.parse(readFileSync(join(homeDir, "package.json"), "utf8")).name) return homeDir;
    const dir = join(homeDir, "node_modules", ...name.split("/"));
    if (existsSync(join(dir, "package.json"))) return dir;
    throw new Error(`${name} is not installed in ${join(home, "node_modules")} (npm ci there)`);
  }
  if (name === "@airprompter/agent-sdk") return join(sdkRoot, "packages", "sdk");
  const dir = join(nodeModules, ...name.split("/"));
  if (existsSync(join(dir, "package.json"))) return dir;
  throw new Error(`${name} is not installed in ${nodeModules}`);
}

function pickTarget(target) {
  if (typeof target === "string") return target;
  if (Array.isArray(target)) return target.map(pickTarget).find(Boolean) ?? null;
  if (target && typeof target === "object") {
    for (const condition of ["node", "import", "default"]) if (condition in target) {
      const found = pickTarget(target[condition]);
      if (found) return found;
    }
  }
  return null;
}

const nameOf = (specifier) => (specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]);

/** Resolve a bare specifier to a file URL by the package's `exports` (ESM conditions), else its `module` / `main`. */
export function resolveSpecifier(specifier, home = null) {
  if (specifier.startsWith("node:")) return specifier;
  const name = nameOf(specifier);
  const subpath = `.${specifier.slice(name.length)}`;
  const dir = packageDir(name, home);
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  let file = null;
  if (manifest.exports) {
    const exportsMap = typeof manifest.exports === "string" || Object.keys(manifest.exports).every((k) => !k.startsWith(".")) ? { ".": manifest.exports } : manifest.exports;
    file = pickTarget(exportsMap[subpath]);
  } else if (subpath === ".") file = manifest.module ?? manifest.main ?? "index.js";
  else file = subpath;
  if (!file) throw new Error(`${specifier}: ${name} exports no ${subpath}`);
  if (home && !existsSync(join(dir, file))) throw new Error(`${specifier}: ${join(home, file)} is not built (npx tsc -p tsconfig.json in ${home})`);
  return pathToFileURL(join(dir, file)).href;
}

/**
 * An integration's own package, loaded as its platform loads it. An n8n community package names no entry: n8n loads
 * each file its `n8n` manifest lists (`n8n.nodes`, `n8n.credentials`), so this answers every class those files
 * export, by name. Anything else loads by its entry, as a bare import would.
 */
async function importOf(specifier, home = null) {
  if (home && specifier === nameOf(specifier)) {
    const dir = packageDir(specifier, home);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (manifest.n8n && !manifest.main && !manifest.exports) {
      const loaded = {};
      for (const file of [...(manifest.n8n.nodes ?? []), ...(manifest.n8n.credentials ?? [])]) {
        if (!existsSync(join(dir, file))) throw new Error(`${specifier}: ${join(home, file)} is not built (npx tsc -p tsconfig.json in ${home})`);
        Object.assign(loaded, await import(pathToFileURL(join(dir, file)).href));
      }
      return loaded;
    }
  }
  return import(resolveSpecifier(specifier, home));
}

/**
 * What a developer's code imports from this SDK: its root and a framework's subpath, never the contract or a part;
 * and the Zapier app's own package (an integration's driver loads the integration it proves).
 */
export const DRIVER_SDK_SPECIFIER = /^@airprompter\/(agent-sdk(\/frameworks\/(?!contract$)[a-z0-9-]+)?|zapier)$/;

/**
 * The `load` a driver is handed: a framework's packages and the SDK's public entries only. Anything else of this
 * SDK throws, so a driver that needs an internal fails at once (the adapter is missing something). `home`: an
 * integration's folder, where everything resolves (see `packageDir`).
 */
export function loaderFor(home = null) {
  return function load(specifier) {
    if (typeof specifier !== "string") throw new TypeError("load takes a package specifier");
    if (specifier.startsWith("@airprompter/") && !DRIVER_SDK_SPECIFIER.test(specifier)) throw new Error(`a driver imports what a developer's code imports: ${specifier} is not the SDK's root or a framework subpath`);
    if (specifier.startsWith(".") || specifier.startsWith("/") || /^[A-Za-z]:/.test(specifier)) throw new Error(`a driver loads packages, not paths: ${specifier}`);
    return importOf(specifier, home);
  };
}
export const load = loaderFor(null);

/** The installed version of a package, for the job title and the fixture's `frameworkVersion`. */
export const versionOf = (name, home = null) => JSON.parse(readFileSync(join(packageDir(name, home), "package.json"), "utf8")).version;
/** The same, or null for a package that is not installed (the harness reports it as a miss). */
const safeVersionOf = (name, home = null) => {
  try {
    return versionOf(name, home);
  } catch {
    return null;
  }
};

// The adapter itself (not a driver) reads the run reference key and the reason list. Those are not on the curated
// `/core` and `/runtime` subpaths (docs/stability.md), so it reads the layers' barrels, as agent-sdk.mjs does.
const sdk = await importOf("@airprompter/agent-sdk");
// The CI kit's fake control plane: the heartbeat and the upload grant behind a no-code step's Report run.
const testing = await importOf("@airprompter/agent-sdk/testing");
const barrel = (layer) => import(pathToFileURL(join(sdkRoot, "packages", "sdk", "dist", "esm", layer, "index.js")).href);
const runtime = await barrel("runtime");
const core = await barrel("core");

// ---------------------------------------------------------------------------
// The host: one offline agent per scenario or fixture.

async function startAgent(agent, { stateDir, clock, log, variableSources = {}, sourceCalls = {}, runRefSecret = agent.runRefSecret, runRefPreviousSecrets = [] }) {
  const variables = Object.fromEntries(Object.entries(variableSources).map(([name, value]) => [name, {
    trust: "operator",
    resolve: async () => {
      sourceCalls[name] = (sourceCalls[name] ?? 0) + 1;
      await new Promise((resolve) => setImmediate(resolve)); // a real source awaits: concurrent places overlap here
      return value;
    },
  }]));
  return sdk.AirPrompterAgent.start({
    organizationId: agent.organizationId, agentId: agent.agentId, target: agent.target, stateDir,
    root: { pinned: agent.rootPublicJwk }, telemetry: { sink: "memory" }, now: () => clock.ms, logger: (event) => log.push(event),
    runRefSecret, runIdleTimeoutMs: agent.idleTimeoutMs,
    ...(runRefPreviousSecrets.length ? { runRefPreviousSecrets } : {}),
    ...(Object.keys(variables).length ? { variables } : {}),
  });
}

async function applyBundle(ap, bundle) {
  const outcome = await ap.applyBundle(bundle);
  if (outcome.outcome !== "activated" && outcome.outcome !== "staged") throw new Error(`applyBundle: ${outcome.outcome} ${outcome.reason ?? ""} ${outcome.detail ?? ""}`.trim());
  return outcome;
}

const addCounters = (into, from) => {
  for (const [reason, n] of Object.entries(from?.passthrough ?? {})) into.passthrough[reason] = (into.passthrough[reason] ?? 0) + n;
  return into;
};

const newOut = () => ({ rows: [], steps: [], refusals: [], wire: { rows: [], steps: [], refusals: [] }, runCounters: { passthrough: {} } });

/** Stop the agent (open runs end, windows close) and take its rows, as objects and as the spool's lines, and its counters. */
async function finish(ap, into) {
  await ap.stop();
  for (const row of ap.drainMemorySink()) {
    const kind = row.type === "window" ? "rows" : row.type === "step" ? "steps" : "refusals";
    into[kind].push(row);
    into.wire[kind].push(JSON.stringify(row)); // what the uploader would send (writer.ts serialises the same way)
  }
  addCounters(into.runCounters, ap.heartbeatBody().runCounters);
}

/** Release every scope still open (each `ap.run` then ends its run), and wait for them. */
async function releaseScopes(scopes) {
  const open = Object.values(scopes);
  for (const key of Object.keys(scopes)) delete scopes[key];
  for (const scope of open) scope.release();
  await Promise.allSettled(open.map((scope) => scope.done));
}

const forge = (ref) => `${ref.slice(0, -3)}${ref.endsWith("AAA") ? "BBB" : "AAA"}`;
const fill = (value, i) => (typeof value === "string" ? value.replaceAll("{i}", String(i)) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, i)])) : value);

async function sessionScenario({ agent, bundle, variableSources, steps }) {
  const clock = { ms: agent.t0 };
  const log = [];
  const sourceCalls = {};
  const stateDir = mkdtempSync(join(tmpdir(), "ap-conformance-run-"));
  const out = newOut();
  const key = Buffer.from(core.runRefKeyFrom(agent.runRefSecret, agent.agentId, agent.target));
  const runs = {};
  const scopes = {};
  const results = [];
  let ap = await startAgent(agent, { stateDir, clock, log, variableSources, sourceCalls });
  let stopped = false;
  try {
    if (bundle) await applyBundle(ap, bundle);
    const inputOf = (input) => {
      const resolved = { ...input };
      if (input.subject && typeof input.subject === "object") resolved.subject = core.parseRunRef(runs[input.subject.runIdOf].runRef, [key]).runId;
      if (input.resume && typeof input.resume === "object") resolved.resume = input.resume.ref ? runs[input.resume.ref].runRef : forge(runs[input.resume.forged].runRef);
      return resolved;
    };
    const tokenOf = (step) => step.token ?? (step.forged ? forge(runs[step.forged].runRef) : runs[step.run].runRef);
    for (const step of steps) {
      try {
        const run = step.run ? runs[step.run] : undefined;
        switch (step.op) {
          case "open": {
            const input = inputOf(step.input);
            if (step.scope === "run") {
              let release;
              const gate = new Promise((resolve) => (release = resolve));
              let session;
              const done = ap.run(input, async (opened) => {
                session = opened;
                await gate;
              });
              scopes[step.run] = { release, done };
              runs[step.run] = session;
            } else runs[step.run] = ap.openRun(input);
            results.push({ runRef: runs[step.run].runRef });
            break;
          }
          case "place":
            if (step.concurrent) results.push({ placements: await Promise.all(Array.from({ length: step.concurrent }, () => run.place(step.slot))) });
            else results.push({ placement: await run.place(step.slot) });
            break;
          case "workflow": {
            const flow = ap.withRun(run, () => ap.workflow(step.slot));
            results.push({ placement: { kind: "approved", slot: step.slot, instructions: flow.steps.map(({ text }) => text).join("\n"), model: flow.model } });
            break;
          }
          case "prompt": {
            const { text, model } = ap.prompt(step.slot, step.input ?? {}).render({});
            results.push({ placement: { kind: "approved", slot: step.slot, instructions: text, model } });
            break;
          }
          case "decline":
            results.push({ placement: run.decline(step.slot, "model_unresolved") });
            break;
          case "setTags":
            run.setTags(step.tags);
            results.push({});
            break;
          case "slotFor":
            results.push({ slot: (typeof step.slots === "string" ? run.slotFor(step.slots) : run.slotFor(step.slots, step.name)) ?? null });
            break;
          case "recordModelCall":
            run.recordModelCall(step.slot, step.call);
            results.push({});
            break;
          case "recordToolCall":
            run.recordToolCall(step.slot, step.call);
            results.push({});
            break;
          case "end": {
            const result = { ...(step.errorClass ? { errorClass: step.errorClass } : {}), ...(step.interrupted ? { interrupted: true } : {}) };
            const scope = scopes[step.run];
            if (scope) {
              if (Object.keys(result).length) run.end(result);
              delete scopes[step.run];
              scope.release();
              await scope.done;
            } else run.end(result);
            results.push({});
            break;
          }
          case "advance":
            clock.ms += step.ms;
            results.push({});
            break;
          case "sweep":
            // The registry sweeps idle runs at every open (the spool timer and an invocation's edges call the same sweep).
            ap.openRun().end();
            results.push({});
            break;
          case "swapRelease":
          case "applyDirective":
            await applyBundle(ap, step.bundle);
            results.push({});
            break;
          case "feedback":
            results.push({ filed: ap.feedback(tokenOf(step), step.signals, { ...(step.slot ? { slot: step.slot } : {}), ...(step.model ? { model: step.model } : {}) }) });
            break;
          case "explain":
            results.push({ entries: ap.explain(tokenOf(step)) ?? null });
            break;
          case "ref":
            results.push({ token: run.runRef });
            break;
          case "sample": {
            const placements = [];
            for (let i = 0; i < step.runs; i += 1) {
              const sampled = ap.openRun(inputOf(fill(step.input, i)));
              placements.push(await sampled.place(step.slot));
              sampled.end();
            }
            results.push({ placements });
            break;
          }
          case "restart":
            await releaseScopes(scopes);
            stopped = true;
            await finish(ap, out);
            ap = await startAgent(agent, { stateDir, clock, log, variableSources, sourceCalls });
            stopped = false;
            results.push({});
            break;
          default:
            throw new Error(`unknown step op ${step.op}`);
        }
      } catch (error) {
        results.push({ error: `${error?.name ?? "Error"}: ${error?.message ?? String(error)}` });
      }
    }
    await releaseScopes(scopes);
    stopped = true;
    await finish(ap, out);
  } finally {
    // A step that threw out of the loop (applyBundle) still stops the agent, so no timer outlives the state folder.
    if (!stopped) await ap.stop().catch(() => {});
    rmSync(stateDir, { recursive: true, force: true });
  }
  return { results, ...out, log, sourceCalls };
}

// ---------------------------------------------------------------------------
// The AirPrompter a no-code step talks to (AIR-2559). A Steps client keeps no agent between calls: each call pulls
// the signed release over the network into the platform's datastore and starts a fresh agent from it, and Report run
// delivers its row under that invocation's own upload grant. So the host serves the harness's sealed release as the
// service would (the root document at any `/roots/<environment>/root.json`, the signed manifest, each payload by its
// hash), the heartbeat and the upload behind the CI kit's `FakeControlPlane`, and answers every row the step uploaded.
// Its `fetch` returns real `Response`s, so a driver can install it as the platform's global `fetch`.

export const STEP_API = "https://api.airprompter.com";

function stepOrigin({ agent, bundle, bundles = {} }) {
  const contentsOf = (sealed, name) => {
    const contents = sealed?.encryption?.contents;
    if (!contents) throw new Error(name ? `release ${name} is not sealed` : "a step fixture needs a release: the step pulls it from AirPrompter");
    return contents;
  };
  const scope = { organizationId: agent.organizationId, agentId: agent.agentId, target: agent.target };
  // The Update key is the run-reference secret: the Steps client keys its run references by it, so the harness
  // parses what the step minted with the fixture agent's key.
  const updateKey = agent.runRefSecret;
  const plane = new testing.FakeControlPlane(scope, updateKey);
  plane.grantBaseUrl = STEP_API;
  const inner = plane.fetch();
  // AIR-2406: what AirPrompter serves can move to a later generation (`publish`), and AirPrompter can stop answering
  // (`setReachable(false)`: every request fails as a network error, the upload included). Every payload of every
  // generation stays fetchable by its hash, as the service keeps them.
  let contents = contentsOf(bundle);
  let manifest = null;
  let etag = null;
  const serve = (next) => {
    contents = next;
    manifest = Buffer.from(JSON.stringify(contents.manifest), "utf8");
    etag = `"${contents.manifest.payload.releaseDigest}:${contents.manifest.payload.generation}"`;
  };
  serve(contents);
  const payloads = new Map();
  for (const sealed of [contents, ...Object.entries(bundles).map(([name, b]) => contentsOf(b, name))]) for (const p of sealed.payloads) payloads.set(p.contentHash, Buffer.from(p.bytes, "base64url"));
  let reachable = true;
  // AIR-2565: what `/roots/<environment>/root.json` answers: the release's own root document, or a stranger's (a root
  // document that does not descend from the root a step trusts, R4), as a misconfigured or hostile edge would.
  let rootServed = "release";
  let foreignRoot = null;
  const requests = [];
  const answer = (status, body = null, headers = {}) => new Response(status === 204 || status === 304 ? null : body, { status, headers });
  const authorized = (init) => (init?.headers?.authorization ?? init?.headers?.Authorization) === `Bearer ${updateKey}`;
  const fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    const parsed = new URL(url);
    if (!reachable) {
      requests.push(`${init?.method ?? "GET"} ${parsed.origin}${parsed.pathname} (unreachable)`);
      throw new TypeError("fetch failed");
    }
    requests.push(`${init?.method ?? "GET"} ${parsed.origin}${parsed.pathname}`);
    if (/^\/roots\/[a-z]+\/root\.json$/.test(parsed.pathname)) return answer(200, JSON.stringify(rootServed === "foreign" ? foreignRoot : contents.keySet), { "content-type": "application/json" });
    const manifestAt = /^\/v1\/agents\/([^/]+)\/targets\/([^/]+)\/manifest$/.exec(parsed.pathname);
    if (manifestAt) {
      if (!authorized(init)) return answer(401, JSON.stringify({ error: "Unauthorized" }));
      if (manifestAt[1] !== scope.agentId || manifestAt[2] !== scope.target) return answer(403, JSON.stringify({ error: "x", details: { code: manifestAt[1] !== scope.agentId ? "agent_mismatch" : "target_mismatch" } }));
      if (init?.headers?.["if-none-match"] === etag) return answer(304, null, { etag });
      return answer(200, manifest, { etag, "x-agent-generation": String(contents.manifest.payload.generation), "content-type": "application/json" });
    }
    const payloadAt = /^\/v1\/agents\/[^/]+\/payloads\/(sha256:[0-9a-f]{64})$/.exec(parsed.pathname);
    if (payloadAt) {
      if (!authorized(init)) return answer(401, JSON.stringify({ error: "Unauthorized" }));
      return payloads.has(payloadAt[1]) ? answer(200, payloads.get(payloadAt[1])) : answer(404, JSON.stringify({ error: "Not found" }));
    }
    const reply = await inner(url, { ...init, headers: Object.fromEntries(new Headers(init?.headers ?? {}).entries()) });
    return answer(reply.status, Buffer.from(await reply.arrayBuffer()), Object.fromEntries(reply.headerEntries ?? []));
  };
  /** Serve the fixture's named release (sealed by the harness as a later generation) from now on. */
  const publish = (name) => {
    if (!bundles[name]) throw new Error(`the fixture has no release ${name} to publish`);
    serve(contentsOf(bundles[name], name));
  };
  /** AIR-2565: the root URL serves the release's root document (`release`) or a stranger's (`foreign`) from now on. */
  const serveRoot = (kind) => {
    if (kind !== "release" && kind !== "foreign") throw new Error(`a root document is release or foreign, not ${kind}`);
    if (kind === "foreign" && !foreignRoot) foreignRoot = new testing.FakeControlPlane(scope, updateKey, {}, { hostedEnvironment: contents.keySet.signed.environment }).root; // fresh keys: another registry's root
    rootServed = kind;
  };
  /** AirPrompter answers (true) or every request fails as a network error (false). */
  const setReachable = (value) => {
    reachable = Boolean(value);
  };
  /** Every row the steps uploaded, in order, as objects and as the uploaded lines. */
  const rows = () => [...plane.objects.values()].flatMap((bytes) => bytes.toString("utf8").split("\n").filter(Boolean));
  /** Each step agent's run counters, from the last heartbeat its instance sent (an instance lives one call). */
  const runCounters = () => [...new Map(plane.heartbeats.map((body) => [body.instanceId, body.runCounters])).values()];
  return { baseUrl: STEP_API, fetch, updateKey, scope, rootPublicJwk: agent.rootPublicJwk, requests, rows, runCounters, publish, setReachable, serveRoot };
}

/** A step origin's uploaded rows and run counters into the case's output, beside the agents' own. */
function takeUploads(origin, into) {
  for (const counters of origin.runCounters()) addCounters(into.runCounters, counters);
  for (const line of origin.rows()) {
    const row = JSON.parse(line);
    const kind = row.type === "window" ? "rows" : row.type === "step" ? "steps" : "refusals";
    into[kind].push(row);
    into.wire[kind].push(line);
  }
}

// ---------------------------------------------------------------------------
// driveRun: the fixture's framework driver on a started agent.

/**
 * Each slot's placement, in order, from the run's logs: what the adapter chose, never the text. A later decline of an
 * approved slot (`run_passthrough model_unresolved`) turns its entry into that passthrough, keeping the version it pinned.
 */
export function placementsOf(log) {
  const out = [];
  const runOf = new WeakMap(); // a decline folds into its own run's entry: two runs can hold one slot at once
  for (const event of log) {
    if (event.event === "run_placed") out.push({ slot: event.slot, kind: event.reason ? "passthrough" : "approved", ...(event.reason ? { reason: event.reason } : {}), ...(event.versionId ? { versionId: event.versionId, arm: event.arm } : {}) }), runOf.set(out[out.length - 1], event.runId);
    else if (event.event === "run_passthrough" && event.reason === "model_unresolved") {
      const placed = [...out].reverse().find((p) => p.slot === event.slot && p.kind === "approved" && runOf.get(p) === event.runId);
      if (placed) Object.assign(placed, { kind: "passthrough", reason: "model_unresolved", declined: true });
    }
  }
  return out;
}

async function driveRun({ fixture, bundle, bundles = {}, agent, package: pkg, packages = [], home = null }) {
  const path = join(driversDir, `${fixture.framework}.mjs`);
  if (!existsSync(path)) throw Object.assign(new Error(`no TypeScript driver for ${fixture.framework} (frameworks/drivers/${fixture.framework}.mjs)`), { reason: "no_driver" });
  const driver = await import(pathToFileURL(path).href);
  const clock = { ms: agent.t0 };
  const log = [];
  const stateDir = mkdtempSync(join(tmpdir(), "ap-conformance-drive-"));
  const out = newOut();
  const ap = await startAgent(agent, { stateDir, clock, log });
  // More agents a fixture asks for (another pod, another store): each on its own store and the same clock, with the
  // release applied unless `release: false`, and its own run-reference secrets. Every one is stopped and drained.
  const others = [];
  const origins = [];
  const host = {
    /**
     * AIR-2559: the AirPrompter a no-code step pulls the fixture's release from and reports to: `{ baseUrl, fetch,
     * updateKey, scope, rootPublicJwk, requests, publish(name), setReachable(bool), serveRoot("release" | "foreign") }`. What the steps upload is
     * collected with the agents' rows. AIR-2406: `publish` serves one of the fixture's named `releases` (sealed by the
     * harness as later generations, `bundles`), and `setReachable(false)` makes every request a network error.
     */
    airprompter() {
      const origin = stepOrigin({ agent, bundle, bundles });
      origins.push(origin);
      return origin;
    },
    async startAgent({ runRefSecret = agent.runRefSecret, runRefPreviousSecrets = [], release = true } = {}) {
      const dir = mkdtempSync(join(tmpdir(), "ap-conformance-drive-"));
      const started = await startAgent(agent, { stateDir: dir, clock, log, runRefSecret, runRefPreviousSecrets });
      others.push({ ap: started, dir, stopped: false });
      if (release && bundle) await applyBundle(started, bundle);
      return started;
    },
  };
  let stopped = false;
  try {
    if (bundle) await applyBundle(ap, bundle);
    // The context is an object, so a later part adds to it without breaking a driver.
    const driven = await driver.driveRun({ ap, fixture, clock, load: loaderFor(home), host });
    stopped = true;
    await finish(ap, out);
    for (const other of others) {
      other.stopped = true;
      await finish(other.ap, out);
    }
    for (const origin of origins) takeUploads(origin, out);
    return { placements: placementsOf(log), calls: driven.calls, runRefs: driven.runRefs ?? [], ...out, log, ...(pkg ? { frameworkVersion: versionOf(pkg, home) } : {}), packageVersions: Object.fromEntries(packages.map((name) => [name, safeVersionOf(name, home)])), ...(driven.results !== undefined ? { results: driven.results } : {}), ...(driven.state !== undefined ? { state: driven.state } : {}) };
  } finally {
    if (!stopped) await ap.stop().catch(() => {});
    for (const other of others) {
      if (!other.stopped) await other.ap.stop().catch(() => {});
      rmSync(other.dir, { recursive: true, force: true });
    }
    rmSync(stateDir, { recursive: true, force: true });
  }
}

export const runOps = {
  sessionScenario,
  unavailableReasons: () => ({ reasons: [...runtime.UNAVAILABLE_REASONS] }),
  driveRun,
};
