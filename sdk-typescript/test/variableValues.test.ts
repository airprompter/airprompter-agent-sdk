/**
 * `protocol/vectors/variable-values.json` (0.4.5): the Steps core's `normalizeVariableValue` agrees with every case,
 * and the AirPrompter service's run-start check runs the same file.
 *
 * @example
 * ```sh
 * node --import tsx --test test/variableValues.test.ts
 * ```
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { VARIABLE_TYPES, normalizeVariableValue, valueText, variableValueMessage } from "../packages/sdk/src/frameworks/steps/index.js";
import type { VariableType } from "../packages/sdk/src/frameworks/steps/index.js";

type Expected = { text: string } | { absent: true } | { refused: string };
const vectors = JSON.parse(readFileSync(new URL("../../protocol/vectors/variable-values.json", import.meta.url), "utf8")) as { types: string[]; cases: Array<{ name: string; type: VariableType; value: string; expected: Expected }> };

test("variable-values.json: normalizeVariableValue agrees on every case", () => {
  assert.deepEqual([...VARIABLE_TYPES], vectors.types);
  for (const c of vectors.cases) {
    const got = normalizeVariableValue(c.type, c.value);
    const as: Expected = !got.ok ? { refused: got.reason } : got.absent ? { absent: true } : { text: got.text };
    assert.deepEqual(as, c.expected, `${c.type} ${JSON.stringify(c.value)}: ${c.name}`);
  }
});

test("an absent type is text; every refusal has a message naming the variable", () => {
  assert.deepEqual(normalizeVariableValue(undefined, " x "), { ok: true, text: " x " });
  for (const reason of new Set(vectors.cases.flatMap((c) => ("refused" in c.expected ? [c.expected.refused] : [])))) {
    assert.match(variableValueMessage("launch_date", reason as never), /^launch_date needs .+\.$/);
  }
});

test("valueText: what a platform hands over, as the text the check reads", () => {
  assert.equal(valueText(150), "150");
  assert.equal(valueText(true), "true");
  assert.equal(valueText(new Date("2026-11-29T10:00:00Z")), "2026-11-29T10:00:00.000Z");
  assert.equal(valueText({ toJSON: () => "2026-11-29T10:00:00.000-05:00" }), "2026-11-29T10:00:00.000-05:00", "a Luxon DateTime (n8n) is its ISO text, not quoted JSON");
  assert.equal(valueText({ a: 1 }), '{"a":1}');
});
