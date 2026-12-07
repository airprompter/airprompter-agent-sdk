/**
 * Content cannot drift from the repository: the generated SDK facts are what the generator writes now; every path a
 * guide, structure or rule cites exists (and its anchor); every adapter the SDK ships has a guide and every adapter
 * guide's adapter exists; every SDK name a snippet imports is exported by that subpath or listed in that module's
 * `__all__`; every snippet is shown somewhere; and the SDK's own code passes its own review: every snippet but the
 * "before" ones, and every example's integration file, yields no error or warning.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadKnowledge } from "../src/knowledge/load.js";
import { splitList } from "../src/review/engine.js";
import { callTool, toolContext } from "../src/server.js";
import { TOOLS } from "../src/tools/registry.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const knowledge = loadKnowledge();
const docIds = new Set(knowledge.docs.map((s) => s.id));

/** Every SDK import a TypeScript snippet makes, single or double quotes, one line or several. */
export function tsSdkImports(code: string): Array<{ specifier: string; names: string[] }> {
  return [...code.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["'](@airprompter\/agent-sdk[^"']*)["']/g)].map((m) => ({ specifier: m[2]!, names: m[1]!.split(",").map((raw) => raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!).filter(Boolean) }));
}

test("the generated SDK facts are current (build-knowledge --check)", () => {
  execFileSync(process.execPath, [join(repo, "scripts", "build-knowledge.mjs"), "--check"], { stdio: "pipe" });
});

test("knowledgeFor honesty: a warning on a pull request, a failure in the release gates, a pass on the release's own tag", (t) => {
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  const differs = (a: string, b: string) => spawnSync("git", ["-C", repo, "diff", "--quiet", a, b, "--", "sdk-typescript", "sdk-python", "protocol"]).status !== 0;
  // Newest first, by version (git's own order, not text): CI's mcp-unit checks out with fetch-depth 0, so tags are there.
  const tags = git("tag", "-l", "--sort=-v:refname", "sdk-typescript/v*").split("\n").filter(Boolean);
  const moved = tags.find((tag) => differs(tag, "HEAD"));
  if (!moved) return t.skip("no sdk-typescript/v* tag whose tree differs from HEAD in this checkout");
  const released = moved.slice("sdk-typescript/v".length);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(repo, "scripts", "build-knowledge.mjs"), "--check", ...args], { encoding: "utf8" });
  // A pull request after that release: a warning, not a failure.
  const warned = run("--tag-tree-only", released);
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stderr, new RegExp(`WARNING airprompter\\.knowledgeFor .* names ${released.replace(/\./g, "\\.")}, a released SDK`));
  // The release's own tagged commit (--head at that tag): knowledgeFor names it, so both modes pass.
  for (const mode of [[], ["--release"]]) {
    const tagged = run(...mode, "--tag-tree-only", released, "--head", moved);
    assert.equal(tagged.status, 0, tagged.stderr);
    assert.doesNotMatch(tagged.stderr, /WARNING|DISHONEST/);
  }
  // The release gates on that release's tag, with knowledgeFor left on an earlier release: a failure.
  const earlier = tags.find((tag, i) => i > tags.indexOf(moved) && differs(tag, moved));
  assert.ok(earlier, "an earlier sdk-typescript tag");
  const stale = run("--release", "--tag-tree-only", earlier.slice("sdk-typescript/v".length), "--head", moved);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /DISHONEST .* an earlier published release than the one being released/);
  // Without a release tag at HEAD, --release falls back to the tree comparison: this tree has moved past it.
  if (!git("tag", "--points-at", "HEAD", "-l", "sdk-typescript/v*").trim()) assert.equal(run("--release", "--tag-tree-only", released).status, 1);
  // A version with no tag (the release being prepared) passes in both modes.
  for (const mode of [[], ["--release"]]) assert.equal(run(...mode, "--tag-tree-only", "99.0.0").status, 0);
});

test("every cited path exists, and every cited anchor is a docs section", () => {
  const cited = [
    ...knowledge.guides.flatMap((g) => g.citations.map((c) => [g.id, c] as const)),
    ...knowledge.structures.flatMap((s) => [...s.citations, ...s.sdkRequired.map((r) => r.source)].map((c) => [s.id, c] as const)),
    ...knowledge.rules.map((r) => [r.id, r.source] as const),
  ];
  for (const [owner, citation] of cited) {
    const [path, anchor] = citation.split("#");
    assert.ok(existsSync(join(repo, path!)), `${owner}: ${path} does not exist`);
    if (anchor) assert.ok(docIds.has(citation), `${owner}: no section ${citation}`);
  }
  for (const guide of knowledge.guides) for (const id of guide.docs) assert.ok(docIds.has(id), `${guide.id}: docs id ${id}`);
});

test("every adapter the SDK ships has a guide, and every adapter guide's adapter exists", () => {
  const facts = [...knowledge.facts.typescript.adapters, ...knowledge.facts.python.adapters];
  for (const fact of facts) {
    const guide = knowledge.guides.find((g) => g.adapter === fact.id);
    const fallback = knowledge.guides.find((g) => g.kind === "fallback" && g.framework === fact.framework && g.language === fact.language);
    assert.ok(guide, fallback ? `${fact.import} now ships: convert mcp/knowledge/frameworks/${fallback.id}.md from fallback to adapter (kind: adapter, adapter: ${fact.id}, its snippets)` : `${fact.import} has no guide in mcp/knowledge/frameworks/ (CONTRIBUTING.md › Adding a framework adapter)`);
    assert.equal(guide.language, fact.language, fact.id);
    assert.equal(guide.framework, fact.framework, fact.id);
    assert.equal(guide.id, fact.id, "a guide's id is its adapter's id");
  }
  for (const guide of knowledge.guides) {
    if (guide.kind === "adapter") assert.ok(facts.some((f) => f.id === guide.adapter), `${guide.id}: adapter ${guide.adapter} is not in the SDK`);
    else assert.equal(guide.adapter, undefined, `${guide.id}: a fallback names no adapter`);
  }
});

test("guides name rules, related guides and snippets that exist; every snippet is shown somewhere", () => {
  const rules = new Set(knowledge.rules.map((r) => r.id));
  const guides = new Set(knowledge.guides.map((g) => g.id));
  const shown = new Set<string>(["ts/root/airprompter.dev.ts", "py/root/airprompter_dev.py"]); // plan_integration adds the dev roots to every plan
  for (const guide of knowledge.guides) {
    for (const id of guide.rules) assert.ok(rules.has(id), `${guide.id}: rule ${id}`);
    for (const id of guide.related) assert.ok(guides.has(id), `${guide.id}: related ${id}`);
    for (const f of guide.files) shown.add(f.path);
  }
  for (const s of knowledge.structures) for (const f of [...s.files.typescript, ...s.files.python]) shown.add(f.path);
  for (const path of knowledge.snippets.keys()) assert.ok(shown.has(path), `snippet ${path} is shown by no guide or structure`);
});

test("the TypeScript import reader takes single quotes and imports over several lines", () => {
  assert.deepEqual(tsSdkImports("import {\n  airprompter,\n  type X as Y,\n} from '@airprompter/agent-sdk/frameworks/langchain';"), [{ specifier: "@airprompter/agent-sdk/frameworks/langchain", names: ["airprompter", "X"] }]);
});

test("every SDK name a snippet imports is exported by that subpath (TypeScript) or in that module's __all__ (Python)", () => {
  const subpaths = new Map(knowledge.facts.typescript.subpaths.map((s) => [s.specifier, new Set([...s.values, ...s.types])]));
  const modules = new Map(knowledge.facts.python.modules.map((m) => [m.module, new Set(m.all)]));
  let checked = 0;
  for (const [path, code] of knowledge.snippets) {
    if (path.endsWith(".ts")) {
      for (const { specifier, names } of tsSdkImports(code)) {
        const exported = subpaths.get(specifier);
        assert.ok(exported, `${path}: ${specifier} is not a subpath`);
        for (const name of names) {
          assert.ok(exported.has(name), `${path}: ${specifier} does not export ${name}`);
          checked += 1;
        }
      }
    } else {
      for (const m of code.matchAll(/^from\s+(airprompter_agent[\w.]*)\s+import\s+\(?([^\n)]+)\)?$/gm)) {
        const all = modules.get(m[1]!);
        assert.ok(all, `${path}: ${m[1]} has no __all__`);
        for (const raw of m[2]!.split(",")) {
          const name = raw.trim().split(/\s+as\s+/)[0]!;
          if (!name) continue;
          assert.ok(all.has(name), `${path}: ${m[1]}.__all__ does not list ${name}`);
          checked += 1;
        }
      }
    }
  }
  assert.ok(checked > 40, `checked ${checked} imported names`);
});

test("the SDK's own code passes its own review: no error or warning on any snippet (but 'before') or example; no excerpt over-redacted", () => {
  const ctx = toolContext();
  const review = TOOLS.find((t) => t.name === "review_integration")!;
  const files: Array<{ path: string; code: string; manifest?: string }> = [];
  for (const [path, code] of knowledge.snippets) files.push({ path, code });
  for (const dir of readdirSync(join(repo, "examples"))) {
    const at = join(repo, "examples", dir);
    const manifestPath = ["package.json", "pyproject.toml"].map((f) => join(at, f)).find(existsSync);
    for (const f of ["agent.ts", "agent.py", "worker.py"]) {
      if (existsSync(join(at, f))) files.push({ path: `examples/${dir}/${f}`, code: readFileSync(join(at, f), "utf8"), ...(manifestPath ? { manifest: readFileSync(manifestPath, "utf8").slice(0, 16 * 1024) } : {}) });
    }
  }
  assert.ok(files.length > 40, `${files.length} files`);
  const failures: string[] = [];
  const overRedacted: string[] = [];
  for (const file of files) {
    const out = callTool(review, { code: file.code, ...(file.manifest ? { manifest: file.manifest } : {}) }, ctx).structuredContent as { findings: Array<{ ruleId: string; severity: string; line: number; excerpt: string }> };
    for (const f of out.findings) {
      if (f.severity !== "info" && !/before/.test(file.path)) failures.push(`${file.path}:${f.line} ${f.ruleId}`);
      // The SDK's own code holds no key: a redaction in any other rule's excerpt hides code the reader needs.
      if (f.ruleId !== "sdk.no-key-literal" && f.excerpt.includes("…redacted")) overRedacted.push(`${file.path}:${f.line} ${f.ruleId}: ${f.excerpt}`);
    }
  }
  assert.deepEqual(failures, []);
  assert.deepEqual(overRedacted, []);
});

test("every snippet that pins AirPrompter's production root writes the key both SDKs pin (HOSTED_ROOTS.prod)", () => {
  const { x, y, kty, crv } = knowledge.facts.productionRoot;
  let pinned = 0;
  for (const [path, code] of knowledge.snippets) {
    if (!/PRODUCTION_ROOT\s*=/.test(code)) continue;
    pinned += 1;
    const literal = /PRODUCTION_ROOT\s*=\s*\{([^}]*)\}/.exec(code)?.[1] ?? "";
    for (const [k, v] of Object.entries({ kty, crv, x, y })) assert.match(literal, new RegExp(`["']?${k}["']?\\s*:\\s*["']${v}["']`), `${path}: ${k}`);
  }
  assert.ok(pinned >= 2, "both composition roots pin it");
});

/** Whether a file imports `entry` from `module` (TypeScript `import { … } from`, Python `from … import …`). */
function importsEntry(text: string, module: string, entry: string, language: "typescript" | "python"): boolean {
  const escaped = module.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const pattern = language === "typescript" ? new RegExp(`import\\s*\\{[^}]*\\b${entry}\\b[^}]*\\}\\s*from\\s*["']${escaped}["']`) : new RegExp(`^from\\s+${escaped}\\s+import\\s+[^\\n]*\\b${entry}\\b`, "m");
  return pattern.test(text);
}

/** The argument texts of each `entry(` call in `text`, split at top-level commas (calls, objects and strings kept whole). */
function callsOf(text: string, entry: string): string[][] {
  const out: string[][] = [];
  for (const match of text.matchAll(new RegExp(`(?<![\\w.])${entry}\\(`, "g"))) {
    let depth = 1;
    let i = match.index! + match[0].length;
    const start = i;
    for (; i < text.length && depth > 0; i += 1) {
      if ("([{".includes(text[i]!)) depth += 1;
      else if (")]}".includes(text[i]!)) depth -= 1;
    }
    out.push(splitList(text.slice(start, i - 1)));
  }
  return out;
}

test("every adapter call a snippet or guide makes matches the signatures table: ap, what it wraps, then slot or slots", () => {
  let checked = 0;
  const perRow = new Map<string, number>();
  for (const language of ["typescript", "python"] as const) {
    const texts = [...knowledge.snippets].filter(([path]) => (language === "typescript" ? path.endsWith(".ts") : path.endsWith(".py"))).map(([path, code]) => [path, code] as const);
    for (const g of knowledge.guides.filter((guide) => guide.language === language)) texts.push([`guide ${g.id}`, [g.summary, g.seam, ...g.steps, ...g.traps].join("\n")] as const);
    for (const [key, row] of Object.entries(knowledge.facts.adapterSignatures[language])) {
      perRow.set(`${language}:${key}`, perRow.get(`${language}:${key}`) ?? 0);
      for (const [where, text] of texts) {
        if (where.startsWith("guide") ? !knowledge.guides.some((g) => `guide ${g.id}` === where && g.adapter && knowledge.facts.adapterSignatures[language][[...knowledge.facts.typescript.adapters, ...knowledge.facts.python.adapters].find((a) => a.id === g.adapter)!.adapter] === row) : !importsEntry(text, row.module, row.entry, language)) continue;
        for (const args of callsOf(text, row.entry)) {
          if (args.length === 0 || args.every((a) => a === "..." || a === "…")) continue; // a bare mention, as in `instrument(...)`
          assert.equal(args[0], "ap", `${where}: ${row.entry} takes ap first (${args.join(", ")})`);
          if (language === "typescript") {
            assert.equal(args.length, row.positional.length + 1, `${where}: ${row.entry}(${args.join(", ")}) has ${row.positional.join(", ")}, then one options object`);
            assert.match(args.at(-1)!, new RegExp(`^\\{\\s*${row.option}\\b`), `${where}: ${row.entry} takes ${row.option}`);
          } else {
            const positional = args.filter((a) => !/^\w+\s*=(?!=)/.test(a));
            assert.equal(positional.length, row.positional.length, `${where}: ${row.entry}(${args.join(", ")}) has ${row.positional.join(", ")}, then keywords`);
            assert.ok(args.some((a) => new RegExp(`^${row.option}\\s*=`).test(a)), `${where}: ${row.entry} takes ${row.option}=`);
          }
          checked += 1;
          perRow.set(`${language}:${key}`, perRow.get(`${language}:${key}`)! + 1);
        }
      }
    }
  }
  assert.ok(checked >= 20, `checked ${checked} calls`);
  for (const [row, n] of perRow) assert.ok(n >= 1, `no snippet or guide calls the ${row} adapter, so its signature is unchecked`);
});

test("every adapter guide but steps serves its signature", () => {
  const ctx = toolContext();
  const guide = TOOLS.find((t) => t.name === "get_framework_guide")!;
  for (const g of knowledge.guides.filter((x) => x.kind === "adapter" && x.framework !== "steps")) {
    const out = callTool(guide, { id: g.id, includeCode: false }, ctx).structuredContent as { adapter?: { signature?: string } };
    assert.ok(out.adapter?.signature, `${g.id} has no adapter.signature`);
  }
});
