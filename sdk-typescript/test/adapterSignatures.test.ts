/**
 * Every framework adapter's entry point follows one rule (CONTRIBUTING.md ›
 * Adding a framework adapter): `ap` and the object it wraps, in order, then
 * an options object carrying `slot` (no name to route by) or `slots` (the
 * framework names the step), never both. The table is
 * `conformance/frameworks/adapter-signatures.json`, which the Python suite
 * checks too; a new adapter adds its row, or this test fails. The old rc.8
 * orders throw at the call, not at the first model call.
 *
 *   $ node --import tsx --test test/adapterSignatures.test.ts
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import ts from "typescript-api";

import { airprompterChatModel } from "../packages/sdk/src/frameworks/langgraph.js";
import { instrument } from "../packages/sdk/src/frameworks/openai.js";

type Row = { entry: string; positional: string[]; option: "slot" | "slots"; required: boolean };

const ROOT = join(import.meta.dirname, "..", "..");
const FRAMEWORKS = join(ROOT, "sdk-typescript", "packages", "sdk", "src", "frameworks");
const TABLE = JSON.parse(readFileSync(join(ROOT, "conformance", "frameworks", "adapter-signatures.json"), "utf8")) as { typescript: Record<string, Row> };

test("every adapter has a row, and each entry point takes its positional arguments, then options with `slot` or `slots`", () => {
  const adapters = readdirSync(FRAMEWORKS).map((name) => name.replace(/\.ts$/, "")).filter((name) => name !== "contract" && name !== "steps").sort();
  assert.deepEqual(adapters, Object.keys(TABLE.typescript).sort(), "a new adapter adds its row to adapter-signatures.json");
  for (const [adapter, row] of Object.entries(TABLE.typescript)) {
    const source = ts.createSourceFile(`${adapter}.ts`, readFileSync(join(FRAMEWORKS, `${adapter}.ts`), "utf8"), ts.ScriptTarget.Latest, true);
    const entry = source.statements.filter(ts.isFunctionDeclaration).find((node) => node.name?.text === row.entry && node.body !== undefined);
    assert.ok(entry, `${adapter}: exports ${row.entry}`);
    const names = entry.parameters.map((parameter) => parameter.name.getText(source));
    assert.deepEqual(names, [...row.positional, "options"], `${adapter}: ${row.entry}(${row.positional.join(", ")}, options)`);
    const optionsType = entry.parameters.at(-1)!.type!;
    assert.ok(ts.isTypeReferenceNode(optionsType), `${adapter}: options is a named interface`);
    const declared = source.statements.filter(ts.isInterfaceDeclaration).find((node) => node.name.text === optionsType.typeName.getText(source));
    assert.ok(declared, `${adapter}: options interface in the file`);
    const members = new Map(declared.members.filter(ts.isPropertySignature).map((member) => [member.name.getText(source), member]));
    const other = row.option === "slot" ? "slots" : "slot";
    assert.ok(members.has(row.option), `${adapter}: options carry \`${row.option}\``);
    assert.ok(!members.has(other), `${adapter}: never \`${other}\` beside \`${row.option}\``);
    assert.equal(members.get(row.option)!.questionToken === undefined, row.required, `${adapter}: \`${row.option}\` is ${row.required ? "required" : "optional"}`);
    const type = members.get(row.option)!.type!.getText(source).replace(/\s+/g, " ");
    assert.equal(type, row.option === "slot" ? "string" : "string | Readonly<Record<string, string>>", `${adapter}: \`${row.option}\` has the rule's type`);
  }
});

test("the rc.8 argument orders throw a TypeError naming the new order", () => {
  const ap = { openRun: () => undefined, observe: () => undefined, log: () => undefined };
  const client = { chat: { completions: { create: () => undefined } } };
  assert.throws(() => (instrument as (...args: unknown[]) => unknown)(client, ap, { slot: "s" }), { name: "TypeError", message: /instrument\(ap, client/ });
  const model = { invoke: () => undefined };
  assert.throws(() => (airprompterChatModel as (...args: unknown[]) => unknown)(ap, { slots: "s" }, model), { name: "TypeError", message: /airprompterChatModel\(ap, model, \{ slots \}\)/ });
});
