#!/usr/bin/env node
/**
 * Builds the SDK facts the SDK MCP server (`mcp/`) states, from this repository and nothing else: the TypeScript
 * exports per subpath (the exports map and each entry's `export` statements), each Python module's `__all__`, every
 * adapter's entry and option names, the optional peers and extras, the floors, the examples, the CLI's commands, the
 * 1.0 promise from `docs/stability.md` and the adapter contract's rules. It writes `mcp/src/generated/sdk-facts.json`,
 * which is checked in as the drift contract: CI regenerates it and fails on any difference, so a fact the server
 * states cannot drift from the code it describes. (The curated knowledge and the docs sections are bundled at the
 * package's own build, by `mcp/scripts/bundle-knowledge.mjs`, so a docs change never has to touch `mcp/`.)
 *
 * A new adapter file under `frameworks/` that this script does not know fails the build: give it an entry in
 * `TS_ADAPTERS` / `PY_ADAPTERS` below, and a guide in `mcp/knowledge/frameworks/` (the MCP drift test fails without one).
 * Plain Node, no dependencies:
 *
 *   $ node scripts/build-knowledge.mjs           # writes mcp/src/generated/sdk-facts.json
 *   $ node scripts/build-knowledge.mjs --check   # exit 1 when it differs from what the repository says now; warn
 *                                                # when mcp/package.json's knowledgeFor names a released SDK this
 *                                                # tree differs from (main after a release: its content goes out only
 *                                                # when release prep's version-lockstep --set moves knowledgeFor)
 *   $ node scripts/build-knowledge.mjs --check --release
 *                                                # the release gates, on the release's tag: fail when knowledgeFor
 *                                                # names an earlier published release than the one at HEAD
 *   $ node scripts/build-knowledge.mjs --check [--release] --tag-tree-only <version> [--head <ref>]
 *                                                # only that check, for <version>, at <ref> (the tests use it)
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(root, "mcp", "src", "generated");
const read = (path) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
const posix = (path) => path.split(sep).join("/");

/** The TypeScript adapters: the subpath's entry function and its options interface. A file not listed here fails the build. */
const TS_ADAPTERS = {
  openai: { entry: "instrument", options: "InstrumentOptions", framework: "openai" },
  anthropic: { entry: "instrument", options: "InstrumentOptions", framework: "anthropic" },
  "ai-sdk": { entry: "airprompterMiddleware", options: "AiSdkMiddlewareOptions", framework: "ai-sdk" },
  "openai-agents": { entry: "governAgent", options: "GovernAgentOptions", framework: "openai-agents" },
  langchain: { entry: "airprompter", options: "AirPrompterMiddlewareOptions", framework: "langchain" },
  langgraph: { entry: "airprompterChatModel", options: "AirPrompterChatModelOptions", framework: "langgraph" },
  mastra: { entry: "airprompterProcessor", options: "MastraProcessorOptions", framework: "mastra" },
  steps: { entry: "createAutomationClient", options: "AutomationClientOptions", optionsFile: "steps/types.ts", framework: "steps" },
};

/** The Python adapters: the module's entry and how to read its keyword options. */
const PY_ADAPTERS = {
  openai: { entry: "instrument", framework: "openai" },
  anthropic: { entry: "instrument", framework: "anthropic" },
  litellm: { entry: "instrument", framework: "litellm" },
  langchain: { entry: "airprompter", framework: "langchain" },
  langgraph: { entry: "airprompter_chat_model", framework: "langgraph" },
  openai_agents: { entry: "govern_agent", framework: "openai-agents" },
  pydantic_ai: { entry: "AirPrompter", entryKind: "class", framework: "pydantic-ai" },
};

/** Which framework a peer or an extra serves, for the guides' install lines. */
const TS_PEERS_OF = { openai: ["openai"], anthropic: ["@anthropic-ai/sdk"], "ai-sdk": ["ai"], "openai-agents": ["@openai/agents"], langchain: ["langchain", "@langchain/core", "zod"], langgraph: ["@langchain/core", "langchain"], mastra: ["@mastra/core"], steps: [] };
const PY_EXTRA_OF = { openai: "openai", anthropic: "anthropic", litellm: "litellm", langchain: "langchain", langgraph: "langgraph", openai_agents: "openai-agents", pydantic_ai: "pydantic-ai" };

// ---------------------------------------------------------------- TypeScript

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** The names a TypeScript entry exports: braces (aliases resolved, `type` markers dropped) and declarations. */
function tsExports(path) {
  const source = stripComments(read(path));
  const values = new Set();
  const types = new Set();
  for (const match of source.matchAll(/export\s+(type\s+)?\{([^}]*)\}/g)) {
    for (let item of match[2].split(",")) {
      item = item.trim();
      if (!item) continue;
      let isType = Boolean(match[1]);
      if (item.startsWith("type ")) {
        isType = true;
        item = item.slice(5).trim();
      }
      const name = item.includes(" as ") ? item.split(" as ")[1].trim() : item;
      (isType ? types : values).add(name);
    }
  }
  for (const match of source.matchAll(/export\s+(?:declare\s+)?(?:abstract\s+)?(async\s+)?(function|class|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)/g)) {
    (match[2] === "interface" || match[2] === "type" ? types : values).add(match[3]);
  }
  if (/export\s+\*/.test(source)) throw new Error(`${path}: a star export cannot be read name by name; list the names`);
  return { values: [...values].sort(), types: [...types].sort() };
}

/** An interface's property names, each with its doc comment's first sentence. */
function tsInterfaceOptions(path, name) {
  const source = read(path);
  const start = source.search(new RegExp(`export interface ${name}\\b[^{]*\\{`));
  if (start === -1) throw new Error(`${path}: no exported interface ${name}`);
  let depth = 0;
  let end = start;
  for (let i = source.indexOf("{", start); i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    if (source[i] === "}") depth -= 1;
    if (depth === 0) {
      end = i;
      break;
    }
  }
  const body = source.slice(source.indexOf("{", start) + 1, end);
  const options = [];
  let doc = "";
  let nested = 0;
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    const comment = /^\/\*\*\s*(.*?)\s*\*\/$/.exec(trimmed);
    if (nested === 0 && comment) {
      doc = comment[1];
      continue;
    }
    const prop = /^(readonly\s+)?([A-Za-z_$][\w$]*)(\?)?:/.exec(trimmed);
    if (nested === 0 && prop) options.push({ name: prop[2], optional: Boolean(prop[3]), doc: firstSentence(doc) });
    nested += (trimmed.match(/\{/g) ?? []).length - (trimmed.match(/\}/g) ?? []).length;
    if (!comment) doc = "";
  }
  return options;
}

const firstSentence = (text) => {
  const clean = text.replace(/\s+/g, " ").trim();
  const match = /^(.*?[.;:])(\s|$)/.exec(clean);
  return (match ? match[1] : clean).replace(/[;:]$/, ".");
};

function typescriptFacts() {
  const pkgPath = "sdk-typescript/packages/sdk/package.json";
  const pkg = JSON.parse(read(pkgPath));
  const subpaths = [];
  for (const [subpath, entry] of Object.entries(pkg.exports)) {
    const dist = entry.import.default.replace(/^\.\/dist\/esm\//, "");
    const source = `sdk-typescript/packages/sdk/src/${dist.replace(/\.js$/, ".ts")}`;
    if (!existsSync(join(root, source))) throw new Error(`${pkgPath}: ${subpath} has no source at ${source}`);
    const specifier = subpath === "." ? pkg.name : `${pkg.name}/${subpath.slice(2)}`;
    subpaths.push({ specifier, source, ...tsExports(source) });
  }
  const frameworkDir = "sdk-typescript/packages/sdk/src/frameworks";
  const files = readdirSync(join(root, frameworkDir)).map((entry) => entry.replace(/\.ts$/, "")).filter((name) => name !== "contract").sort();
  for (const name of files) if (!(name in TS_ADAPTERS)) throw new Error(`${frameworkDir}/${name}: an adapter this script does not know; add it to TS_ADAPTERS and give it a guide in mcp/knowledge/frameworks/`);
  const adapters = Object.entries(TS_ADAPTERS).map(([id, spec]) => {
    const specifier = `${pkg.name}/frameworks/${id}`;
    const sub = subpaths.find((s) => s.specifier === specifier);
    if (!sub) throw new Error(`${specifier}: not in the exports map`);
    if (!sub.values.includes(spec.entry)) throw new Error(`${specifier}: does not export ${spec.entry}`);
    const optionsFile = `${frameworkDir}/${spec.optionsFile ?? `${id}.ts`}`;
    const peers = Object.fromEntries(TS_PEERS_OF[id].map((name) => [name, pkg.peerDependencies[name]]));
    return { id: `${id}-ts`, adapter: id, framework: spec.framework, language: "typescript", import: specifier, entry: spec.entry, source: sub.source, optionsType: spec.options, options: tsInterfaceOptions(optionsFile, spec.options), peers };
  });
  const satellites = readdirSync(join(root, "sdk-typescript/packages")).filter((dir) => dir !== "sdk").sort().map((dir) => JSON.parse(read(`sdk-typescript/packages/${dir}/package.json`)).name);
  return { name: pkg.name, version: pkg.version, node: pkg.engines.node, subpaths, peers: pkg.peerDependencies, satellites, adapters };
}

// ---------------------------------------------------------------- Python

function pyAll(path) {
  const source = read(path);
  const match = /^__all__\s*=\s*\[([\s\S]*?)\]/m.exec(source);
  if (!match) return null;
  return [...match[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]).sort();
}

/** A function's (or a class's `__init__`) keyword-only parameter names, read from its one-line signature. */
function pyKeywords(path, entry, kind) {
  const source = read(path);
  const pattern = kind === "class" ? new RegExp(`class ${entry}\\b[\\s\\S]*?def __init__\\(([^)]*(?:\\([^)]*\\)[^)]*)*)\\)`) : new RegExp(`^def ${entry}\\(([^)]*(?:\\([^)]*\\)[^)]*)*)\\)`, "m");
  const match = pattern.exec(source);
  if (!match) throw new Error(`${path}: no ${kind === "class" ? `class ${entry} with __init__` : `def ${entry}`}`);
  const params = [];
  let depth = 0;
  let current = "";
  for (const char of match[1]) {
    if ("[(".includes(char)) depth += 1;
    if ("])".includes(char)) depth -= 1;
    if (char === "," && depth === 0) {
      params.push(current.trim());
      current = "";
    } else current += char;
  }
  if (current.trim()) params.push(current.trim());
  const star = params.indexOf("*");
  const positional = params.slice(0, star === -1 ? params.length : star).map((p) => p.split(/[:=]/)[0].trim()).filter((p) => p && p !== "self");
  const keywords = star === -1 ? [] : params.slice(star + 1).map((p) => ({ name: p.split(/[:=]/)[0].trim(), optional: p.includes("=") }));
  return { positional, keywords };
}

function pythonFacts() {
  const pyproject = read("sdk-python/packages/agent/pyproject.toml");
  const version = /^version\s*=\s*"([^"]+)"/m.exec(pyproject)[1];
  const requires = /^requires-python\s*=\s*"([^"]+)"/m.exec(pyproject)[1];
  const extrasBlock = /\[project\.optional-dependencies\]([\s\S]*?)\n\[/.exec(pyproject)[1];
  const extras = {};
  for (const match of extrasBlock.matchAll(/^([\w-]+)\s*=\s*\[([^\]]*)\]/gm)) extras[match[1]] = [...match[2].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const base = "sdk-python/packages/agent/src/airprompter_agent";
  const modules = [];
  const add = (module, path) => {
    const all = pyAll(path);
    if (all) modules.push({ module, source: path, all });
  };
  add("airprompter_agent", `${base}/__init__.py`);
  for (const layer of ["core", "sync", "runtime", "telemetry"]) add(`airprompter_agent.${layer}`, `${base}/${layer}/__init__.py`);
  add("airprompter_agent.testing", `${base}/testing.py`);
  const frameworkFiles = readdirSync(join(root, base, "frameworks")).filter((f) => f.endsWith(".py") && f !== "__init__.py").map((f) => f.replace(/\.py$/, "")).sort();
  for (const name of frameworkFiles) {
    add(`airprompter_agent.frameworks.${name}`, `${base}/frameworks/${name}.py`);
    if (name !== "contract" && !(name in PY_ADAPTERS)) throw new Error(`${base}/frameworks/${name}.py: an adapter this script does not know; add it to PY_ADAPTERS and give it a guide in mcp/knowledge/frameworks/`);
  }
  const adapters = Object.entries(PY_ADAPTERS).map(([id, spec]) => {
    const module = `airprompter_agent.frameworks.${id}`;
    const found = modules.find((m) => m.module === module);
    if (!found) throw new Error(`${module}: no __all__`);
    if (!found.all.includes(spec.entry)) throw new Error(`${module}: __all__ does not list ${spec.entry}`);
    const signature = pyKeywords(found.source, spec.entry, spec.entryKind ?? "function");
    const extra = PY_EXTRA_OF[id];
    return { id: `${id.replace(/_/g, "-")}-py`, adapter: id, framework: spec.framework, language: "python", import: module, entry: spec.entry, source: found.source, positional: signature.positional, options: signature.keywords.map((k) => ({ name: k.name, optional: k.optional })), extra, extraRequires: extras[extra] ?? [] };
  });
  return { name: /^name\s*=\s*"([^"]+)"/m.exec(pyproject)[1], version, python: requires, modules, extras, adapters };
}

// ---------------------------------------------------------------- Stability, examples, CLI

function stabilityFacts() {
  const text = read("docs/stability.md");
  const promised = text.split("## The promised names")[1].split("## Outside the promise")[0];
  const outside = text.split("## Outside the promise")[1].split("\n## ")[0];
  const specs = (block) => [...new Set([...block.matchAll(/`((?:@airprompter\/[\w/.-]+)|(?:airprompter_[\w.]+))`/g)].map((m) => m[1]))].sort();
  return { source: "docs/stability.md", inside: specs(promised.split("What the promise covers")[0]), outside: specs(outside) };
}

function exampleFacts() {
  const out = [];
  for (const entry of readdirSync(join(root, "examples")).sort()) {
    const dir = join(root, "examples", entry);
    if (!statSync(dir).isDirectory() || entry === "ci" || entry === "prompts") continue;
    const files = readdirSync(dir).filter((f) => !f.startsWith(".") && statSync(join(dir, f)).isFile()).sort();
    const language = files.some((f) => f.endsWith(".py") || f === "pyproject.toml") || entry.endsWith("-python") || entry === "python-worker" ? "python" : files.some((f) => f.endsWith(".ts")) ? "typescript" : "none";
    out.push({ path: `examples/${entry}`, language, files });
  }
  return out;
}

function cliFacts() {
  const text = read("cli/README.md");
  const block = /```\n(airprompter [\s\S]*?)```/.exec(text)[1];
  const commands = [];
  for (const line of block.split("\n")) {
    const match = /^airprompter ((?:[\w-]+)(?: [\w-]+)?(?: <[^>]+>…?)?)\s{2,}(.+)$/.exec(line.trim());
    if (match) commands.push({ command: `airprompter ${match[1].trim()}`, summary: match[2].trim() });
  }
  const exitLine = /\*\*Exit codes\*\*:([\s\S]*?)\n- \*\*/.exec(text)[1];
  const exitCodes = [...exitLine.matchAll(/`(\d)` (\w+)/g)].map((m) => ({ code: Number(m[1]), meaning: m[2] }));
  return { source: "cli/README.md", distribution: "single-file executables on each cli/v… GitHub release (not on npm or PyPI)", releases: "https://github.com/airprompter/airprompter-agent-sdk/releases?q=cli%2Fv&expanded=true", commands, exitCodes };
}

/** The adapter contract's header (TypeScript) and docstring (Python), up to their examples: the rules every adapter follows. */
function contractFacts() {
  const ts = "sdk-typescript/packages/sdk/src/frameworks/contract.ts";
  const py = "sdk-python/packages/agent/src/airprompter_agent/frameworks/contract.py";
  const tsHeader = /^\/\*\*([\s\S]*?)\*\//.exec(read(ts))[1].split("\n").map((line) => line.replace(/^\s*\* ?/, "")).join("\n");
  const pyHeader = /^"""([\s\S]*?)"""/.exec(read(py))[1];
  const upTo = (text, marker) => text.split(marker)[0].trim();
  return { typescript: { source: ts, import: "@airprompter/agent-sdk/frameworks/contract", text: upTo(tsHeader, "@example") }, python: { source: py, import: "airprompter_agent.frameworks.contract", text: upTo(pyHeader, "Example::") } };
}

// ---------------------------------------------------------------- The release the content ships with, and the root

/**
 * An SDK version named in mcp/package.json's `airprompter` block, in npm's and PEP 440's spelling. The two the server
 * reads: `knowledgeFor`, the release this content ships with (the branch's own package version can name a release
 * already out while the code here has moved on, so the server must not claim that release and a customer pinned to it
 * is told they are older), and `signatureChange`, the release whose adapters take `ap` first, which is also the first
 * release this server is published with. Every version the server names to a customer comes from these two.
 */
function airprompterVersion(field, version = JSON.parse(read("mcp/package.json")).airprompter?.[field]) {
  if (!/^\d+\.\d+\.\d+(-(alpha|beta|rc)\.\d+)?$/.test(version ?? "")) throw new Error(`mcp/package.json: airprompter.${field} must name an SDK version (x.y.z, or x.y.z-rc.n for a candidate)`);
  const pep = version.replace(/-(alpha|beta|rc)\.(\d+)$/, (_m, kind, n) => `${kind === "alpha" ? "a" : kind === "beta" ? "b" : "rc"}${n}`);
  return { typescript: version, python: pep };
}
const knowledgeFor = () => airprompterVersion("knowledgeFor");

/**
 * The SDK's version eras, as mcp/package.json's `airprompter` block names them: every published legacy 0.x release
 * in `legacyVersions` (npm's and PyPI's), the published 1.0.0 candidates listed one by one in `rcLine`, and
 * `renumberedFrom`, the first version of the renumbered line. The server orders SDK versions by era
 * (compareSdkVersions), never across them by semver. The release this content is for, the packages' own version and
 * `renumberedFrom` are never legacy: listing one fails the build.
 */
function eras(sdkPackageVersion) {
  const block = JSON.parse(read("mcp/package.json")).airprompter ?? {};
  for (const field of ["legacyVersions", "rcLine"]) {
    if (!Array.isArray(block[field]) || block[field].length === 0) throw new Error(`mcp/package.json: airprompter.${field} must list published SDK versions`);
  }
  const legacy = block.legacyVersions.map((v, i) => airprompterVersion(`legacyVersions[${i}]`, v).typescript);
  const rc = block.rcLine.map((v, i) => airprompterVersion(`rcLine[${i}]`, v));
  const renumberedFrom = airprompterVersion("renumberedFrom");
  for (const [name, version] of [["renumberedFrom", renumberedFrom.typescript], ["knowledgeFor", knowledgeFor().typescript], ["the SDK packages' own version", sdkPackageVersion]]) {
    if (legacy.includes(version)) throw new Error(`mcp/package.json: airprompter.legacyVersions lists ${version}, which is ${name}; a legacy version sorts below every candidate`);
  }
  return { legacyVersions: legacy, rcLine: { typescript: rc.map((v) => v.typescript), python: rc.map((v) => v.python) }, renumberedFrom };
}

/**
 * Every adapter's entry point as conformance/frameworks/adapter-signatures.json states it (both SDKs' tests hold the
 * code to that file): positional arguments in order, then the one slot option, `slot` or `slots`.
 */
function adapterSignatures() {
  const table = JSON.parse(read("conformance/frameworks/adapter-signatures.json"));
  // The note is the rule, then where it is written down: split once, here, so the server serves the rule alone.
  const marker = " CONTRIBUTING.md \u203a ";
  const at = table.note.indexOf(marker);
  if (at === -1) throw new Error(`conformance/frameworks/adapter-signatures.json: its note no longer names "${marker.trim()}"; update adapterSignatures() here`);
  return { source: "conformance/frameworks/adapter-signatures.json", rule: table.note.slice(0, at).trim(), see: table.note.slice(at).trim(), typescript: table.typescript, python: table.python };
}

/** AirPrompter's production root as each SDK pins it (HOSTED_ROOTS.prod); the two must agree. */
function productionRoot() {
  const key = (text) => Object.fromEntries(["kty", "crv", "x", "y"].map((k) => [k, new RegExp(`["']?${k}["']?\\s*:\\s*["']([^"']+)["']`).exec(text)[1]]));
  const ts = key(/prod:\s*Object\.freeze\(\{([^}]*)\}/.exec(read("sdk-typescript/packages/sdk/src/core/protocol/hostedRoots.ts"))[1]);
  const py = key(/"prod":\s*MappingProxyType\(\{([^}]*)\}/.exec(read("sdk-python/packages/agent/src/airprompter_agent/core/protocol/hosted_roots.py"))[1]);
  if (JSON.stringify(ts) !== JSON.stringify(py)) throw new Error("HOSTED_ROOTS.prod differs between the TypeScript and Python SDKs");
  return { ...ts, sources: ["sdk-typescript/packages/sdk/src/core/protocol/hostedRoots.ts", "sdk-python/packages/agent/src/airprompter_agent/core/protocol/hosted_roots.py"] };
}

/**
 * Whether `knowledgeFor` is honest about the tree at `head` (HEAD unless `--head <ref>` names another, as the tests do).
 * Unreleased (no `sdk-typescript/v<version>` tag): nothing to check.
 *
 * In the release gates (`strict`, `--release`) the commit is the release's own tag: `knowledgeFor` must name that
 * release, so it fails when it names a published release whose tag is not at `head` (an older one). Diffing the
 * release's own tag against `head` would prove nothing there, as they are one commit. Without a release tag at `head`
 * (a manual run), it falls back to the tree comparison below.
 *
 * Elsewhere (a pull request on main after a release) it reports when sdk-typescript/, sdk-python/ or protocol/ at
 * `head` differ from that release's tree: a warning, as main's content goes out only when release prep's
 * `version-lockstep --set` moves knowledgeFor.
 */
function releaseHonesty(version, { strict = false, head = "HEAD" } = {}) {
  const tag = `sdk-typescript/v${version}`;
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    git("rev-parse", "-q", "--verify", `refs/tags/${tag}`);
  } catch {
    const tags = (() => {
      try {
        return git("tag", "-l", "sdk-typescript/v*").trim();
      } catch {
        return "";
      }
    })();
    if (!tags) console.log(`build-knowledge --check: no sdk-typescript/v* tags here, so whether ${version} is released was not checked`);
    return [];
  }
  if (strict) {
    const atHead = git("tag", "--points-at", head, "-l", "sdk-typescript/v*").split("\n").filter(Boolean);
    if (atHead.length) {
      return atHead.includes(tag) ? [] : [`airprompter.knowledgeFor (mcp/package.json) names ${version} (${tag}), an earlier published release than the one being released (${atHead.join(", ")}): version-lockstep --set moves it with the packages`];
    }
  }
  try {
    execFileSync("git", ["-C", root, "diff", "--quiet", tag, head, "--", "sdk-typescript", "sdk-python", "protocol"], { stdio: "pipe" });
    return [];
  } catch {
    return [`airprompter.knowledgeFor (mcp/package.json) names ${version}, a released SDK (${tag}), but sdk-typescript/, sdk-python/ or protocol/ here differ from it: set it to the release this content will ship with`];
  }
}

// ---------------------------------------------------------------- Write or check

function build() {
  const typescript = typescriptFacts();
  const python = pythonFacts();
  const facts = {
    $comment: "Generated by scripts/build-knowledge.mjs from this repository. Do not edit: run `node scripts/build-knowledge.mjs`.",
    sdkVersion: knowledgeFor(),
    signatureChange: airprompterVersion("signatureChange"),
    ...eras(typescript.version),
    sdkPackageVersion: { typescript: typescript.version, python: python.version },
    productionRoot: productionRoot(),
    adapterSignatures: adapterSignatures(),
    protocolVersion: read("protocol/VERSION").trim(),
    floors: { node: typescript.node, python: python.python },
    typescript,
    python,
    stability: stabilityFacts(),
    examples: exampleFacts(),
    cli: cliFacts(),
    contract: contractFacts(),
    env: [
      { name: "AIRPROMPTER_AGENT_KEY", readBy: "the CLI; the SDK reads no environment variable itself, so pass apiKey / api_key from your own config", source: "cli/README.md" },
      { name: "AIRPROMPTER_SPOOL_DIR", readBy: "the SDK and airprompterd: where the content-free spool lives", source: "docs/telemetry.md" },
    ],
  };
  return { "sdk-facts.json": `${JSON.stringify(facts, null, 2)}\n` };
}

const strict = process.argv.includes("--release");
/** The tag-tree comparison: a failure in the release gates (`--release`), a warning anywhere else. Returns the failures. */
const head = process.argv.includes("--head") ? process.argv[process.argv.indexOf("--head") + 1] : "HEAD";
function honesty(version) {
  let failures = 0;
  for (const problem of releaseHonesty(version, { strict, head })) {
    if (strict) {
      failures += 1;
      console.error(`DISHONEST ${problem}`);
    } else {
      console.warn(`WARNING ${problem}. Not an error outside the release gates (--release): release prep's version-lockstep --set moves knowledgeFor.`);
    }
  }
  return failures;
}
const tagTreeOnly = process.argv.includes("--tag-tree-only") ? process.argv[process.argv.indexOf("--tag-tree-only") + 1] : null;
if (tagTreeOnly) {
  const failures = honesty(tagTreeOnly);
  console.log(`build-knowledge --tag-tree-only ${tagTreeOnly}${strict ? " --release" : ""}: ${failures ? "fails" : "ok"}`);
  process.exit(failures ? 1 : 0);
}
const outputs = build();
if (process.argv.includes("--check")) {
  let stale = honesty(knowledgeFor().typescript);
  for (const [name, text] of Object.entries(outputs)) {
    const path = join(OUT_DIR, name);
    const current = existsSync(path) ? readFileSync(path, "utf8").replace(/\r\n/g, "\n") : "";
    if (current !== text) {
      stale += 1;
      console.error(`STALE ${posix(relative(root, path))}: regenerate with \`node scripts/build-knowledge.mjs\` and commit it`);
    }
  }
  console.log(`build-knowledge --check: ${Object.keys(outputs).length - stale} current, ${stale} stale`);
  process.exit(stale === 0 ? 0 : 1);
}
for (const [name, text] of Object.entries(outputs)) writeFileSync(join(OUT_DIR, name), text);
console.log(`build-knowledge: wrote ${Object.keys(outputs).map((n) => `mcp/src/generated/${n}`).join(", ")}`);
