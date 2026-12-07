/**
 * `plan_integration`: the first call. From the customer's goal and the manifests the coding agent pastes, it works
 * out the language, the framework and the SDK pin, and answers with a whole plan: the exact install line, the
 * composition-root module that owns `ap` and its dev twin (full files), the framework wiring before and after, a test,
 * the local `airprompter dev` loop, the swaps that make it production, and the next ids to call.
 *
 * When neither the manifests nor the goal name a framework, it asks which one first (with the choices) instead of
 * planning for a guess; likewise for the language when the framework has guides in both. Nothing pasted is echoed
 * into a command: install lines are built from this server's own versions and validated names only.
 *
 * @example
 * ```ts
 * import { planIntegration } from "./plan-integration.js";
 *
 * const result = planIntegration.run({ goal: "Add AirPrompter to my LangGraph agent", manifests: [{ filename: "pyproject.toml", content }] }, ctx);
 * // result.structured.status === "plan", result.structured.framework === "langgraph", .language === "python"
 * ```
 */

import { z } from "zod";

import { detectStack, guideFor, installLine, type DetectedStack } from "../knowledge/detect.js";
import type { Guide, Knowledge, Language, SnippetRef } from "../knowledge/types.js";
import { MAX_CODE, badInput, fence, languageSchema, nextCallSchema, sdkVersion, sdkVersionSchema, snippetLanguage, snippetSchema, versionLine } from "./common.js";
import { defineTool } from "./types.js";

const PROJECTS = ["new-app", "existing-codebase", "serverless", "worker"] as const;

const manifestSchema = z.object({
  filename: z.string().max(256).optional().describe("package.json, pyproject.toml, requirements.txt, a lockfile name…"),
  content: z.string().min(1).max(MAX_CODE).describe("The file's text (or an excerpt)"),
});

export const versionMismatchSchema = z.object({ theirs: z.string(), ours: z.string(), direction: z.enum(["older", "newer", "unknown"]), upgrade: z.string().optional(), matchingServer: z.string().optional(), message: z.string() });

/** Words in a goal that name a language or a framework (each guide's own aliases), when no manifest says. */
function fromGoal(knowledge: Knowledge, goal: string): { language?: Language; framework?: string } {
  const text = ` ${goal.toLowerCase()} `;
  const language: Language | undefined = /\b(python|pip|pyproject|django|fastapi|flask)\b/.test(text) ? "python" : /\b(typescript|javascript|node(\.js)?|npm|next\.js)\b/.test(text) ? "typescript" : undefined;
  const aliases = knowledge.guides.flatMap((g) => g.aliases.map((alias) => ({ alias: alias.toLowerCase(), framework: g.framework }))).sort((a, b) => b.alias.length - a.alias.length);
  const found = aliases.find(({ alias }) => new RegExp(`(^|[^a-z0-9])${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(text));
  return { ...(language ? { language } : {}), ...(found ? { framework: found.framework } : {}) };
}

/** This content describes the SDK release it ships with, which can be ahead of what npm and PyPI hold today. */
function releaseNote(knowledge: Knowledge): string {
  const { typescript, python } = knowledge.facts.sdkVersion;
  return ` This content is for SDK ${typescript} (Python ${python}), the release this server ships with: if your registry does not have it yet, install from a clone of the SDK repository, or run the server that matches the version you pin.`;
}

function installFor(knowledge: Knowledge, guide: Guide, stack: DetectedStack): { command: string; frameworkPackages: string[]; note: string } {
  // A customer already on a newer SDK keeps it: the install line never moves a pin backwards.
  const ours = guide.language === "typescript" ? knowledge.facts.sdkVersion.typescript : knowledge.facts.sdkVersion.python;
  const version = stack.mismatch?.direction === "newer" && stack.language === guide.language ? stack.mismatch.theirs : ours;
  const satellites = stack.satellites.map((s) => s.package.replace(/\[.*$/, ""));
  const fact = [...knowledge.facts.typescript.adapters, ...knowledge.facts.python.adapters].find((a) => a.id === guide.adapter);
  if (guide.language === "typescript") {
    const peers = Object.entries(fact?.peers ?? {});
    return { command: installLine("typescript", version, { satellites }), frameworkPackages: peers.map(([name, range]) => `${name} (${range})`), note: peers.length ? `The framework is an optional peer: keep the versions you use (the SDK's peer ranges: ${peers.map(([n, r]) => `${n} ${r}`).join(", ")}).` : "No framework peer is needed for this path." };
  }
  const extras = fact?.extra ? [fact.extra] : [];
  return { command: installLine("python", version, { extras, satellites }), frameworkPackages: fact?.extraRequires ?? [], note: fact?.extra ? `The [${fact.extra}] extra brings ${(fact.extraRequires ?? []).join(", ")}; add your provider's own package.` : "Add the extra for the client your framework calls ([openai], [anthropic] or [litellm]) if you instrument it." };
}

function devLoop(language: Language): string[] {
  const run = language === "typescript" ? "`npm run dev` (an entry like src/dev.ts that imports airprompter.dev.ts)" : "`python -m app.dev` (an entry like app/dev.py that imports airprompter_dev)";
  return [
    "Get the `airprompter` CLI: a single executable on each cli/v… GitHub release (not on npm or PyPI): https://github.com/airprompter/airprompter-agent-sdk/releases?q=cli%2Fv&expanded=true",
    "Put your prompts in prompts/<slot path>.md (support.reply → prompts/support/reply.md), front matter naming `model:` and `variables:`; add prompts/.gitignore with `.airprompter-dev/` (keys.json there is a private signing key).",
    "Run `airprompter dev ./prompts --port 4180`: a local registry, no account; every save is a new generation.",
    `Run the dev entry: ${run}. Only it imports the dev root, which reads prompts/.airprompter-dev/root.pub.json from its own path; the production root never changes.`,
    "Runs report to the local registry too: rows land under prompts/.airprompter-dev/telemetry/.",
  ];
}

const PRODUCTION = [
  "The key: AIRPROMPTER_AGENT_KEY comes from your secret store (the Agent key from the AirPrompter console): never in source, logs or argv.",
  "The ids: AIRPROMPTER_ORG_ID, AIRPROMPTER_AGENT_ID and AIRPROMPTER_TARGET name your agent and environment as the console shows them; the composition root refuses to start without them.",
  "The root: the production entry imports only the composition root, which pins AirPrompter's production root in source; the dev root is never imported there.",
  "The subject: pass your user's id as the run's subject so each user stays on one version and an A/B split spreads across users.",
  "Lifetime: a long-running server starts once and polls on its own; on shutdown close the server, await ap.stop(), exit. Serverless: sync mode on_invoke and ap.invoke per invocation.",
  "Feedback: keep each answer's run reference on your server and send ap.feedback(runRef, { thumbs }) when your user rates it.",
];

const DEV_ROOT: Record<Language, SnippetRef> = {
  typescript: { role: "root", path: "ts/root/airprompter.dev.ts", title: "src/airprompter.dev.ts (the local loop's root; only the dev entry imports it)" },
  python: { role: "root", path: "py/root/airprompter_dev.py", title: "app/airprompter_dev.py (the local loop's root; only the dev entry imports it)" },
};

type Next = { tool: string; arguments: Record<string, unknown>; why: string };

export const planIntegration = defineTool({
  name: "plan_integration",
  title: "Plan an AirPrompter SDK integration",
  category: "Add AirPrompter to an app or agent",
  example: "Add AirPrompter to my LangChain agent so its prompts come from approved versions",
  description:
    "Add AirPrompter to my LangChain / LangGraph / OpenAI / Mastra agent, or start a new agent with the AirPrompter Agent SDK. Paste package.json, pyproject.toml, requirements or a lockfile excerpt: returns the detected stack, the exact install line, the composition-root module that owns `ap`, the framework wiring before and after, a test, the local dev loop, the production swaps and the next ids. Asks for the framework when nothing names it. Read-only. Use first when building with the SDK.",
  inputSchema: {
    goal: z.string().max(2000).optional().describe("What the customer asked for, in their words"),
    language: languageSchema.optional().describe("Overrides what the manifests say"),
    framework: z.string().max(64).optional().describe("A framework id from the framework list (langchain, langgraph, openai, …); overrides detection"),
    project: z.enum(PROJECTS).optional().describe("new-app, existing-codebase, serverless or worker"),
    manifests: z
      .array(manifestSchema)
      .max(4)
      .refine((list) => list.reduce((sum, m) => sum + m.content.length, 0) <= MAX_CODE, "the manifests together are at most 64 Ki characters")
      .optional()
      .describe("Pasted manifest or lockfile text, at most 64 Ki characters in all; never a path"),
  },
  outputSchema: {
    sdkVersion: sdkVersionSchema,
    status: z.enum(["plan", "needs-answer"]),
    question: z.string().optional(),
    choices: z.array(z.string()).optional(),
    language: languageSchema.optional(),
    framework: z.string().optional(),
    guideId: z.string().optional(),
    project: z.enum(PROJECTS).optional(),
    detected: z.object({ language: z.string().optional(), frameworks: z.array(z.object({ framework: z.string(), package: z.string(), version: z.string().optional() })), sdkPin: z.string().optional() }),
    versionMismatch: versionMismatchSchema.optional(),
    notes: z.array(z.string()),
    install: z.object({ command: z.string(), frameworkPackages: z.array(z.string()), note: z.string() }).optional(),
    steps: z.array(z.string()).optional(),
    files: z.array(snippetSchema).optional(),
    devLoop: z.array(z.string()).optional(),
    production: z.array(z.string()).optional(),
    next: z.array(nextCallSchema),
  },
  run(input, ctx) {
    const { knowledge } = ctx;
    const stack = detectStack(knowledge, input.manifests ?? []);
    const goal = fromGoal(knowledge, input.goal ?? "");
    const frameworks = [...new Set(knowledge.guides.map((g) => g.framework))].sort();
    if (input.framework && !frameworks.includes(input.framework)) return badInput(knowledge, "No framework with that id.", frameworks);
    const detected = { ...(stack.language ? { language: stack.language } : {}), frameworks: stack.frameworks.map((f) => ({ framework: f.framework, package: f.package, ...(f.version ? { version: f.version } : {}) })), ...(stack.sdk ? { sdkPin: `${stack.sdk.package} ${stack.sdk.spec}` } : {}) };
    const mismatch = stack.mismatch ? { versionMismatch: stack.mismatch } : {};
    let language = input.language ?? stack.language ?? goal.language;
    const framework = input.framework ?? stack.frameworks.find((f) => !language || guideFor(knowledge, f.framework, language))?.framework ?? goal.framework;

    const ask = (question: string, choices: string[], next: Next[]) => ({
      text: [versionLine(knowledge), "", `**One question before the plan:** ${question}`, "", `Choices: ${choices.join(", ")}.`, "", "Call again with the answer (framework and/or language)."].join("\n"),
      structured: { sdkVersion: sdkVersion(knowledge), status: "needs-answer" as const, question, choices, detected, ...mismatch, notes: stack.notes, next },
    });
    if (!framework) return ask("Which framework does the agent use?", frameworks, [{ tool: "list_frameworks", arguments: {}, why: "every framework with its import and hook point" }]);
    const languages = knowledge.guides.filter((g) => g.framework === framework).map((g) => g.language);
    if (!language) {
      if (languages.length === 1) language = languages[0]!;
      else return ask(`Is the ${framework} app TypeScript or Python?`, ["typescript", "python"], []);
    }
    const guide = guideFor(knowledge, framework, language);
    if (!guide) return badInput(knowledge, `${framework} has no ${language} guide. Frameworks with a ${language} guide:`, [...new Set(knowledge.guides.filter((g) => g.language === language).map((g) => g.framework))].sort());

    const project = input.project ?? ((input.manifests?.length ?? 0) > 0 ? "existing-codebase" : "new-app");
    const structure = knowledge.structures.find((s) => s.id === project)!;
    const install = installFor(knowledge, guide, stack);
    install.note += releaseNote(knowledge);
    const picked: SnippetRef[] = [...guide.files];
    if (!picked.some((f) => f.path === DEV_ROOT[guide.language].path)) picked.splice(1, 0, DEV_ROOT[guide.language]);
    if (project === "serverless" || project === "worker") for (const f of structure.files[guide.language]) if (f.role === "main" && !picked.some((p) => p.path === f.path)) picked.push(f);
    const files = picked.map((f) => ({ role: f.role, path: f.path, title: f.title, language: snippetLanguage(f.path), code: knowledge.snippets.get(f.path) ?? "" }));
    const notes = [...stack.notes];
    if (guide.kind === "fallback") notes.push(`${guide.name} has no AirPrompter adapter yet; this plan uses the client-level fallback and never an invented adapter API.`);
    const fact = guide.adapter ? [...knowledge.facts.typescript.adapters, ...knowledge.facts.python.adapters].find((a) => a.id === guide.adapter) : undefined;
    if (fact && !knowledge.facts.stability.inside.includes(fact.import)) notes.push(`${fact.import} is outside the 1.0 promise (docs/stability.md): a minor release may change it, so pin the SDK exactly.`);

    const next: Next[] = [
      { tool: "get_framework_guide", arguments: { id: guide.id }, why: "the framework's traps, options and streaming rules in full" },
      { tool: "get_project_structure", arguments: { kind: project, language: guide.language }, why: "the SDK-required invariants and the recommended layout" },
      { tool: "review_integration", arguments: { code: "<the changed file>", language: guide.language, framework }, why: "check the change against the SDK's rules before you finish" },
      ...(guide.kind === "fallback" ? [{ tool: "get_adapter_contract", arguments: { language: guide.language }, why: "the contract and checklist for writing a real adapter" }] : []),
    ];

    const lines: string[] = [versionLine(knowledge), "", `# Plan: ${guide.name}, ${guide.language === "typescript" ? "TypeScript" : "Python"} (${structure.title.toLowerCase()})`, "", guide.summary, ""];
    if (stack.mismatch) lines.push(`**Version:** ${stack.mismatch.message}`, "");
    for (const note of notes) lines.push(`- Note: ${note}`);
    if (notes.length) lines.push("");
    lines.push("## 1. Install (exact pins)", "", fence("sh", install.command), install.note, "", "## 2. Steps", "", ...guide.steps.map((s, i) => `${i + 1}. ${s}`), "");
    lines.push("## 3. Files", "");
    for (const f of files) lines.push(`### ${f.title} — ${f.path}`, "", fence(f.language, f.code), "");
    lines.push("## 4. Local dev loop (no account)", "", ...devLoop(guide.language).map((s) => `- ${s}`), "", "## 5. Make it production", "", ...PRODUCTION.map((s) => `- ${s}`), "", "## Next", "", ...next.map((n) => `- ${n.tool} ${JSON.stringify(n.arguments)} — ${n.why}`));

    return {
      text: lines.join("\n"),
      structured: { sdkVersion: sdkVersion(knowledge), status: "plan" as const, language: guide.language, framework, guideId: guide.id, project, detected, ...mismatch, notes, install, steps: guide.steps, files, devLoop: devLoop(guide.language), production: PRODUCTION, next },
    };
  },
});
