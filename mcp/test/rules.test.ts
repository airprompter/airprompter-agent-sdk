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
  // Inside a key's value only an env name that reads as a credential's name stays (an upper-case literal there can be the key).
  assert.equal(redact('api_key = os.getenv("K", "sk-live-123456")'), 'api_key = os.getenv("…redacted", "…redacted")');
});

/** Round 7's corpora (p1r7-adv, p1r7-e2e, p1r7-over): concatenation, f-strings, splats, env defaults, upper-case values, JSON / YAML / .env, comments, look-alike names, argv. */
const R7_LINES: string[] = [
  'ap = AirPrompterAgent.start(api_key="LEAKED-part-a" + "LEAKED-part-b")',
  'ap = AirPrompterAgent.start(api_key="sk-" + suffix)  ; suffix = "LEAKEDsuffix-123"',
  'suffix = "LEAKED-suffix-123"; ap = AirPrompterAgent.start(api_key="sk-live-" + suffix)',
  'const ap = await AirPrompterAgent.start({ apiKey: "LEAKED-" + `${"LEAKED-tpl-123"}` });',
  'ap = AirPrompterAgent.start(api_key=f"LEAKED-{env}-123456")',
  'ap = AirPrompterAgent.start(api_key=f"{prefix}LEAKED123456")',
  'ap = AirPrompterAgent.start(**{"api_key": "LEAKED-splat-123456"})',
  'ap = AirPrompterAgent.start(api_key=key, **{"agent_key": "LEAKED-mixed-123456"})',
  'const cfg = { apiKey: process.env.K, "agent_key": "LEAKED-mixed-ts-123" };',
  'ap = AirPrompterAgent.start(api_key=k, root=ROOT); backup = {"apiKey": "LEAKED-other-123456"}',
  'ap = AirPrompterAgent.start(**dict(api_key="LEAKED-dict-123456"))',
  'ap = AirPrompterAgent.start(api_key=os.getenv("AIRPROMPTER_API_KEY", "LEAKEDUPPERDEFAULT9"))',
  'ap = AirPrompterAgent.start(api_key=os.environ.get("K") or "LEAKED-or-123456")',
  'const ap = await AirPrompterAgent.start({ apiKey: process.env.K ?? "LEAKED-nullish-1" });',
  'ap = AirPrompterAgent.start(api_key="LEAKEDAKIA4EXAMPLE7Q")',
  'def make(api_key="LEAKEDUPPERDEFAULTKEY"):',
  'ap = AirPrompterAgent.start(organization_id=ORG, api_key="LEAKED_PROD_KEY_9F3A")',
  '{"apiKey": "LEAKED-json-123456", "baseUrl": "https://api.airprompter.com"}',
  'api_key: LEAKED-yaml-unquoted-123456',
  'apiKey: "LEAKED-yaml-quoted-123456"',
  'AIRPROMPTER_API_KEY=LEAKED-dotenv-unquoted-1234',
  'AIRPROMPTER_AGENT_KEY="LEAKED-dotenv-quoted-1234"',
  'export AIRPROMPTER_API_KEY=LEAKED-export-123456',
  'ap = AirPrompterAgent.start(api_key=key)  # old api_key LEAKED-comment-123456',
  'const ap = await AirPrompterAgent.start({ apiKey: key }); // was LEAKED-comment-ts-123',
  'ap = AirPrompterAgent.start(ａpi_key="LEAKED-fullwidth-123456")',
  'ap = AirPrompterAgent.start(api_kеy="LEAKED-cyrillic-123456")',
  'headers = {"x‑api‑key": "LEAKED-nbhyphen-123456"}',
  'if (api_key := "LEAKEDWALRUSUPPER"): pass',
  'ap = AirPrompterAgent.start(api_key\t=\t"LEAKED-tab-123456")',
  'ap = AirPrompterAgent.start(api_key="LEAK1x")',
  'api_key = secrets["LEAKEDUPPERINDEXVAL"]',
];
const R7_CODE: Array<[string, "python" | "typescript"]> = [
  ['KEY = "LEAKED-prev-line-123456"\nap = AirPrompterAgent.start(api_key=KEY)\nprint("x", api_key)', "python"],
  ['ap = AirPrompterAgent.start(\n    organization_id=ORG,\n    api_key=\n        "LEAKED-nextline-123456",\n    root=ROOT,\n)', "python"],
  ['const ap = await AirPrompterAgent.start({\n  apiKey:\n    "LEAKED-" +\n    "LEAKED-cont-123",\n});', "typescript"],
  ['ap = AirPrompterAgent.start(\n  api_key="LEAKED-a"\n  "LEAKED-implicit-concat",\n)', "python"],
  ['console.log("starting", process.env.AIRPROMPTER_AGENT_KEY, "LEAKED-log-123456");', "typescript"],
  ['logging.info("api_key=%s", "LEAKED-logging-123456")', "python"],
  ['subprocess.run(["airprompter", "--api-key", "LEAKED-argv-123456"])', "python"],
  ['subprocess.run(["airprompter", "--api-key", "LEAKEDARGVUPPER99"])', "python"],
  ['subprocess.run(["airprompter", "--api-key",\n  "LEAKED-argv-nextline-123"])', "python"],
  ['spawn("airprompter", ["--api-key", "LEAKED-spawn-123456"]);', "typescript"],
  ['suffix = "LEAKED-suffix-123"; ap = AirPrompterAgent.start(api_key="sk-live-" + suffix)', "python"],
  ['ap = AirPrompterAgent.start(api_key=key, **{"agent_key": "LEAKED-mixed-123456"})', "python"],
  ['const cfg = { apiKey: process.env.K, "agent_key": "LEAKED-mixed-ts-123" }; const ap = await AirPrompterAgent.start(cfg);', "typescript"],
  ['ap = AirPrompterAgent.start(api_key=os.getenv("AIRPROMPTER_API_KEY", "LEAKEDUPPERDEFAULT9"))', "python"],
  ['ap = AirPrompterAgent.start(api_key="LEAKEDAKIA4EXAMPLE7Q")', "python"],
  ['ap = AirPrompterAgent.start(organization_id=ORG, api_key="LEAKED_PROD_KEY_9F3A")', "python"],
  ['ap = AirPrompterAgent.start(api_key=key)  # old api_key LEAKED-comment-123456', "python"],
  ['const ap = await AirPrompterAgent.start({ apiKey: key }); // was LEAKED-comment-ts-123', "typescript"],
  ['ap = AirPrompterAgent.start(ａpi_key="LEAKED-fullwidth-123456")', "python"],
  ['print("key", os.environ["AIRPROMPTER_AGENT_KEY"], api_key)  # LEAKED-c-123456', "python"],
  ['AIRPROMPTER_API_KEY=LEAKED-dotenv-unquoted-1234\nap = AirPrompterAgent.start(api_key=os.environ["AIRPROMPTER_API_KEY"])', "python"],
  ['airprompter run --api-key LEAKED-shell-unquoted-123', "python"],
  ['os.system("airprompter run --api-key " + "LEAKED-sys-123456")', "python"],
];

test("round 7: deny-by-default on key lines leaks nothing, by redact and through every rule", () => {
  for (const line of R7_LINES) assert.doesNotMatch(redact(line), /LEAK/, line);
  for (const [code, language] of R7_CODE) assert.doesNotMatch(JSON.stringify(reviewCode(knowledge.rules, { code, language, frameworks: [] }).findings), /LEAK/, code);
});

test("round 7: what stays visible on a key line: URLs, env names, target, the call shape", () => {
  assert.equal(redact('ap = AirPrompterAgent.start(api_key=os.environ["AIRPROMPTER_AGENT_KEY"], base_url="https://api.airprompter.com", target="prod")'), 'ap = AirPrompterAgent.start(api_key=os.environ["AIRPROMPTER_AGENT_KEY"], base_url="https://api.airprompter.com", target="prod")');
  assert.equal(redact('const ap = await AirPrompterAgent.start({ apiKey: process.env.AIRPROMPTER_AGENT_KEY!, baseUrl: "https://api.airprompter.com", target: "prod" });'), 'const ap = await AirPrompterAgent.start({ apiKey: process.env.AIRPROMPTER_AGENT_KEY!, baseUrl: "https://api.airprompter.com", target: "prod" });');
  assert.equal(redact('ap = AirPrompterAgent.start(api_key=settings.api_key, organization_id="org_example_corp_123")'), 'ap = AirPrompterAgent.start(api_key=settings.api_key, organization_id="…redacted")');
  assert.equal(redact("airprompter run --api-key LEAKED-shell-1234"), "airprompter run --api-key …redacted");
  assert.equal(redact('base = "https://api.airprompter.com/v1?token=abc123456"; api_key = k'), 'base = "…redacted"; api_key = k', "a URL with a query string is not kept");
});

test("argument order: an Optional-typed alias, and an item far below its call", () => {
  const rule = knowledge.rules.find((r) => r.id === "sdk.adapter-argument-order")!;
  const run = (code: string, language: "typescript" | "python" = "python") => reviewCode([rule], { code, language, frameworks: ["openai"] });
  assert.equal(run("agent: AirPrompterAgent | None = AirPrompterAgent.start(**options)\nc = instrument(agent, OpenAI(), slot=\"s\")").findings.length, 0);
  const far = run(`c = instrument(\n${"    OpenAI(),\n".slice(0, 0)}${Array.from({ length: 15 }, (_, i) => `    # line ${i}`).join("\n")}\n    OpenAI(),\n    ap,\n    slot="s",\n)`);
  assert.equal(far.findings.length, 1);
  assert.match(far.findings[0]!.excerpt, /^c = instrument\( .* … ap,$/);
});

/** Round 8's corpus (p1r8-adv): non-key lines with apa_ (split, escaped, any case), Bearer and sk- keys, URLs with passwords or key-like paths, short fragments, env-shaped values, unseen spellings. */
const R8_LINES: string[] = [
  // non key lines with apa_
  'token = "apa_live_LEAKabcdef123"',
  'secret="apa_live_LEAK12345678"',
  'headers = {"Authorization": "Bearer apa_live_LEAKbearer1"}',
  'headers = {"Authorization": "Bearer sk-LEAKthirdparty-123456"}',
  'tok = "apa_" + "live_LEAKconcat123456"',
  'tok = "apa_l" "ive_LEAKimplicit123456"',
  'tok = "apa\\u005flive_LEAKescape123"',
  'tok = "apa_live_LE"',
  'tok = "APA_LIVE_LEAKUPPER123456"',
  // URL exceptions on key lines
  'ap = AirPrompterAgent.start(api_key=k, base_url="https://user:LEAKpass123@api.example.com")',
  'ap = AirPrompterAgent.start(api_key="https://vault.example.com/LEAKsecretpath-123456")',
  'api_key = "https://keys.example.com/v1/sk-LEAKinpath-1234567890"',
  'proxy = "http://admin:LEAKproxy99@10.0.0.1:8080"; ap = AirPrompterAgent.start(api_key=k)',
  'ap = AirPrompterAgent.start(api_key=k, base_url="https://api.example.com/key/apa_live_LEAKurlapa1")',
  // short fragments
  'ap.set_api_key("LEAK123" + "abcd567" + "efgh890")',
  'ap = AirPrompterAgent.start(api_key=KA + KB); KA = "LEAK123"; KB = "xyz7890"',
  'withApiKey("LEAK123", "def5678", "ghi9012")',
  'headers["x-api-key"] = "LEAK123" + "4567890"',
  'headers["x-api-key"] = "LEAKED-index-assign-123456"',
  // env-shaped exception abuse
  'api_key = os.getenv("AKIALEAKUPPERCASE123")',
  'ap = AirPrompterAgent.start(api_key=os.environ["LEAKED_LITERAL_IN_INDEX"])',
  // unseen spellings
  'ap = AirPrompterAgent.start(**{"api" "_key": "LEAKED-split-name-123456"})',
  'api key: LEAKED-space-name-123456',
  'cfg.api.key = "LEAKED-dotted-123456"',
  'apiKEY := "LEAKED-go-walrus-123456"',
  'curl -H "X-Api-Key: LEAKED-curl-123456" https://api.example.com',
  'curl -H "Authorization: Bearer LEAKED-curl-bearer-123" https://api.example.com --api-key',
  'airprompter --api-key=LEAKED-eq-123456 run',
  'airprompter --api-key LEAKED-space-123456 run',
  "airprompter --api-key 'LEAKED-squote-123456' run",
  // template and escapes
  'const ap = await AirPrompterAgent.start({ apiKey: `LEAKED-${"x"}-tpl-123456` });',
  'ap = AirPrompterAgent.start(api_key="LEAKED-esc\\"aped-123456")',
  "ap = AirPrompterAgent.start(api_key='''LEAKED-triple-123456''')",
  'ap = AirPrompterAgent.start(api_key=r"LEAKED-raw-123456")',
  // number key
  'api_key = 12345678901234567890',
  'api_key = 0xDEADBEEFLEAK',
];
const R8_LEAK = /LEAK|AKIA|sk-(?!…)|xyz7890|def5678|abcd567|4567890|DEADBEEF|1234567890/;

const R8_CODE: Array<[string, "python" | "typescript"]> = [
  ['client = instrument(Anthropic(auth_token="sk-ant-LEAKauth-123456"), ap)', "python"],
  ['client = instrument(OpenAI(default_headers={"Authorization": "Bearer sk-LEAKbearer-123456"}), ap, slot="a")', "python"],
  ['client = instrument(\n    OpenAI(organization="org-LEAKorg123456", base_url="https://u:LEAKpw99@h"),\n    ap,\n)', "python"],
  ['const client = instrument(new OpenAI({ apiKey: "sk-LEAKts-123456" }), ap);', "typescript"],
  ['const client = instrument(new OpenAI({ defaultHeaders: { Authorization: "Bearer sk-LEAKtsbearer-1" } }), ap);', "typescript"],
  ['const client = instrument(new Anthropic({ authToken: "sk-ant-LEAKts-auth-12" }), ap);', "typescript"],
  ['print("token", "sk-LEAKprint-123456", api_key)', "python"],
  ['logger.info("x %s", api_key)  # rotated from LEAKcomment-123', "python"],
  ['client = instrument(litellm, ap) ; SECRET = "sk-LEAKsemicolon-123456"', "python"],
];

test("round 8: apa_ anywhere, third-party credentials, URL passwords and short fragments leak nothing", () => {
  for (const line of R8_LINES) assert.doesNotMatch(redact(line), R8_LEAK, line);
  for (const [code, language] of R8_CODE) {
    const r = reviewCode(knowledge.rules, { code, language, frameworks: ["openai", "anthropic", "litellm"] });
    assert.doesNotMatch(JSON.stringify(r.findings), /LEAK/, code);
  }
});

test("round 8: what stays visible: the call shape, plain URLs outside a key value, credential env names", () => {
  assert.equal(redact('ap = AirPrompterAgent.start(api_key=k, base_url="https://api.example.com/v1")'), 'ap = AirPrompterAgent.start(api_key=k, base_url="https://api.example.com/v1")');
  assert.equal(redact('ap = AirPrompterAgent.start(api_key=k, base_url="https://api.example.com/tenants/acme-prod-0042-eu")'), 'ap = AirPrompterAgent.start(api_key=k, base_url="https://api.example.com/tenants/…redacted")');
  assert.equal(redact('headers["x-api-key"] = os.environ["AIRPROMPTER_API_KEY"]'), 'headers["…redacted"] = os.environ["AIRPROMPTER_API_KEY"]');
  assert.equal(redact('Authorization: Bearer abcdefgh12345'), 'Authorization: Bearer …redacted');
  assert.equal(redact('tok = "apa_"'), 'tok = "…redacted"');
  // p1r8-over: comments naming a key do not cost the call its shape.
  const shape: Array<[string, "python" | "typescript", string]> = [
    ["client = instrument(  # api_key comes from env\n    OpenAI(),\n    ap,\n)", "python", "client = instrument( OpenAI(), ap,"],
    ["const client = instrument( // apiKey from env\n  new OpenAI(),\n  ap,\n);", "typescript", "const client = instrument( new OpenAI(), ap,"],
  ];
  for (const [code, language, excerpt] of shape) {
    const r = reviewCode(knowledge.rules, { code, language, frameworks: ["openai"] });
    assert.equal(r.findings.find((f) => f.ruleId === "sdk.adapter-argument-order")?.excerpt, excerpt);
  }
});

test("round 9: token shapes are replaced anywhere, on any line", () => {
  const cases: Array<[string, RegExp]> = [
    ['aws = "AKIAIOSFODNN7EXAMPLE"', /AKIA…redacted/],
    ['jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"', /eyJ…redacted/],
    ["pem = '''-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAleakleakleak\n-----END RSA PRIVATE KEY-----'''", /-----BEGIN RSA PRIVATE KEY-----…redacted-----END/],
    ['gh = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"', /ghp_…redacted/],
    ['gh = "github_pat_11ABCDEFG0123456789_abcdefghijk"', /github_pat_…redacted/],
    ['slack = "xoxb-1234567890-abcdefghij"', /xoxb-…redacted/],
    ['google = "GOCSPX-abcdefghijklmnop"', /GOCSPX-…redacted/],
    ['google = "ya29.a0AfH6SMBabcdefghij"', /ya29\.…redacted/],
    ['groq = "gsk_abcdefghijklmnop1234"', /gsk_…redacted/],
    ['conn = "DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=abc123LEAK+/==;EndpointSuffix=core.windows.net"', /AccountKey=…redacted;EndpointSuffix/],
    ['url = "https://h.example.com/x?sig=abcLEAK123&sv=2020"', /\?sig=…redacted&sv=2020/],
    // access_token also names a credential, so the whole literal goes on this key line.
    ['url = "https://h.example.com/x?access_token=abcLEAK123"', /url = "…redacted"/],
    ['fetch(`${base}/x?token=abcLEAK123&page=2`)', /\?token=…redacted&page=2/],
    ['h = {"X-Auth": "Basic dXNlcjpwYXNzd29yZA=="}', /Basic …redacted/],
  ];
  for (const [text, expected] of cases) {
    const out = redact(text);
    assert.match(out, expected, text);
    assert.doesNotMatch(out, /IOSFODNN|dozjgN|MIIEow|leakleak|abcdefghijklmnop|1234567890-abc|a0AfH6|LEAK|dXNlcjpw/, text);
  }
  // In a finding's excerpt too, where the call's lines are joined.
  const r = reviewCode(knowledge.rules, { code: "client = instrument(\n    OpenAI(default_headers={'X': 'Basic dXNlcjpwYXNzd29yZA=='}),\n    ap,\n)", language: "python", frameworks: ["openai"] });
  assert.equal(r.findings.length, 1);
  assert.doesNotMatch(JSON.stringify(r.findings), /dXNlcjpw/);
});

test("round 9: more credential names make a key line; max_tokens does not", () => {
  for (const line of ['access_token = "LEAKED-access-123456"', 'refreshToken: "LEAKED-refresh-123456"', 'id_token = "LEAKED-id-123456"', 'session_token = "LEAKED-sess-123456"', 'private_key = "LEAKED-pk-123456"', 'passwd = "LEAKED-pw-123456"', 'pwd = "LEAKED-pwd-1234"', 'credentials = "LEAKED-cred-123456"', 'ad_token = "LEAKED-ad-123456"']) {
    assert.doesNotMatch(redact(line), /LEAK/, line);
  }
  for (const line of ['resp = client.chat(model="gpt-4o-mini-2024", max_tokens=1024)', 'cfg = {"max_output_tokens": 2048, "model": "gemini-2.5-flash"}']) {
    assert.equal(redact(line), line, line);
  }
});

test("round 10 polish: auth= names a key line; Basic needs a digit or +/=; gsk_ needs 20 characters; PEM spans lines", () => {
  assert.doesNotMatch(redact('requests.get(url, auth = "LEAKED-auth-123456")'), /LEAK/);
  assert.equal(redact("the Basic Authentication scheme"), "the Basic Authentication scheme");
  assert.match(redact('h = {"X": "Basic dXNlcjpwYXNz"}'), /Basic dXNlcjpwYXNz/, "no digit or +/=: kept");
  assert.match(redact('h = {"X": "Basic dXNlcjpwYXNzd29yZA=="}'), /Basic …redacted/);
  assert.equal(redact('name = "gsk_short_name"'), 'name = "gsk_short_name"');
  assert.match(redact('g = "gsk_abcdefghijklmnop12345"'), /gsk_…redacted/);
  const pem = redact("key = '''-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANleak\nMore+leak/line==\n-----END PRIVATE KEY-----'''");
  assert.doesNotMatch(pem, /MIIEvQ|More\+leak/);
  assert.match(pem, /-----BEGIN PRIVATE KEY-----…redacted-----END PRIVATE KEY-----/);
});
