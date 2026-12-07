/**
 * Every review rule proves itself on its own fixtures: the failing one yields a finding for that rule, the passing one
 * none. Plus the engine's own cases: list splitting, applicability, and manifest rules without a manifest.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { existsSync } from "node:fs";

import { loadKnowledge } from "../src/knowledge/load.js";
import { applies, blankComments, redact, reviewCode, splitList } from "../src/review/engine.js";

const knowledge = loadKnowledge();

for (const rule of knowledge.rules) {
  test(`rule ${rule.id}: its failing fixture fails and its passing fixture passes`, () => {
    const frameworks = rule.appliesTo.frameworks.includes("*") ? [] : [rule.appliesTo.frameworks[0]!];
    for (const [kind, fixture] of Object.entries(rule.fixtures)) {
      assert.ok(rule.appliesTo.languages.includes(fixture.language), `${kind} fixture is in a language the rule applies to`);
      const input = rule.target === "manifest" ? { code: "x", manifest: fixture.code } : { code: fixture.code, ...(fixture.manifest ? { manifest: fixture.manifest } : {}) };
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
    assert.ok(ids.has(rule.source) || existsSync(new URL(`../../${rule.source}`, import.meta.url)), `${rule.id}: ${rule.source}`);
    if (!rule.source.includes(".md")) assert.ok(rule.verifiedAgainst, `${rule.id}: a source that is not a docs page names what was verified there`);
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

test("comments and docstrings are blanked, offsets kept; strings stay", () => {
  const ts = 'const url = "http://x"; // pinned: no\n/* pinned\n */ const k = 1;';
  const blanked = blankComments(ts, "typescript");
  assert.equal(blanked.length, ts.length);
  assert.equal(blanked.split("\n").length, ts.split("\n").length);
  assert.match(blanked, /"http:\/\/x"/);
  assert.doesNotMatch(blanked, /pinned/);
  const py = '"""Module docstring: root pinned."""\nx = f"""{a} pinned"""  # pinned\n';
  const pyBlank = blankComments(py, "python");
  assert.equal(pyBlank.length, py.length);
  assert.equal((pyBlank.match(/pinned/g) ?? []).length, 1, "the expression string stays, the docstring and the comment go");
});

test("a comment cannot satisfy root-pinned, and a root from the composition root is checked there", () => {
  const rule = knowledge.rules.find((r) => r.id === "sdk.root-pinned")!;
  const commented = reviewCode([rule], { code: "// root: { pinned: KEY }\nconst ap = await AirPrompterAgent.start({ root: fromConfig() });", language: "typescript", frameworks: [] });
  assert.equal(commented.findings.length, 1);
  const spread = reviewCode([rule], { code: "const ap = await AirPrompterAgent.start({ ...airprompterOptions(), sync: { mode: \"on_invoke\" } });", language: "typescript", frameworks: [] });
  assert.equal(spread.findings.length, 0);
});

test("excerpts come from the comment-blanked text and never repeat a key", () => {
  const rule = knowledge.rules.find((r) => r.id === "sdk.no-key-literal")!;
  const code = 'const ap = await AirPrompterAgent.start({ apiKey: "apa_live_SECRETSECRET1", root }); // apa_live_INCOMMENT99';
  const report = reviewCode([rule], { code, language: "typescript", frameworks: [] });
  assert.equal(report.findings.length, 1);
  const excerpt = report.findings[0]!.excerpt;
  assert.doesNotMatch(excerpt, /SECRET|INCOMMENT/);
  assert.match(excerpt, /…redacted/);
  const py = reviewCode([rule], { code: 'start(api_key="not-an-apa-but-secret-123")', language: "python", frameworks: [] });
  assert.doesNotMatch(JSON.stringify(py), /not-an-apa-but-secret/);
});

test("redaction: quoted key names, Python string prefixes and escaped quotes, through any rule's excerpt", () => {
  const cases: Array<[string, "typescript" | "python"]> = [
    ['const ap = await AirPrompterAgent.start({ "apiKey": "LEAKED-quoted-name-1234", root: cfg() });', "typescript"],
    ['ap = AirPrompterAgent.start(api_key=r"LEAKED-raw-prefix-1234", root=cfg())', "python"],
    ['ap = AirPrompterAgent.start(api_key=b"LEAKED-bytes-1234", root=cfg())', "python"],
    ['const ap = await AirPrompterAgent.start({ apiKey: "LEAKED-escaped\\"quote-1234", root: cfg() });', "typescript"],
  ];
  const leaky = knowledge.rules.filter((r) => ["sdk.root-pinned", "sdk.no-key-literal"].includes(r.id));
  for (const [code, language] of cases) {
    const report = reviewCode(leaky, { code, language, frameworks: [] });
    assert.ok(report.findings.some((f) => f.ruleId === "sdk.root-pinned"), `${code}: root-pinned shows the line`);
    assert.ok(report.findings.some((f) => f.ruleId === "sdk.no-key-literal"), `${code}: the key literal is found`);
    assert.doesNotMatch(JSON.stringify(report), /LEAKED/, code);
  }
});

test("redaction on key lines: the key's value is replaced, however it reaches the line", () => {
  const rule = knowledge.rules.find((r) => r.id === "sdk.root-pinned")!;
  const cases: Array<[string, "typescript" | "python"]> = [
    ['ap = AirPrompterAgent.start(api_key="""LEAKED-triple-1234""", root=cfg())', "python"],
    ['const ap = await AirPrompterAgent.start({ apiKey: cfg.k ?? "LEAKED-fallback-1234", root: cfg() });', "typescript"],
    ['ap = AirPrompterAgent.start(api_key=os.getenv("K", "LEAKED-default-1234"), root=cfg())', "python"],
    ['const ap = await AirPrompterAgent.start({ headers: { "api-key": "LEAKED-header-1234" }, root: cfg() });', "typescript"],
    ['const ap = await AirPrompterAgent.start({ apiKey: String("LEAKED-wrapped-1234"), root: cfg() });', "typescript"],
  ];
  for (const [code, language] of cases) {
    const report = reviewCode([rule], { code, language, frameworks: [] });
    assert.equal(report.findings.length, 1, code);
    assert.doesNotMatch(JSON.stringify(report), /LEAKED/, code);
  }
  const keyRule = knowledge.rules.find((r) => r.id === "sdk.no-key-literal")!;
  assert.equal(reviewCode([keyRule], { code: 'start(api_key="""a-triple-quoted-secret""")', language: "python", frameworks: [] }).findings.length, 1, "the rule reads triple quotes");
});

test("adapter argument order: a first argument with commas inside is read whole", () => {
  const rule = knowledge.rules.find((r) => r.id === "sdk.adapter-argument-order")!;
  const run = (code: string, language: "typescript" | "python") => reviewCode([rule], { code, language, frameworks: ["openai"] }).findings.length;
  assert.equal(run("const c = instrument(new OpenAI({ apiKey: k, baseURL: u }), ap, { slot: \"s\" });", "typescript"), 1);
  assert.equal(run("const c = instrument(ap, new OpenAI({ apiKey: k, baseURL: u }), { slot: \"s\" });", "typescript"), 0);
  assert.equal(run("c = instrument(OpenAI(api_key=k, base_url=u), ap, slot=\"s\")", "python"), 1);
  assert.equal(run("c = instrument(ap, OpenAI(api_key=k, base_url=u), slot=\"s\")", "python"), 0);
});

test("redaction is scoped to the key's value: names, indexes and other literals on the line stay", () => {
  const rule = knowledge.rules.find((r) => r.id === "sdk.root-pinned")!;
  const excerpt = (code: string, language: "typescript" | "python") => reviewCode([rule], { code, language, frameworks: [] }).findings[0]!.excerpt;
  assert.match(excerpt('const ap = await AirPrompterAgent.start({ apiKey: key, baseUrl: "https://api.example.com", root: cfg() });', "typescript"), /https:\/\/api\.example\.com/);
  assert.match(excerpt('ap = AirPrompterAgent.start(api_key=os.environ["AIRPROMPTER_AGENT_KEY"], root=cfg())', "python"), /"AIRPROMPTER_AGENT_KEY"/);
  const fallback = excerpt('ap = AirPrompterAgent.start(api_key=os.environ.get("AIRPROMPTER_AGENT_KEY", "sk-LEAKED-default-123"), root=cfg())', "python");
  assert.match(fallback, /"AIRPROMPTER_AGENT_KEY"/);
  assert.doesNotMatch(fallback, /LEAKED/);
  assert.equal(redact('api_key = """unterminated LEAKED-secret-1234'), 'api_key = """…redacted');
});

test("argument order: three levels of nesting, the agent under another name, the call's own line", () => {
  const rule = knowledge.rules.find((r) => r.id === "sdk.adapter-argument-order")!;
  const run = (code: string, language: "typescript" | "python" = "typescript") => reviewCode([rule], { code, language, frameworks: ["openai"] });
  assert.equal(run("const c = instrument(new OpenAI({ fetch: wrap(f(x)) }), ap, { slot: \"s\" });").findings.length, 1);
  assert.equal(run("const c = instrument(ap, new OpenAI({ fetch: wrap(f(x)) }), { slot: \"s\" });").findings.length, 0);
  assert.equal(run("const agent = await AirPrompterAgent.start(options);\nconst c = instrument(agent, new OpenAI(), { slot: \"s\" });").findings.length, 0);
  assert.equal(run("runtime = start_airprompter()\nc = instrument(runtime, OpenAI(), slot=\"s\")", "python").findings.length, 0);
  const multi = run("const c = instrument(\n  new OpenAI(),\n  ap,\n  { slot: \"s\" },\n);");
  assert.equal(multi.findings[0]!.line, 1, "the call's own line");
  assert.match(multi.findings[0]!.excerpt, /instrument\( new OpenAI\(\),/, "the excerpt runs from the call to the misplaced item");
  assert.equal(run("agent: AirPrompterAgent = AirPrompterAgent.start(**options)\nc = instrument(agent, OpenAI(), slot=\"s\")", "python").findings.length, 0, "a typed alias");
  assert.equal(run("self.ap = start_airprompter()\nc = instrument(self.ap, OpenAI(), slot=\"s\")", "python").findings.length, 0, "self.ap");
  assert.equal(run("this.runtime = await startAirPrompter();\nconst c = instrument(this.runtime, new OpenAI(), { slot: \"s\" });").findings.length, 0, "this.<alias>");
  assert.equal(run("c = instrument(OpenAI(), self.ap, slot=\"s\")", "python").findings.length, 1);
});

/** The round-4 and round-6 leak corpora (redaction probes): no key value may come back, from any rule. */
const LEAK_CORPUS: Array<[string, "typescript" | "python"]> = [
  ['ap = AirPrompterAgent.start(api_key="""LEAKED-triple-1234""", root=cfg())', "python"],
  ["ap = AirPrompterAgent.start(api_key='''LEAKED-triple-1234''', root=cfg())", "python"],
  ["const ap = await AirPrompterAgent.start({ apiKey: `LEAKED-tmpl-${x}-1234`, root: cfg() });", "typescript"],
  ['const ap = await AirPrompterAgent.start({ apiKey: cfg.k ?? "LEAKED-fallback-1234", root: cfg() });', "typescript"],
  ['ap = AirPrompterAgent.start(api_key=os.getenv("K", "LEAKED-default-1234"), root=cfg())', "python"],
  ['const ap = await AirPrompterAgent.start({ "api-key": "LEAKED-dash-1234", root: cfg() });', "typescript"],
  ['const ap = await AirPrompterAgent.start({ apiKey: String("LEAKED-wrapped-1234"), root: cfg() });', "typescript"],
  ['const ap = await AirPrompterAgent.start({ apiKey:\n  "LEAKED-nextline-1234", root: cfg() });', "typescript"],
  ['headers = {"x-api-key": "LEAKED-hdr-123456"}\nap = AirPrompterAgent.start(api_key=headers["x-api-key"])', "python"],
  ["API_KEY = 'LEAKED-upper-123456'\nap = AirPrompterAgent.start(api_key=API_KEY)", "python"],
  ["AIRPROMPTER_API_KEY = 'LEAKED-upper-123456'", "python"],
  ["const AIRPROMPTER_API_KEY = 'LEAKED-upper-123456';", "typescript"],
  ["apikey = b'LEAKED-bytes-123456'", "python"],
  ["ap = AirPrompterAgent.start(apikey='LEAKED-lower-123456')", "python"],
  ["const ap = await AirPrompterAgent.start({ ApiKey: 'LEAKED-pascal-123456' });", "typescript"],
  ["ap = AirPrompterAgent.start(agent_key='LEAKED-agentkey-123456')", "python"],
  ["const ap = await AirPrompterAgent.start({ agentKey: 'LEAKED-agentkey-123456' });", "typescript"],
  ['const key = "LEAKED-sameline-123"; const ap = await AirPrompterAgent.start({ apiKey: key });', "typescript"],
  ['logger.info("key=%s", "LEAKED-log-123456", api_key)', "python"],
  ['console.log(`apiKey=${"LEAKED-log-123456"}`)', "typescript"],
  ['print(f"api_key={api_key}", "LEAKED-print-123456")', "python"],
  ['ap = AirPrompterAgent.start(api_key = "LEAKED-sp-123456")', "python"],
  ['ap = AirPrompterAgent.start(api_key: str = "LEAKED-ann-123456")', "python"],
  ['os.environ["AIRPROMPTER_API_KEY"] = "LEAKED-env-123456"', "python"],
  ['process.env.AIRPROMPTER_API_KEY = "LEAKED-env-123456";', "typescript"],
  ['const ap = await AirPrompterAgent.start({ apiKey: "LEAKEDSHORT" });', "typescript"],
  ['const ap = await AirPrompterAgent.start({ apiKey: "LEAKED_UPPER_KEY_VALUE" });', "typescript"],
  ['const ap = await AirPrompterAgent.start({ apiKey: ["LEAKED-arr-123456"][0] });', "typescript"],
  ['const ap = await AirPrompterAgent.start({ apiKey: m["LEAKED-idx-123456"] });', "typescript"],
];

test("the leak corpora: no key value comes back, from any rule's excerpt or from redact on each line", () => {
  for (const [code, language] of LEAK_CORPUS) {
    assert.doesNotMatch(JSON.stringify(reviewCode(knowledge.rules, { code, language, frameworks: [] })), /LEAKED/, code);
    for (const line of code.split("\n")) if (/(api|agent)[_-]?key/i.test(line)) assert.doesNotMatch(redact(line), /LEAKED/, line);
  }
});

test("kept visible: env names, short arguments, and literals elsewhere on the line", () => {
  assert.equal(redact('api_key = os.environ["AIRPROMPTER_AGENT_KEY"]'), 'api_key = os.environ["AIRPROMPTER_AGENT_KEY"]');
  assert.equal(redact('const ap = await AirPrompterAgent.start({ apiKey: key, baseUrl: "https://api.example.com" });'), 'const ap = await AirPrompterAgent.start({ apiKey: key, baseUrl: "https://api.example.com" });');
  assert.equal(redact('api_key = os.environ.get("AIRPROMPTER_AGENT_KEY", "sk-live-123456")'), 'api_key = os.environ.get("AIRPROMPTER_AGENT_KEY", "…redacted")');
  assert.equal(redact('api_key = os.getenv("K", "sk-live-123456")'), 'api_key = os.getenv("K", "…redacted")');
});
