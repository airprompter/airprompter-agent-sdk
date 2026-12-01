/**
 * `--golden` on `verify` and `apply` (T34): run every golden set a release
 * carries against the model, on this host, before anything activates. The
 * model call is the operator's own — either `--run <command>`, a program run
 * once per case and repeat (the case as one JSON object on stdin: `{tag,
 * caseId, text, model, arm, variables, versionId, repeat}`, and `input`, the
 * user's message, when the case carries one; the model's answer on stdout;
 * 4.7.0 runs each case `repeats` times and a case passes only when every
 * repeat does), or `--outputs
 * <file>`, answers a harness already produced (`{"<tag>/<caseId>": "…"}` or
 * `{"<tag>": {"<caseId>": "…"}}`; for a set that repeats, one answer per
 * repeat as `"<tag>/<caseId>#<repeat>"` or `{"<tag>": {"<caseId>#<repeat>": "…"}}`,
 * which wins over the case's plain key; a case answered once for every repeat
 * is reported as such, never as k independent passes). Only counts are
 * printed; an output never is, and a failed expectation is named, not quoted.
 *
 * @example
 * ```ts
 * const invoke = goldenInvokeOf({ run: str(parsed, "run"), outputs: str(parsed, "outputs") });   // a usage error when --golden has neither
 * const ran = await runGoldenSets({ manifest, payloads, invoke, concurrency: 4, out });
 * if (!ran.met) return EXIT.refused;   // a set fell below its pass-rate floor; ran.unavailable names the sets whose payload the bundle did not carry
 * ```
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

import { goldenReportsMeet, parseGoldenSet, runGoldenSet, type GoldenInvoke, type GoldenReport } from "../../sdk-typescript/packages/sdk/src/core/golden/index.js";
import { servablePins } from "../../sdk-typescript/packages/sdk/src/core/protocol/assignment.js";
import type { Manifest, ManifestSlot } from "../../sdk-typescript/packages/sdk/src/core/protocol/types.js";
import type { OptionSpec } from "./args.js";
import { Output, usage } from "./io.js";

export const GOLDEN_OPTIONS: OptionSpec = {
  golden: { type: "boolean", default: false, help: "Run the release's golden sets against the model before the verdict (T34)" },
  run: { type: "string", help: "With --golden: a command run once per case and repeat (the case as JSON on stdin, the answer on stdout)" },
  outputs: { type: "string", help: "With --golden: a JSON file of answers a harness already produced, by \"<tag>/<caseId>\", or \"<tag>/<caseId>#<repeat>\" per repeat" },
  concurrency: { type: "string", default: "4", help: "With --golden --run: cases in flight at once" },
};

/** `--outputs`' cases of the pin running now that answered a repeat past the first with the case's one answer: `<tag>/<caseId>`. Cleared before each pin (pins run one after another), so a slot and its variant pins, which share an arm and may differ in `repeats`, never mix. */
const REUSED = Symbol("reusedAnswers");
type OutputsInvoke = GoldenInvoke & { [REUSED]?: Set<string> };

/** The operator's model call, from `--run` or `--outputs`; a usage error when `--golden` has neither. */
export function goldenInvokeOf(input: { run: string | undefined; outputs: string | undefined }): GoldenInvoke {
  if (input.run && input.outputs) throw usage("--run and --outputs are alternatives");
  if (input.outputs) {
    if (!existsSync(input.outputs)) throw usage(`${input.outputs} does not exist`);
    const raw = JSON.parse(readFileSync(input.outputs, "utf8")) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw usage(`${input.outputs}: not an object of answers`);
    const reused = new Set<string>();
    const lookup = (tag: string, key: string): unknown => raw[`${tag}/${key}`] ?? (raw[tag] as Record<string, unknown> | undefined)?.[key];
    const invoke: OutputsInvoke = async ({ tag, caseId, repeat }) => {
      // A repeat's own answer wins; else the case's one answer, which for a repeat past the first is not an independent run.
      const own = lookup(tag, `${caseId}#${repeat}`);
      const answer = own ?? lookup(tag, caseId);
      if (typeof answer !== "string") throw new Error("no_output");
      if (own === undefined && repeat > 1) reused.add(`${tag}/${caseId}`);
      return answer;
    };
    invoke[REUSED] = reused;
    return invoke;
  }
  if (input.run) {
    const command = input.run;
    return (invocation) =>
      new Promise((resolve, reject) => {
        const child = spawn(command, { shell: true, stdio: ["pipe", "pipe", "inherit"] });
        const chunks: Buffer[] = [];
        child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks).toString("utf8")) : reject(new Error(`exit_${code}`))));
        child.stdin.end(`${JSON.stringify({ tag: invocation.tag, caseId: invocation.caseId, text: invocation.text, model: invocation.model, arm: invocation.arm, variables: invocation.variables, ...(invocation.input !== undefined ? { input: invocation.input } : {}), versionId: invocation.versionId, repeat: invocation.repeat })}\n`);
      });
  }
  throw usage("--golden needs --run <command> or --outputs <file>");
}

/** Every slot with a golden set — the control arm, each variant pin (4.4.0) and each arm override — run in order; the reports and whether all met. */
export async function runGoldenSets(input: { manifest: Manifest; payloads: ReadonlyMap<string, Uint8Array>; invoke: GoldenInvoke; concurrency: number; out: Output }): Promise<{ reports: GoldenReport[]; met: boolean; unavailable: string[] }> {
  const payload = input.manifest.payload;
  const targets: Array<{ slot: ManifestSlot; arm: string }> = servablePins(payload).filter(({ pin }) => pin.goldenSet).map(({ pin, arm }) => ({ slot: pin, arm }));
  const reports: GoldenReport[] = [];
  const reusedBySet: string[][] = [];
  const unavailable: string[] = [];
  for (const { slot, arm } of targets) {
    const setBytes = input.payloads.get(slot.goldenSet!.contentHash);
    const text = input.payloads.get(slot.contentHash);
    if (!setBytes || !text) {
      unavailable.push(`${slot.tag}@${arm}`);
      continue;
    }
    const set = parseGoldenSet(setBytes, slot.goldenSet!);
    (input.invoke as OutputsInvoke)[REUSED]?.clear();
    const report = await runGoldenSet({ slot, arm, text: Buffer.from(text).toString("utf8"), set, invoke: input.invoke, concurrency: input.concurrency });
    const reused = report.results.filter((r) => (input.invoke as OutputsInvoke)[REUSED]?.has(`${slot.tag}/${r.caseId}`)).map((r) => r.caseId);
    const repeatsSaid = report.repeats > 1 ? (reused.length > 0 ? ` (${reused.length} case(s) reused one answer for a repeat past the first: not independent runs)` : ` every one of ${report.repeats} repeats`) : "";
    if (reused.length > 0) input.out.warn(`golden ${slot.tag}: --outputs reused one answer for a repeat past the first of ${reused.join(", ")} (${report.repeats} repeats); add "${slot.tag}/<caseId>#<repeat>" answers for independent runs`);
    reusedBySet.push(reused);
    input.out.line(`golden ${slot.tag}${arm === "none" ? "" : ` (${arm})`}: ${report.passed}/${report.cases} passed${repeatsSaid}, floor ${report.minPassBps / 100}% → ${report.meetsThreshold ? "met" : "NOT MET"}${report.failed ? ` — failed: ${report.results.filter((r) => !r.ok).map((r) => `${r.caseId}${r.error ? ` (${r.error})` : r.failed.length ? ` [${r.failed.join(", ")}]` : ""}`).join(", ")}` : ""}`);
    reports.push(report);
  }
  for (const name of unavailable) input.out.line(`golden ${name}: payload unavailable`);
  const met = goldenReportsMeet(reports) && unavailable.length === 0;
  input.out.set("golden", { met, sets: reports.length, unavailable, reports: reports.map((r, i) => ({ tag: r.tag, arm: r.arm, setId: r.setId, cases: r.cases, passed: r.passed, failed: r.failed, passBps: r.passBps, minPassBps: r.minPassBps, repeats: r.repeats, ...(reusedBySet[i]!.length > 0 ? { reusedAnswers: reusedBySet[i] } : {}), meetsThreshold: r.meetsThreshold, results: r.results })) });
  if (reports.length === 0 && unavailable.length === 0) input.out.line("golden: this release carries no golden set");
  return { reports, met, unavailable };
}
