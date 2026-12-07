/**
 * Content cannot drift from the repository: the generated JSON is what the generator writes now; every path a guide,
 * structure or rule cites exists (and its anchor); every adapter the SDK ships has a guide and every adapter guide's
 * adapter exists; every SDK name a snippet imports is exported by that subpath or listed in that module's `__all__`;
 * every snippet is shown somewhere.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadKnowledge } from "../src/knowledge/load.js";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const knowledge = loadKnowledge();
const docIds = new Set(knowledge.docs.map((s) => s.id));

test("the generated facts, docs and knowledge bundle are current (build-knowledge --check)", () => {
  execFileSync(process.execPath, [join(repo, "scripts", "build-knowledge.mjs"), "--check"], { stdio: "pipe" });
});

test("every cited path exists, and every cited anchor is a docs section", () => {
  const cited = [...knowledge.guides.flatMap((g) => g.citations.map((c) => [g.id, c] as const)), ...knowledge.structures.flatMap((s) => s.citations.map((c) => [s.id, c] as const)), ...knowledge.rules.map((r) => [r.id, r.source] as const)];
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
    assert.ok(guide, `${fact.import} has no guide in mcp/knowledge/frameworks/ (CONTRIBUTING.md › Adding a framework adapter)`);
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
  const shown = new Set<string>();
  for (const guide of knowledge.guides) {
    for (const id of guide.rules) assert.ok(rules.has(id), `${guide.id}: rule ${id}`);
    for (const id of guide.related) assert.ok(guides.has(id), `${guide.id}: related ${id}`);
    for (const f of guide.files) shown.add(f.path);
  }
  for (const s of knowledge.structures) for (const f of [...s.files.typescript, ...s.files.python]) shown.add(f.path);
  for (const path of knowledge.snippets.keys()) assert.ok(shown.has(path), `snippet ${path} is shown by no guide or structure`);
});

test("every SDK name a snippet imports is exported by that subpath (TypeScript) or in that module's __all__ (Python)", () => {
  const subpaths = new Map(knowledge.facts.typescript.subpaths.map((s) => [s.specifier, new Set([...s.values, ...s.types])]));
  const modules = new Map(knowledge.facts.python.modules.map((m) => [m.module, new Set(m.all)]));
  let checked = 0;
  for (const [path, code] of knowledge.snippets) {
    if (path.endsWith(".ts")) {
      for (const m of code.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"(@airprompter\/agent-sdk[^"]*)"/g)) {
        const exported = subpaths.get(m[2]!);
        assert.ok(exported, `${path}: ${m[2]} is not a subpath`);
        for (const raw of m[1]!.split(",")) {
          const name = raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!;
          if (name) {
            assert.ok(exported.has(name), `${path}: ${m[2]} does not export ${name}`);
            checked += 1;
          }
        }
      }
    } else {
      for (const m of code.matchAll(/^from\s+(airprompter_agent[\w.]*)\s+import\s+([^\n]+)$/gm)) {
        const all = modules.get(m[1]!);
        assert.ok(all, `${path}: ${m[1]} has no __all__`);
        for (const raw of m[2]!.split(",")) {
          const name = raw.trim().split(/\s+as\s+/)[0]!;
          assert.ok(all.has(name), `${path}: ${m[1]}.__all__ does not list ${name}`);
          checked += 1;
        }
      }
    }
  }
  assert.ok(checked > 40, `checked ${checked} imported names`);
});
