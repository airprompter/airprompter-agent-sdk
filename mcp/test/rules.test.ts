/**
 * Every review rule proves itself on its own fixtures: the failing one yields a finding for that rule, the passing one
 * none. Plus the engine's own cases: list splitting, applicability, and manifest rules without a manifest.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { loadKnowledge } from "../src/knowledge/load.js";
import { applies, reviewCode, splitList } from "../src/review/engine.js";

const knowledge = loadKnowledge();

for (const rule of knowledge.rules) {
  test(`rule ${rule.id}: its failing fixture fails and its passing fixture passes`, () => {
    const frameworks = rule.appliesTo.frameworks.includes("*") ? [] : [rule.appliesTo.frameworks[0]!];
    for (const [kind, fixture] of Object.entries(rule.fixtures)) {
      assert.ok(rule.appliesTo.languages.includes(fixture.language), `${kind} fixture is in a language the rule applies to`);
      const input = rule.target === "manifest" ? { code: "x", manifest: fixture.code } : { code: fixture.code };
      const report = reviewCode([rule], { ...input, language: fixture.language, frameworks });
      const hits = report.findings.filter((f) => f.ruleId === rule.id);
      assert.deepEqual(report.checked, [rule.id], `${kind}: the rule ran`);
      if (kind === "failing") assert.ok(hits.length > 0, `failing fixture produced no finding`);
      else assert.equal(hits.length, 0, `passing fixture produced ${JSON.stringify(hits)}`);
    }
  });
}

test("every rule names a cited source the docs have and a limit", () => {
  const ids = new Set(knowledge.docs.map((s) => s.id));
  for (const rule of knowledge.rules) {
    assert.ok(ids.has(rule.source) || knowledge.docs.some((s) => s.path === rule.source), `${rule.id}: ${rule.source}`);
    assert.ok(rule.limits.length > 10, rule.id);
  }
});

test("splitList keeps calls, objects and strings whole", () => {
  assert.deepEqual(splitList(' a(1, 2), { b: [3, 4] }, "c,d", e '), ["a(1, 2)", "{ b: [3, 4] }", '"c,d"', "e"]);
});

test("a rule for another language or framework is not applicable; a manifest rule with no manifest could not be checked", () => {
  const rule = knowledge.rules.find((r) => r.id === "langchain.middleware-last")!;
  assert.equal(applies(rule, { code: "", language: "typescript", frameworks: ["mastra"] }), false);
  const report = reviewCode(knowledge.rules, { code: "const a = 1;", language: "typescript", frameworks: [] });
  assert.ok(report.notApplicable.includes("langchain.middleware-last"));
  assert.ok(report.couldNotCheck.some((c) => c.ruleId === "sdk.one-version"));
});
