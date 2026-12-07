/**
 * Reads the stack out of text the coding agent pastes: a `package.json`, a `pyproject.toml`, a `requirements.txt`, a
 * lockfile excerpt, or source code. It finds the language, the frameworks (by the package and import names each
 * guide lists), their versions, and the AirPrompter SDK pin, and compares that pin with the SDK version this server's
 * content is for. Pure string work: it never reads a file, and a manifest it cannot parse is read line by line.
 *
 * @example
 * ```ts
 * import { detectStack } from "./detect.js";
 *
 * const stack = detectStack(knowledge, [{ content: packageJsonText }]);
 * // { language: "typescript", primary: "langchain", sdk: { exact: true, version: "1.0.0-rc.7", … }, mismatch: { … } }
 * ```
 */

import type { Guide, Knowledge, Language } from "./types.js";

export interface DetectedPackage {
  name: string;
  spec: string;
  language: Language;
}

export interface DetectedFramework {
  framework: string;
  package: string;
  version: string | undefined;
}

export interface SdkPin {
  package: string;
  spec: string;
  exact: boolean;
  version: string | undefined;
}

export interface VersionNotice {
  theirs: string;
  ours: string;
  upgrade: string;
  matchingServer: string;
  message: string;
}

export interface DetectedStack {
  language: Language | undefined;
  frameworks: DetectedFramework[];
  /** The framework a plan or a guide should start from, by the precedence below. */
  primary: string | undefined;
  sdk: SdkPin | undefined;
  satellites: SdkPin[];
  mismatch: VersionNotice | undefined;
  notes: string[];
}

/** When several frameworks are present, the most specific wins: an agent framework over the client it calls. */
export const FRAMEWORK_PRECEDENCE = ["openai-agents", "mastra", "pydantic-ai", "claude-agent-sdk", "crewai", "google-adk", "llamaindex", "microsoft-agent-framework", "langchain", "langgraph", "ai-sdk", "litellm", "anthropic", "openai", "steps"];

const TS_SDK = "@airprompter/agent-sdk";
const PY_SDK = "airprompter-agent";
const SATELLITES = /^(@airprompter\/(agent-otel|datastore-[\w-]+|keyprovider-[\w-]+)|airprompter-(agent-otel|datastore-[\w-]+))$/;

/** Every package name and version spec a manifest or lockfile excerpt names. */
export function readPackages(text: string): DetectedPackage[] {
  const out = new Map<string, DetectedPackage>();
  const add = (name: string, spec: string, language: Language) => {
    const key = `${language}:${name.toLowerCase()}`;
    if (!out.has(key) || (out.get(key)!.spec === "" && spec !== "")) out.set(key, { name, spec: spec.trim(), language });
  };
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const json = JSON.parse(trimmed) as Record<string, unknown>;
      for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        const deps = json[field];
        if (deps && typeof deps === "object") for (const [name, spec] of Object.entries(deps)) if (typeof spec === "string") add(name, spec, "typescript");
      }
      const packages = json.packages;
      if (packages && typeof packages === "object") {
        for (const [path, entry] of Object.entries(packages)) {
          const name = path.replace(/^.*node_modules\//, "");
          const version = (entry as { version?: unknown } | null)?.version;
          if (name && typeof version === "string") add(name, version, "typescript");
        }
      }
      return [...out.values()];
    } catch {
      // Not JSON after all (a fragment): read it line by line below.
    }
  }
  const lines = text.split(/\r?\n/);
  let lockName: string | undefined;
  for (const line of lines) {
    const npmLine = /^\s*"(@?[a-z0-9][\w./-]*)"\s*:\s*"([^"]*)"\s*,?\s*$/i.exec(line);
    if (npmLine && /^[\^~<>=*\d]|^(latest|next|workspace:|npm:)/.test(npmLine[2]!) && !/^(name|version|description|main|type|license|module|types)$/.test(npmLine[1]!)) {
      add(npmLine[1]!, npmLine[2]!, "typescript");
      continue;
    }
    const yarnLine = /^\s*"?(@?[a-z0-9][\w./-]*)@(?:npm:)?([~^]?\d[\w.-]*)/i.exec(line);
    if (yarnLine && yarnLine[1]!.includes("/") === yarnLine[1]!.startsWith("@")) {
      add(yarnLine[1]!, yarnLine[2]!, "typescript");
      continue;
    }
    const tomlName = /^\s*name\s*=\s*"([^"]+)"\s*$/.exec(line);
    if (tomlName) {
      lockName = tomlName[1];
      continue;
    }
    const tomlVersion = /^\s*version\s*=\s*"([^"]+)"\s*$/.exec(line);
    if (tomlVersion && lockName) {
      add(lockName, `==${tomlVersion[1]}`, "python");
      lockName = undefined;
      continue;
    }
    const poetry = /^\s*([A-Za-z0-9][\w.-]*)\s*=\s*(?:"([^"]*)"|\{[^}]*version\s*=\s*"([^"]*)")/.exec(line);
    if (poetry && !/^(name|version|description|readme|requires-python|python|license|build-backend|testpaths|addopts)$/.test(poetry[1]!)) {
      add(poetry[1]!, poetry[2] ?? poetry[3] ?? "", "python");
      continue;
    }
    for (const match of line.matchAll(/(?:^|["'\s,[])([A-Za-z0-9][\w.-]*)(\[[^\]]*\])?\s*((?:===|==|>=|<=|~=|!=|>|<)\s*[\w.*+!-]+(?:\s*,\s*(?:===|==|>=|<=|~=|!=|>|<)\s*[\w.*+!-]+)*)?(?=["',\s\]]|$)/g)) {
      const name = match[1]!;
      if (/^\d/.test(name) || /^(python|requires|dependencies|project|tool|version|name)$/i.test(name)) continue;
      const looksPython = Boolean(match[3]) || /^\s*[\w.-]+(\[[^\]]*\])?\s*$/.test(line) || /^\s*"[\w.-]+(\[[^\]]*\])?[^"]*",?\s*$/.test(line);
      if (looksPython) add(match[2] ? `${name}${match[2]}` : name, (match[3] ?? "").replace(/\s+/g, ""), "python");
    }
  }
  return [...out.values()];
}

const bare = (name: string) => name.replace(/\[.*$/, "").toLowerCase().replace(/_/g, "-");
const versionOf = (spec: string): string | undefined => /^(?:==|===)?\s*v?(\d+\.\d+[\w.+-]*)$/.exec(spec.trim())?.[1];
const isExact = (spec: string): boolean => versionOf(spec) !== undefined;

/** `1.0.0rc8` (PEP 440) as npm's `1.0.0-rc.8`, and back. */
export const pepToSemver = (v: string): string => v.replace(/^(\d+\.\d+\.\d+)(a|b|rc)(\d+)$/, (_m, base: string, kind: string, n: string) => `${base}-${kind === "a" ? "alpha" : kind === "b" ? "beta" : "rc"}.${n}`);
export const semverToPep = (v: string): string => v.replace(/^(\d+\.\d+\.\d+)-(alpha|beta|rc)\.(\d+)$/, (_m, base: string, kind: string, n: string) => `${base}${kind === "alpha" ? "a" : kind === "beta" ? "b" : "rc"}${n}`);

function frameworksOf(knowledge: Knowledge, names: Set<string>, language: Language | undefined, versions: Map<string, string | undefined>): DetectedFramework[] {
  const found = new Map<string, DetectedFramework>();
  for (const guide of knowledge.guides) {
    if (language && guide.language !== language) continue;
    for (const pkg of guide.packages) {
      if (names.has(bare(pkg)) && !found.has(guide.framework)) found.set(guide.framework, { framework: guide.framework, package: pkg, version: versions.get(bare(pkg)) });
    }
  }
  return [...found.values()].sort((a, b) => rank(a.framework) - rank(b.framework));
}

const rank = (framework: string) => {
  const at = FRAMEWORK_PRECEDENCE.indexOf(framework);
  return at === -1 ? FRAMEWORK_PRECEDENCE.length : at;
};

/** The stack a set of pasted manifests describes. */
export function detectStack(knowledge: Knowledge, manifests: ReadonlyArray<{ filename?: string | undefined; content: string }>): DetectedStack {
  const packages = manifests.flatMap((m) => readPackages(m.content).map((p) => (m.filename && /\.(toml|txt|lock|cfg)$|requirements/i.test(m.filename) && p.language === "typescript" && !p.name.startsWith("@") ? { ...p, language: "python" as Language } : p)));
  const ts = packages.filter((p) => p.language === "typescript");
  const py = packages.filter((p) => p.language === "python");
  const hasTsSdk = ts.some((p) => p.name === TS_SDK);
  const hasPySdk = py.some((p) => bare(p.name) === PY_SDK);
  const fromName = manifests.find((m) => m.filename)?.filename ?? "";
  const language: Language | undefined = hasTsSdk && !hasPySdk ? "typescript" : hasPySdk && !hasTsSdk ? "python" : /package(-lock)?\.json|yarn\.lock|pnpm-lock/i.test(fromName) ? "typescript" : /pyproject|requirements|poetry\.lock|uv\.lock|setup\.cfg|Pipfile/i.test(fromName) ? "python" : ts.length > py.length ? "typescript" : py.length > 0 ? "python" : undefined;
  const chosen = language === "typescript" ? ts : language === "python" ? py : [];
  const names = new Set(chosen.map((p) => bare(p.name)));
  const versions = new Map(chosen.map((p) => [bare(p.name), versionOf(p.spec.replace(/^[\^~]/, ""))]));
  const frameworks = frameworksOf(knowledge, names, language, versions);
  const sdkPkg = chosen.find((p) => bare(p.name) === (language === "typescript" ? TS_SDK : PY_SDK));
  const sdk: SdkPin | undefined = sdkPkg ? { package: sdkPkg.name, spec: sdkPkg.spec, exact: isExact(sdkPkg.spec), version: versionOf(sdkPkg.spec) } : undefined;
  const satellites = chosen.filter((p) => SATELLITES.test(bare(p.name))).map((p) => ({ package: p.name, spec: p.spec, exact: isExact(p.spec), version: versionOf(p.spec) }));
  const notes: string[] = [];
  if (sdk && !sdk.exact) notes.push(`${sdk.package} is not pinned exactly (${sdk.spec || "no version"}). While the SDK is on a release candidate, pin every AirPrompter package exactly, all on one version.`);
  const mismatch = language && sdk?.version ? noticeFor(knowledge, language, sdk, satellites) : undefined;
  return { language, frameworks, primary: frameworks[0]?.framework, sdk, satellites, mismatch, notes };
}

function noticeFor(knowledge: Knowledge, language: Language, sdk: SdkPin, satellites: SdkPin[]): VersionNotice | undefined {
  const ours = language === "typescript" ? knowledge.facts.sdkVersion.typescript : knowledge.facts.sdkVersion.python;
  const theirs = sdk.version!;
  if (theirs === ours) return undefined;
  const upgrade = installLine(language, ours, { extras: extrasOf(sdk.package), satellites: satellites.map((s) => bare(s.package)) });
  const theirsSemver = language === "python" ? pepToSemver(theirs) : theirs;
  const matchingServer = `npx -y @airprompter/agent-sdk-mcp@${theirsSemver}`;
  return { theirs, ours, upgrade, matchingServer, message: `Your manifest pins ${sdk.package} ${theirs}; this content is for ${ours}. Upgrade with \`${upgrade}\`, or run the server that matches your version (\`${matchingServer}\`, if that version of the server was published).` };
}

const extrasOf = (name: string): string[] => /\[([^\]]*)\]/.exec(name)?.[1]?.split(",").map((e) => e.trim()).filter(Boolean) ?? [];

/** The exact install line for the SDK at a version, with Python extras and any satellites on the same version. */
export function installLine(language: Language, version: string, options: { extras?: string[]; satellites?: string[] } = {}): string {
  if (language === "typescript") return ["npm install --save-exact", `${TS_SDK}@${version}`, ...(options.satellites ?? []).map((s) => `${s}@${version}`)].join(" ");
  const extras = options.extras?.length ? `[${options.extras.join(",")}]` : "";
  return ["pip install", `"${PY_SDK}${extras}==${version}"`, ...(options.satellites ?? []).map((s) => `"${s}==${version}"`)].join(" ");
}

/** Language and frameworks read from source code: our adapter imports first, then the frameworks' own. */
export function detectFromCode(knowledge: Knowledge, code: string, hint?: Language): { language: Language; frameworks: string[] } {
  const python = /^\s*(from\s+[\w.]+\s+import\s|import\s+[\w.]+\s*$|def\s+\w+\s*\(|async\s+def\s|class\s+\w+\s*[(:])/m.test(code);
  const typescript = /^\s*(import\s.+\sfrom\s+["']|import\s+["']|export\s|const\s|let\s|interface\s)|=>/m.test(code);
  const language: Language = hint ?? (python && !typescript ? "python" : typescript && !python ? "typescript" : /from\s+["']/.test(code) ? "typescript" : "python");
  const imported = new Set<string>();
  if (language === "typescript") for (const m of code.matchAll(/from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)/g)) imported.add((m[1] ?? m[2] ?? m[3])!);
  else for (const m of code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) imported.add((m[1] ?? m[2])!);
  const found = new Set<string>();
  for (const spec of imported) {
    const ours = /^@airprompter\/agent-sdk\/frameworks\/([\w-]+)$/.exec(spec) ?? /^airprompter_agent\.frameworks\.(\w+)$/.exec(spec);
    if (ours && ours[1] !== "contract") found.add(adapterFramework(knowledge, language, ours[1]!));
  }
  for (const guide of knowledge.guides) {
    if (guide.language !== language) continue;
    for (const pkg of guide.packages) {
      for (const spec of imported) {
        const root = language === "typescript" ? spec : spec.split(".")[0];
        const name = language === "typescript" ? pkg : pkg.replace(/-/g, "_");
        if (spec === pkg || spec.startsWith(`${pkg}/`) || root === name || spec === name || spec.startsWith(`${name}.`)) found.add(guide.framework);
      }
    }
  }
  return { language, frameworks: [...found].sort((a, b) => rank(a) - rank(b)) };
}

function adapterFramework(knowledge: Knowledge, language: Language, adapter: string): string {
  const adapters = language === "typescript" ? knowledge.facts.typescript.adapters : knowledge.facts.python.adapters;
  return adapters.find((a) => a.adapter === adapter)?.framework ?? adapter.replace(/_/g, "-");
}

/** The guide for a framework in a language, if there is one. */
export function guideFor(knowledge: Knowledge, framework: string, language: Language): Guide | undefined {
  return knowledge.guides.find((g) => g.framework === framework && g.language === language);
}
