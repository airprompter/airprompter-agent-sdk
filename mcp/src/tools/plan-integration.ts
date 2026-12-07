/**
 * `plan_integration`: the first call. From the customer's goal and the manifests the coding agent pastes, it works
 * out the language, the framework and the SDK pin, and answers with a whole plan: the exact install line, the one
 * composition-root module that owns `ap` (full file), the framework wiring as before and after, a test, the local
 * `airprompter dev` loop, the swaps that make it production, and the next ids to call. It asks at most one question,
 * and only when the answer changes the plan; it still shows the plan for its best guess first.
 *
 * @example
 * ```ts
 * import { planIntegration } from "./plan-integration.js";
 *
 * const result = planIntegration.run({ goal: "Add AirPrompter to my LangGraph agent", manifests: [{ filename: "pyproject.toml", content }] }, ctx);
 * // result.structured.framework === "langgraph", result.structured.language === "python"
 * ```
 */

import { z } from "zod";

import { detectStack, guideFor, installLine, type DetectedStack } from "../knowledge/detect.js";
import type { Guide, Knowledge, Language, Structure } from "../knowledge/types.js";
import { MAX_CODE, badInput, fence, languageSchema, nextCallSchema, sdkVersion, sdkVersionSchema, snippetLanguage, snippetSchema, versionLine } from "./common.js";
import { defineTool } from "./types.js";

const PROJECTS = ["new-app", "existing-codebase", "serverless", "worker"] as const;

const manifestSchema = z.object({
  filename: z.string().max(256).optional().describe("package.json, pyproject.toml, requirements.txt, a lockfile name…"),
  content: z.string().min(1).max(MAX_CODE).describe("The file's text (or an excerpt), at most 64 KiB"),
});

/** Words in a goal that name a language or a framework, when no manifest says. */
function fromGoal(knowledge: Knowledge, goal: string): { language?: Language; framework?: string } {
  const text = goal.toLowerCase();
  const language: Language | undefined = /\b(python|pip|pyproject|django|fastapi|flask)\b/.test(text) ? "python" : /\b(typescript|javascript|node(\.js)?|npm|next\.js|ts)\b/.test(text) ? "typescript" : undefined;
  const names = [...new Set(knowledge.guides.map((g) => g.framework))].sort((a, b) => b.length - a.length);
  const aliases: Record<string, string[]> = { "ai-sdk": ["vercel ai", "ai sdk", "ai-sdk"], "openai-agents": ["openai agents", "agents sdk", "openai-agents"], "pydantic-ai": ["pydantic ai", "pydantic-ai", "pydanticai"], "claude-agent-sdk": ["claude agent sdk", "claude-agent-sdk"], "google-adk": ["google adk", "adk"], "microsoft-agent-framework": ["microsoft agent framework", "agent framework", "semantic kernel", "autogen"], llamaindex: ["llamaindex", "llama index", "llama-index"], langgraph: ["langgraph", "lang graph"], langchain: ["langchain", "lang chain"], anthropic: ["anthropic", "claude"], openai: ["openai"] };
  let framework: string | undefined;
  for (const name of names) {
    if ((aliases[name] ?? [name]).some((alias) => text.includes(alias))) {
      framework = name;
      break;
    }
  }
  return { ...(language ? { language } : {}), ...(framework ? { framework } : {}) };
}

function code(knowledge: Knowledge, path: string) {
  return knowledge.snippets.get(path) ?? "";
}

function installFor(knowledge: Knowledge, guide: Guide, stack: DetectedStack): { command: string; frameworkPackages: string[]; note: string } {
  const version = guide.language === "typescript" ? knowledge.facts.sdkVersion.typescript : knowledge.facts.sdkVersion.python;
  const satellites = stack.satellites.map((s) => s.package.replace(/\[.*$/, ""));
  const fact = [...knowledge.facts.typescript.adapters, ...knowledge.facts.python.adapters].find((a) => a.id === guide.adapter);
  if (guide.language === "typescript") {
    const peers = Object.entries(fact?.peers ?? {});
    return { command: installLine("typescript", version, { satellites }), frameworkPackages: peers.map(([name, range]) => `${name} (${range})`), note: peers.length ? `The framework is an optional peer: keep the versions you use (the SDK's peer ranges are ${peers.map(([n, r]) => `${n} ${r}`).join(", ")}).` : "No framework peer is needed for this path." };
  }
  const extras = fact?.extra ? [fact.extra] : [];
  return { command: installLine("python", version, { extras, satellites }), frameworkPackages: fact?.extraRequires ?? [], note: fact?.extra ? `The [${fact.extra}] extra brings ${(fact.extraRequires ?? []).join(", ")}; add your provider's own package.` : "Add the extra for the client your framework calls ([openai], [anthropic] or [litellm]) if you instrument it." };
}

function devLoop(language: Language): string[] {
  const env = language === "typescript" ? "AIRPROMPTER_BASE_URL=http://127.0.0.1:4180 AIRPROMPTER_AGENT_KEY=apa_dev_local npm start" : "AIRPROMPTER_BASE_URL=http://127.0.0.1:4180 AIRPROMPTER_AGENT_KEY=apa_dev_local python -m app.main";
  return [
    "Get the `airprompter` CLI: a single executable on each cli/v… GitHub release (not on npm or PyPI): https://github.com/airprompter/airprompter-agent-sdk/releases?q=cli%2Fv&expanded=true",
    "Put your prompts in prompts/<slot path>.md (support.reply → prompts/support/reply.md), with front matter naming `model:` and `variables:`; add prompts/.gitignore with `.airprompter-dev/` (keys.json there is a private signing key).",
    "Run `airprompter dev ./prompts --port 4180`: a local registry, no account; every save is a new generation.",
    `Run your app against it: \`${env}\`. The composition root reads the local root from prompts/.airprompter-dev/root.pub.json when AIRPROMPTER_BASE_URL is set.`,
    "Runs report to the local registry too: rows land under prompts/.airprompter-dev/telemetry/.",
  ];
}

const PRODUCTION = [
  "The key: AIRPROMPTER_AGENT_KEY comes from your secret store (the Agent key from the AirPrompter console), never apa_dev_local, never in source, logs or argv.",
  "The root: unset AIRPROMPTER_BASE_URL in production; the composition root then pins AirPrompter's production root (already in source) and reads its root document from api.airprompter.com.",
  "The ids: AIRPROMPTER_ORG_ID, AIRPROMPTER_AGENT_ID and AIRPROMPTER_TARGET name your agent and environment (e.g. prod) as the console shows them.",
  "The subject: pass your user's id as the run's subject so each user stays on one version and an A/B split spreads across users.",
  "Lifetime: a long-running server starts once and polls on its own; call stop() on shutdown. Serverless: sync mode on_invoke and ap.invoke per invocation.",
  "Feedback: keep each answer's run reference on your server and send ap.feedback(runRef, { thumbs }) when your user rates it.",
];

export const planIntegration = defineTool({
  name: "plan_integration",
  title: "Plan an AirPrompter SDK integration",
  category: "Add AirPrompter to an app or agent",
  example: "Add AirPrompter to my LangChain agent so its prompts come from approved versions",
  description:
    "Add AirPrompter to my LangChain / LangGraph / OpenAI / Mastra agent, or start a new agent with the AirPrompter Agent SDK. Paste package.json, pyproject.toml, requirements or a lockfile excerpt: returns the detected stack, the exact install line, the composition-root module that owns `ap` (full file), the framework wiring before and after, a test, the local dev loop, the production swaps and the next ids. Read-only; nothing leaves this server. Use first when building with the SDK.",
  inputSchema: {
    goal: z.string().max(2000).optional().describe("What the customer asked for, in their words"),
    language: languageSchema.optional().describe("Overrides what the manifests say"),
    framework: z.string().max(64).optional().describe("A framework id from the framework list (langchain, langgraph, openai, …); overrides detection"),
    project: z.enum(PROJECTS).optional().describe("new-app, existing-codebase, serverless or worker"),
    manifests: z
      .array(manifestSchema)
      .max(4)
      .refine((list) => list.reduce((sum, m) => sum + m.content.length, 0) <= MAX_CODE, "the manifests together are at most 64 KiB")
      .optional()
      .describe("Pasted manifest or lockfile text, at most 64 KiB in all; never a path"),
  },
  outputSchema: {
    sdkVersion: sdkVersionSchema,
    language: languageSchema,
    framework: z.string(),
    guideId: z.string(),
    project: z.enum(PROJECTS),
    detected: z.object({ language: z.string().optional(), frameworks: z.array(z.object({ framework: z.string(), package: z.string(), version: z.string().optional() })), sdkPin: z.string().optional() }),
    versionNotice: z.object({ theirs: z.string(), ours: z.string(), upgrade: z.string(), matchingServer: z.string(), message: z.string() }).optional(),
    notes: z.array(z.string()),
    install: z.object({ command: z.string(), frameworkPackages: z.array(z.string()), note: z.string() }),
    steps: z.array(z.string()),
    files: z.array(snippetSchema),
    devLoop: z.array(z.string()),
    production: z.array(z.string()),
    question: z.string().optional(),
    next: z.array(nextCallSchema),
  },
  run(input, ctx) {
    const { knowledge } = ctx;
    const stack = detectStack(knowledge, input.manifests ?? []);
    const goal = fromGoal(knowledge, input.goal ?? "");
    const frameworks = [...new Set(knowledge.guides.map((g) => g.framework))].sort();
    if (input.framework && !frameworks.includes(input.framework)) return badInput(knowledge, `No framework "${input.framework.slice(0, 64)}".`, frameworks);
    let question: string | undefined;
    let language = input.language ?? stack.language ?? goal.language;
    if (!language) {
      language = "typescript";
      question = "Is the app TypeScript (Node) or Python? This plan assumes TypeScript.";
    }
    let framework = input.framework ?? stack.frameworks.find((f) => guideFor(knowledge, f.framework, language!))?.framework ?? goal.framework;
    if (framework && !guideFor(knowledge, framework, language)) {
      const other = knowledge.guides.filter((g) => g.framework === framework).map((g) => g.id);
      return badInput(knowledge, `${framework} has no ${language} guide (${other.length ? `guides: ${other.join(", ")}` : "none"}). Frameworks with a ${language} guide:`, [...new Set(knowledge.guides.filter((g) => g.language === language).map((g) => g.framework))].sort());
    }
    if (!framework) {
      framework = language === "typescript" ? "openai" : "openai";
      question ??= "Which framework does the agent use (LangChain, LangGraph, OpenAI Agents, Mastra, AI SDK, Pydantic AI, a direct OpenAI or Anthropic client…)? This plan assumes the OpenAI client.";
    }
    const guide = guideFor(knowledge, framework, language)!;
    const project = input.project ?? ((input.manifests?.length ?? 0) > 0 ? "existing-codebase" : "new-app");
    const structure = knowledge.structures.find((s) => s.id === project) as Structure;
    const install = installFor(knowledge, guide, stack);

    const picked = [...guide.files];
    if (project === "serverless" || project === "worker") for (const f of structure.files[language]) if (f.role === "main" && !picked.some((p) => p.path === f.path)) picked.push(f);
    const files = picked.map((f) => ({ role: f.role, path: f.path, title: f.title, language: snippetLanguage(f.path), code: code(knowledge, f.path) }));
    const notes = [...stack.notes];
    if (guide.kind === "fallback") notes.push(`${guide.name} has no AirPrompter adapter yet; this plan uses the client-level fallback and never an invented adapter API.`);
    const promise = guide.adapter ? [...knowledge.facts.typescript.adapters, ...knowledge.facts.python.adapters].find((a) => a.id === guide.adapter) : undefined;
    if (promise && !knowledge.facts.stability.inside.includes(promise.import)) notes.push(`${promise.import} is outside the 1.0 promise (docs/stability.md): a minor release may change it, so pin the SDK exactly.`);

    const next = [
      { tool: "get_framework_guide", arguments: { id: guide.id }, why: "the framework's traps, options and streaming rules in full" },
      { tool: "get_project_structure", arguments: { kind: project, language }, why: "where each file goes, marked SDK-required or recommended" },
      { tool: "review_integration", arguments: { code: "<the changed file>", language, framework }, why: "check the change against the SDK's rules before you finish" },
      ...(guide.kind === "fallback" ? [{ tool: "get_adapter_contract", arguments: { language }, why: "the contract and checklist for writing a real adapter" }] : []),
    ];

    const lines: string[] = [versionLine(knowledge), "", `# Plan: ${guide.name}, ${language === "typescript" ? "TypeScript" : "Python"} (${structure.title.toLowerCase()})`, "", guide.summary, ""];
    if (stack.mismatch) lines.push(`**Version:** ${stack.mismatch.message}`, "");
    for (const note of notes) lines.push(`- Note: ${note}`);
    if (notes.length) lines.push("");
    lines.push("## 1. Install (exact pins)", "", fence("sh", install.command), install.note, "", "## 2. Steps", "", ...guide.steps.map((s, i) => `${i + 1}. ${s}`), "");
    lines.push("## 3. Files", "");
    for (const f of files) lines.push(`### ${f.title} — ${f.path}`, "", fence(f.language, f.code), "");
    lines.push("## 4. Local dev loop (no account)", "", ...devLoop(language).map((s) => `- ${s}`), "", "## 5. Make it production", "", ...PRODUCTION.map((s) => `- ${s}`), "");
    if (question) lines.push(`**One question:** ${question}`, "");
    lines.push("## Next", "", ...next.map((n) => `- ${n.tool} ${JSON.stringify(n.arguments)} — ${n.why}`));

    return {
      text: lines.join("\n"),
      structured: {
        sdkVersion: sdkVersion(knowledge),
        language,
        framework,
        guideId: guide.id,
        project,
        detected: { ...(stack.language ? { language: stack.language } : {}), frameworks: stack.frameworks.map((f) => ({ framework: f.framework, package: f.package, ...(f.version ? { version: f.version } : {}) })), ...(stack.sdk ? { sdkPin: `${stack.sdk.package}${stack.sdk.spec ? ` ${stack.sdk.spec}` : ""}` } : {}) },
        ...(stack.mismatch ? { versionNotice: stack.mismatch } : {}),
        notes,
        install,
        steps: guide.steps,
        files,
        devLoop: devLoop(language),
        production: PRODUCTION,
        ...(question ? { question } : {}),
        next,
      },
    };
  },
});
