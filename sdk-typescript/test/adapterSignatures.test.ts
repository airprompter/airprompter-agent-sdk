/**
 * Every framework adapter's entry point follows one rule (CONTRIBUTING.md ›
 * Adding a framework adapter): `ap` and the object it wraps, in order, then
 * an options object carrying `slot` (no name to route by) or `slots` (the
 * framework names the step), never both. The table is
 * `conformance/frameworks/adapter-signatures.json`, which the Python suite
 * checks too; a new adapter adds its row, or this test fails. The old rc.8
 * orders throw when the adapter is built, not at the first model call.
 *
 *   $ node --import tsx --test test/adapterSignatures.test.ts
 */

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import ts from "typescript-api";

import { airprompterChatModel } from "../packages/sdk/src/frameworks/langgraph.js";
import { instrument as instrumentAnthropic } from "../packages/sdk/src/frameworks/anthropic.js";
import { instrument } from "../packages/sdk/src/frameworks/openai.js";

type Row = { module: string; entry: string; positional: string[]; option: "slot" | "slots"; required: boolean };

const ROOT = join(import.meta.dirname, "..", "..");
const FRAMEWORKS = join(ROOT, "sdk-typescript", "packages", "sdk", "src", "frameworks");
const EXPORTS = (JSON.parse(readFileSync(join(ROOT, "sdk-typescript", "packages", "sdk", "package.json"), "utf8")) as { exports: Record<string, unknown> }).exports;
const TABLE = JSON.parse(readFileSync(join(ROOT, "conformance", "frameworks", "adapter-signatures.json"), "utf8")) as { typescript: Record<string, Row> };

test("every adapter has a row, and each entry point takes its positional arguments, then options with `slot` or `slots`", () => {
  const adapters = readdirSync(FRAMEWORKS).filter((name) => (name.endsWith(".ts") && !/\.(test|d)\.ts$/.test(name)) || existsSync(join(FRAMEWORKS, name, "index.ts"))).map((name) => name.replace(/\.ts$/, "")).filter((name) => name !== "contract" && name !== "steps").sort(); // steps is the Zapier and n8n step core, not an adapter
  // A second entry point in one adapter has its own row, keyed `<file>#<entry>`.
  assert.deepEqual(adapters, [...new Set(Object.keys(TABLE.typescript).map((key) => key.split("#")[0]!))].sort(), "a new adapter adds its row to adapter-signatures.json");
  for (const [key, row] of Object.entries(TABLE.typescript)) {
    const adapter = key.split("#")[0]!;
    assert.ok(!key.includes("#") || key.split("#")[1] === row.entry, `${key}: the key names its entry`);
    assert.equal(row.module, `@airprompter/agent-sdk/frameworks/${adapter}`, `${key}: the row names its subpath`);
    assert.ok(EXPORTS[row.module.replace("@airprompter/agent-sdk", ".")], `${key}: ${row.module} is in package.json exports`);
    // An adapter is a file or a folder (`frameworks/<name>/index.ts`), as CONTRIBUTING allows.
    const file = existsSync(join(FRAMEWORKS, `${adapter}.ts`)) ? join(FRAMEWORKS, `${adapter}.ts`) : join(FRAMEWORKS, adapter, "index.ts");
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const declarations = source.statements.filter(ts.isFunctionDeclaration).filter((node) => node.name?.text === row.entry);
    const entry = declarations.find((node) => node.body !== undefined);
    assert.ok(entry && entry.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword), `${adapter}: exports ${row.entry} as an \`export function\``);
    // Each overload a caller sees takes the same order as the implementation.
    for (const declaration of declarations) {
      const names = declaration.parameters.map((parameter) => parameter.name.getText(source));
      assert.deepEqual(names, [...row.positional, "options"], `${adapter}: ${row.entry}(${row.positional.join(", ")}, options)`);
    }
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
  for (const wire of [instrument, instrumentAnthropic]) assert.throws(() => (wire as (...args: unknown[]) => unknown)(client, ap, { slot: "s" }), { name: "TypeError", message: /instrument\(ap, client/ });
  // The right order stays quiet, even for a client that answers every property (a Proxy, a mock).
  const anything: object = new Proxy(() => undefined, { get: () => () => undefined });
  assert.doesNotThrow(() => instrument(ap as never, anything));
  const model = { invoke: () => undefined };
  assert.throws(() => (airprompterChatModel as (...args: unknown[]) => unknown)(ap, { slots: "s" }, model), { name: "TypeError", message: /airprompterChatModel\(ap, model, \{ slots \}\)/ });
});
