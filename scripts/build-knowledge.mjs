#!/usr/bin/env node
/**
 * Builds the SDK facts and docs sections the SDK MCP server (`mcp/`) serves, from this repository and nothing else:
 * the TypeScript exports per subpath (the exports map and each entry's `export` statements), each Python module's
 * `__all__`, every adapter's option names, the optional peers and extras, the floors, the examples, the CLI commands,
 * the 1.0 promise from `docs/stability.md`, and the docs and READMEs split into sections. The server never reads the
 * repository or any file at run time; it imports the three JSON modules this writes (the third bundles
 * mcp/knowledge/), which are checked in, and CI regenerates them and fails on any difference, so a fact the server states cannot drift from the code it describes.
 *
 * A new adapter file under `frameworks/` that this script does not know fails the build: give it an entry in
 * `TS_ADAPTERS` / `PY_ADAPTERS` below, and a guide in `mcp/knowledge/frameworks/` (the MCP drift test fails without one).
 * Plain Node, no dependencies:
 *
 *   $ node scripts/build-knowledge.mjs           # writes mcp/src/generated/{sdk-facts,sdk-docs,knowledge}.json
 *   $ node scripts/build-knowledge.mjs --check   # exit 1 when any of them differs from what the repository says now
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(root, "mcp", "src", "generated");
const read = (path) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
const posix = (path) => path.split(sep).join("/");

/** The TypeScript adapters: the subpath's entry function and its options interface. A file not listed here fails the build. */
const TS_ADAPTERS = {
  openai: { entry: "instrument", options: "InstrumentOptions", framework: "openai", hook: "client proxy: every Chat Completions and Responses call", runRef: "inside ap.run(input, (run) => …), read run.runRef after the call" },
  anthropic: { entry: "instrument", options: "InstrumentOptions", framework: "anthropic", hook: "client proxy: every Messages call", runRef: "inside ap.run(input, (run) => …), read run.runRef after the call" },
  "ai-sdk": { entry: "airprompterMiddleware", options: "AiSdkMiddlewareOptions", framework: "ai-sdk", hook: "language-model middleware in wrapLanguageModel", runRef: "inside ap.run(input, (run) => …), read run.runRef after the call" },
  "openai-agents": { entry: "governAgent", options: "GovernAgentOptions", framework: "openai-agents", hook: "a governed copy of the agent and every agent it hands off to (wrapped Model)", runRef: "inside ap.run(…), the session's runRef after run(…)" },
  langchain: { entry: "airprompter", options: "AirPrompterMiddlewareOptions", framework: "langchain", hook: "createAgent middleware, listed last", runRef: "the agent's result: result.airprompter_run_ref" },
  langgraph: { entry: "airprompterChatModel", options: "AirPrompterChatModelOptions", framework: "langgraph", hook: "a wrapped chat model in the graph's nodes; ap.run around graph.invoke", runRef: "run.runRef of the run you opened with ap.openRun (or ap.run)" },
  mastra: { entry: "airprompterProcessor", options: "MastraProcessorOptions", framework: "mastra", hook: "one processor, first in inputProcessors and in outputProcessors", runRef: 'requestContext.get("airprompter.runRef") after agent.generate' },
  steps: { entry: "createAutomationClient", options: "AutomationClientOptions", optionsFile: "steps/types.ts", framework: "steps", hook: "a no-code automation step (Zapier, n8n): Get prompt, Report run", runRef: "Get Prompt's Run Reference output" },
};

/** The Python adapters: the module's entry and how to read its keyword options. */
const PY_ADAPTERS = {
  openai: { entry: "instrument", framework: "openai", hook: "client proxy: every Chat Completions and Responses call, sync and async", runRef: "with ap.run(...) as run: read run.run_ref after the call" },
  anthropic: { entry: "instrument", framework: "anthropic", hook: "client proxy: every Messages call, sync and async", runRef: "with ap.run(...) as run: read run.run_ref after the call" },
  litellm: { entry: "instrument", framework: "litellm", hook: "proxy over litellm.completion / acompletion; a callback for calls outside a run", runRef: "with ap.run(...) as run: read run.run_ref after the call" },
  langchain: { entry: "airprompter", framework: "langchain", hook: "create_agent middleware, listed last", runRef: 'the agent\'s result: result["airprompter_run_ref"]' },
  langgraph: { entry: "airprompter_chat_model", framework: "langgraph", hook: "a wrapped chat model in the graph's nodes; ap.run around graph.invoke", runRef: "run.run_ref of the run you opened with ap.open_run (or ap.run)" },
  openai_agents: { entry: "govern_agent", framework: "openai-agents", hook: "a governed copy of the agent and every agent it hands off to (wrapped Model)", runRef: "with ap.run(...) as run: run.run_ref after Runner.run" },
  pydantic_ai: { entry: "AirPrompter", entryKind: "class", framework: "pydantic-ai", hook: "a capability in Agent(capabilities=[...])", runRef: 'each response\'s metadata: result.response.metadata["airprompter_run_ref"]' },
};

/** Which framework a peer or an extra serves, for the guides' install lines. */
const TS_PEERS_OF = { openai: ["openai"], anthropic: ["@anthropic-ai/sdk"], "ai-sdk": ["ai"], "openai-agents": ["@openai/agents"], langchain: ["langchain", "@langchain/core", "zod"], langgraph: ["@langchain/core", "langchain"], mastra: ["@mastra/core"], steps: [] };
const PY_EXTRA_OF = { openai: "openai", anthropic: "anthropic", litellm: "litellm", langchain: "langchain", langgraph: "langgraph", openai_agents: "openai-agents", pydantic_ai: "pydantic-ai" };

/** Docs the search and read tools serve: the customer pages, the READMEs, the contribution guide. */
function docFiles() {
  const files = ["README.md", "CONTRIBUTING.md", "sdk-typescript/README.md", "sdk-python/README.md", "cli/README.md", "examples/README.md", "conformance/frameworks/README.md"];
  for (const entry of readdirSync(join(root, "docs")).sort()) if (entry.endsWith(".md")) files.push(`docs/${entry}`);
  for (const entry of readdirSync(join(root, "examples")).sort()) {
    const path = `examples/${entry}/README.md`;
    if (existsSync(join(root, path))) files.push(path);
  }
  return files.filter((file) => existsSync(join(root, file)));
}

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
    return { id: `${id}-ts`, adapter: id, framework: spec.framework, language: "typescript", import: specifier, entry: spec.entry, source: sub.source, optionsType: spec.options, options: tsInterfaceOptions(optionsFile, spec.options), peers, hookPoint: spec.hook, runRef: spec.runRef };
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
    return { id: `${id.replace(/_/g, "-")}-py`, adapter: id, framework: spec.framework, language: "python", import: module, entry: spec.entry, source: found.source, positional: signature.positional, options: signature.keywords.map((k) => ({ name: k.name, optional: k.optional })), extra, extraRequires: extras[extra] ?? [], hookPoint: spec.hook, runRef: spec.runRef };
  });
  return { name: /^name\s*=\s*"([^"]+)"/m.exec(pyproject)[1], version, python: requires, modules, extras, adapters };
}

// ---------------------------------------------------------------- Stability, examples, CLI

function stabilityFacts() {
  const text = read("docs/stability.md");
  const promised = text.split("## What 1.0 promises")[1].split("## Outside the promise")[0];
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

// ---------------------------------------------------------------- Docs sections

function slug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

function docSections() {
  const sections = [];
  for (const file of docFiles()) {
    const lines = read(file).split("\n");
    const seen = new Map();
    let fence = false;
    let current = { id: file, path: file, anchor: "", title: "", level: 1, lines: [] };
    const flush = () => {
      const text = current.lines.join("\n").trim();
      if (text.length > 0 || current.title) sections.push({ id: current.id, path: current.path, anchor: current.anchor, title: current.title || file, level: current.level, text });
    };
    for (const line of lines) {
      if (/^\s*```/.test(line)) fence = !fence;
      const heading = fence ? null : /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (heading) {
        const base = slug(heading[2]);
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        const anchor = n === 0 ? base : `${base}-${n}`;
        const level = heading[1].length;
        if (level === 1) {
          current.title = heading[2].replace(/`/g, "");
          continue;
        }
        if (level <= 3) {
          flush();
          current = { id: `${file}#${anchor}`, path: file, anchor, title: heading[2].replace(/`/g, ""), level, lines: [] };
          continue;
        }
      }
      current.lines.push(line);
    }
    flush();
  }
  return sections;
}

// ---------------------------------------------------------------- The curated knowledge, bundled

/**
 * Everything under mcp/knowledge/ (guides, structures, rules, snippet text) and the package's own version, as one JSON
 * module the server imports. The server reads no file at run time, so it works bundled into a single file (a Lambda).
 */
function curatedBundle() {
  const base = "mcp/knowledge";
  const jsonDir = (dir) => readdirSync(join(root, base, dir)).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(read(`${base}/${dir}/${f}`)));
  const snippets = {};
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(join(root, dir)).sort()) {
      if (entry === "node_modules" || entry === "__pycache__" || entry.startsWith(".")) continue;
      const path = `${dir}/${entry}`;
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (statSync(join(root, path)).isDirectory()) walk(path, rel);
      else if (/\.(ts|py)$/.test(entry)) snippets[rel] = read(path);
    }
  };
  walk(`${base}/snippets`, "");
  return { $comment: "Generated by scripts/build-knowledge.mjs from mcp/knowledge/ and mcp/package.json. Do not edit.", mcpVersion: JSON.parse(read("mcp/package.json")).version, guides: jsonDir("frameworks"), structures: jsonDir("structures"), rules: jsonDir("rules"), snippets };
}

// ---------------------------------------------------------------- Write or check

function build() {
  const typescript = typescriptFacts();
  const python = pythonFacts();
  const facts = {
    $comment: "Generated by scripts/build-knowledge.mjs from this repository. Do not edit: run `node scripts/build-knowledge.mjs`.",
    sdkVersion: { typescript: typescript.version, python: python.version },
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
  const docs = { $comment: facts.$comment, sections: docSections() };
  return { "sdk-facts.json": `${JSON.stringify(facts, null, 2)}\n`, "sdk-docs.json": `${JSON.stringify(docs, null, 1)}\n`, "knowledge.json": `${JSON.stringify(curatedBundle(), null, 1)}\n` };
}

const outputs = build();
if (process.argv.includes("--check")) {
  let stale = 0;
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
