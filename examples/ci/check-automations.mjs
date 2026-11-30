#!/usr/bin/env node
/**
 * The static check for the two no-code examples, `examples/n8n/` and `examples/zapier/`. Neither runs in the
 * `examples` job (an n8n workflow needs a running n8n, a Zap runs only in Zapier's cloud), so this holds each one
 * against the integration it uses, built from this commit:
 *
 * - **n8n:** every `n8n-nodes-airprompter.*` node in `workflow.json` names a node, type version, operation and
 *   parameters that the built package in `integrations/n8n` declares, with every option value one the node offers and
 *   every required parameter set; each other node is one of n8n's own, at a version and with parameters recorded
 *   below, read from the n8n release the node's live check runs; the OpenAI step runs Get Prompt's text on its model
 *   with Simplify Output off and feeds Report Run, which detects its usage; the connections and each `$('…')`
 *   reference name a node in the workflow; the slot and its variables match the prompt file.
 * - **Zapier:** every AirPrompter step in `zap.json` names an action, label and input fields the built app in
 *   `integrations/zapier` declares, the variable fields match the prompt file, and every `{{N.key}}` mapped from an
 *   AirPrompter step is one of its output fields.
 * - **Both READMEs:** each `npm run` script exists in the integration's `package.json`, the package file and the
 *   pinned tool versions are the ones the integration uses, the steps and outputs are named, and every relative link
 *   (and its `#anchor`) resolves.
 *
 * It needs the integration built (`npm run build` writes `dist/`). The CI jobs `integration-n8n` and
 * `integration-zapier` run it after their build.
 *
 * @example
 * ```sh
 * $ (cd integrations/n8n && npm ci --legacy-peer-deps && npm run build)
 * $ node examples/ci/check-automations.mjs n8n
 * $ (cd integrations/zapier && npm ci && npm run build)
 * $ node examples/ci/check-automations.mjs zapier
 * ```
 */

import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const errors = [];
const fail = (where, message) => errors.push(`${relative(repo, resolve(repo, where))}: ${message}`);
// A README wraps its lines, so a name it holds may span one; the checks read its text with all whitespace as one space.
const prose = (path) => readFileSync(path, "utf8").replace(/\s+/g, " ");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const isExpression = (value) => typeof value === "string" && value.startsWith("=");

/**
 * The n8n release `N8N_OWN_NODES` was read from. It must equal the n8n the node's live check runs
 * (`integrations/n8n/scripts/live-n8n.mjs`): bumping that version fails this check until the table is read again.
 */
const N8N_OWN_NODES_VERSION = "2.49.8";

/**
 * n8n's own nodes the workflow uses, as n8n 2.49.8 declares them (the version the README names). The OpenAI node:
 * `packages/@n8n/nodes-langchain/nodes/vendors/OpenAi/v2` at tag `n8n@2.49.8` (versions 2–2.3; resource `text`,
 * operation `response` "Message a Model", its parameters in `actions/text/response.operation.ts`). `null` accepts
 * any value.
 */
const N8N_OWN_NODES = {
  "n8n-nodes-base.manualTrigger": { versions: [1], parameters: {} },
  "n8n-nodes-base.set": { versions: [3.4], parameters: { mode: ["raw", "manual"], jsonOutput: null, options: null } },
  "@n8n/n8n-nodes-langchain.openAi": {
    versions: [2, 2.1, 2.2, 2.3],
    parameters: { resource: ["text"], operation: ["response"], modelId: null, responses: null, simplify: null, builtInTools: null, options: null },
  },
};

/** A prompt file's slot and variables, by `airprompter dev`'s rules (`cli/src/commands/dev.ts`). */
function promptFile(relative) {
  const path = join(repo, "examples", "prompts", relative);
  const raw = readFileSync(path, "utf8").replace(/\r\n/g, "\n");
  const front = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  const meta = Object.fromEntries((front?.[1] ?? "").split("\n").map((line) => /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line)).filter(Boolean).map((m) => [m[1].toLowerCase(), m[2].trim()]));
  const body = front ? raw.slice(front[0].length) : raw;
  const variables = meta.variables !== undefined
    ? meta.variables.split(",").map((v) => v.trim()).filter(Boolean).map((v) => {
        const head = v.split("=")[0].trim().replace(/~$/, "");
        return { name: head.replace(/[!?]$/, ""), required: /[!?]$/.test(head) };
      })
    : [...new Set([...body.matchAll(/\{\{\s*([A-Za-z_][\w]*)\s*\}\}/g)].map((m) => m[1]))].map((name) => ({ name, required: false }));
  return { slot: meta.tag ?? relative.replace(/\.(md|txt|prompt)$/, "").split("/").join(".").toLowerCase(), variables };
}

function checkVariables(where, given, prompt) {
  const names = new Set(prompt.variables.map((v) => v.name));
  for (const name of given) if (!names.has(name)) fail(where, `variable "${name}" is not one the slot ${prompt.slot} declares (${[...names].join(", ") || "none"})`);
  for (const v of prompt.variables) if (v.required && !given.includes(v.name)) fail(where, `the slot ${prompt.slot}'s required variable "${v.name}" is not filled`);
}

/** n8n's displayOptions: shown when every `show` entry matches and no `hide` entry does. */
function visible(property, values) {
  const { show = {}, hide = {} } = property.displayOptions ?? {};
  const matches = ([name, allowed]) => allowed.includes(values[name]);
  return Object.entries(show).every(matches) && !Object.entries(hide).some(matches);
}

function checkValue(where, property, value) {
  if (isExpression(value)) {
    if (property.noDataExpression) fail(where, `${property.name} takes no expression`);
    return;
  }
  // An options list loaded at run time (the slot) has no static values to hold it against.
  if (property.type === "options" && property.options && !property.options.some((option) => option.value === value)) {
    fail(where, `${property.name} is ${JSON.stringify(value)}, not one of ${property.options.map((o) => JSON.stringify(o.value)).join(", ")}`);
  }
  if (property.type === "collection") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(where, `${property.name} must be an object`);
    for (const [key, inner] of Object.entries(value)) {
      const option = property.options.find((o) => o.name === key);
      if (!option) fail(where, `${property.name}.${key} is not one of its fields (${property.options.map((o) => o.name).join(", ")})`);
      else checkValue(`${where} › ${property.name}`, option, inner);
    }
  }
  if (property.type === "resourceMapper") {
    if (typeof value !== "object" || value === null || !["defineBelow", "autoMapInputData"].includes(value.mappingMode)) fail(where, `${property.name} must be { mappingMode: "defineBelow" | "autoMapInputData", value }`);
  }
}

/** A Markdown file's relative links, each resolved, with its #anchor matched against the target's headings. */
function checkLinks(readmePath) {
  const text = readFileSync(readmePath, "utf8").replace(/```[\s\S]*?```/g, "");
  // GitHub's heading anchors: lower case, punctuation dropped except - and _, spaces to -.
  const slug = (heading) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
  for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z]+:/i.test(target)) continue;
    const [path, anchor] = target.split("#");
    const file = path ? resolve(dirname(readmePath), path) : readmePath;
    if (!existsSync(file)) {
      fail(readmePath, `the link ${target} names a missing file`);
      continue;
    }
    if (anchor && file.endsWith(".md")) {
      const headings = [...readFileSync(file, "utf8").replace(/```[\s\S]*?```/g, "").matchAll(/^#{1,6}\s+(.*)$/gm)].map((m) => slug(m[1]));
      if (!headings.includes(anchor)) fail(readmePath, `the link ${target} names a heading that ${path || "this file"} does not have`);
    }
  }
}

/** Each `npm run <script>` in the README's shell blocks, against the package.json of the folder the block is in. */
function checkNpmScripts(readmePath, integration, pkg) {
  const blocks = [...readFileSync(readmePath, "utf8").matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]);
  let seen = 0;
  for (const block of blocks) {
    if (!block.includes(`integrations/${integration}`)) continue;
    for (const [, script] of block.matchAll(/npm run ([\w:-]+)/g)) {
      seen += 1;
      if (!pkg.scripts?.[script]) fail(readmePath, `\`npm run ${script}\` names a script integrations/${integration}/package.json does not have`);
    }
  }
  if (!seen) fail(readmePath, `no shell block builds integrations/${integration}`);
}

async function checkN8n() {
  const where = "examples/n8n/workflow.json";
  const integration = join(repo, "integrations", "n8n");
  const pkg = readJson(join(integration, "package.json"));
  const require = createRequire(join(integration, "package.json"));
  const load = (file) => {
    const path = join(integration, file);
    if (!existsSync(path)) throw new Error(`${path} is missing: build the integration first (cd integrations/n8n && npm run build)`);
    return Object.values(require(path)).map((Type) => new Type());
  };
  const nodeTypes = new Map(pkg.n8n.nodes.flatMap(load).map((node) => [`${pkg.name}.${node.description.name}`, node.description]));
  const credentialTypes = new Set(pkg.n8n.credentials.flatMap(load).map((credential) => credential.name));

  const workflow = readJson(join(repo, where));
  const names = new Set();
  for (const node of workflow.nodes) {
    if (names.has(node.name)) fail(where, `two nodes are named ${node.name}`);
    names.add(node.name);
  }
  for (const [from, outputs] of Object.entries(workflow.connections ?? {})) {
    if (!names.has(from)) fail(where, `a connection starts at ${from}, which is not a node`);
    for (const target of (outputs.main ?? []).flat()) if (!names.has(target.node)) fail(where, `${from} connects to ${target.node}, which is not a node`);
  }
  // $('Name'), $("Name") and the older $node["Name"] all name a node; JSON.stringify escapes a double quote as \".
  const references = /\$\(\s*(\\?["'])(.+?)\1\s*\)|\$node\[(\\?["'])(.+?)\3\]/g;
  for (const match of JSON.stringify(workflow.nodes).matchAll(references)) {
    const ref = match[2] ?? match[4];
    if (!names.has(ref)) fail(where, `an expression reads the node ${ref}, which is not a node`);
  }

  const prompt = promptFile("support/triage.md");
  let airprompterNodes = 0;
  for (const node of workflow.nodes) {
    const at = `${where} › ${node.name}`;
    const own = N8N_OWN_NODES[node.type];
    if (own) {
      if (!own.versions.includes(node.typeVersion)) fail(at, `${node.type} version ${node.typeVersion} is not one of ${own.versions.join(", ")}`);
      for (const [key, value] of Object.entries(node.parameters ?? {})) {
        if (!(key in own.parameters)) fail(at, `${node.type} has no parameter ${key}`);
        else if (own.parameters[key] && !own.parameters[key].includes(value)) fail(at, `${key} is ${JSON.stringify(value)}, not one of ${own.parameters[key].join(", ")}`);
      }
      continue;
    }
    const description = nodeTypes.get(node.type);
    if (!description) {
      fail(at, `${node.type} is neither a node in ${pkg.name} (${[...nodeTypes.keys()].join(", ")}) nor one of n8n's own this check knows`);
      continue;
    }
    airprompterNodes += 1;
    const versions = [description.version].flat();
    if (!versions.includes(node.typeVersion)) fail(at, `type version ${node.typeVersion} is not one of ${versions.join(", ")}`);
    for (const name of Object.keys(node.credentials ?? {})) {
      if (!credentialTypes.has(name) || !description.credentials.some((c) => c.name === name)) fail(at, `credential type ${name} is not the node's`);
    }
    const parameters = node.parameters ?? {};
    const values = Object.fromEntries(description.properties.map((p) => [p.name, p.default]));
    Object.assign(values, parameters);
    for (const [key, value] of Object.entries(parameters)) {
      const property = description.properties.find((p) => p.name === key && visible(p, values));
      if (!property) fail(at, `${key} is not a parameter this operation shows`);
      else checkValue(at, property, value);
    }
    for (const property of description.properties) {
      if (property.required && visible(property, values) && (values[property.name] === "" || values[property.name] === undefined)) fail(at, `required parameter ${property.name} is not set`);
    }
    if (parameters.operation === "getPrompt") {
      if (parameters.slot !== prompt.slot) fail(at, `slot is ${parameters.slot}, but the README serves ${prompt.slot} from examples/prompts`);
      checkVariables(at, Object.keys(parameters.variables?.value ?? {}), prompt);
    }
  }
  if (!airprompterNodes) fail(where, `no ${pkg.name} node`);

  // The run itself: the model step runs what Get Prompt served, keeps the raw output (Simplify Output off, so `usage`
  // is there to detect), and feeds Report Run. Each of these passes the parameter checks above when wrong.
  const byName = new Map(workflow.nodes.map((n) => [n.name, n]));
  const next = (name) => (workflow.connections?.[name]?.main ?? []).flat().map((c) => byName.get(c.node));
  const get = workflow.nodes.find((n) => n.parameters?.operation === "getPrompt");
  const model = get && next(get.name).find((n) => n?.type === "@n8n/n8n-nodes-langchain.openAi");
  if (!model) fail(where, "Get Prompt does not feed an OpenAI node");
  else {
    const at = `${where} › ${model.name}`;
    const p = model.parameters;
    if (p.simplify !== false) fail(at, "Simplify Output must be off (simplify: false): the simplified output has no usage for Report Run to detect");
    if (p.modelId?.mode !== "id" || !String(p.modelId?.value).includes("$json.model")) fail(at, "the model must be Get Prompt's, by ID: { mode: \"id\", value: \"={{ $json.model }}\" }");
    const message = p.responses?.values?.[0];
    if (p.responses?.values?.length !== 1 || message?.type !== "text" || !String(message?.content).includes("$json.prompt")) fail(at, "the one message must be Get Prompt's text: { type: \"text\", content: \"={{ $json.prompt }}\" }");
    const report = next(model.name).find((n) => n?.parameters?.operation === "reportRun");
    if (!report) fail(at, "it does not feed Report Run");
    else {
      if (report.parameters.usageFrom !== "detect") fail(`${where} › ${report.name}`, "Token Usage must be Detect From Input Item, to read the model step's usage");
      if (!String(report.parameters.runRef ?? "").includes(`$('${get.name}')`)) fail(`${where} › ${report.name}`, `Run Reference must be ${get.name}'s runRef`);
    }
  }

  const readme = join(repo, "examples", "n8n", "README.md");
  const text = prose(readme);
  checkNpmScripts(readme, "n8n", pkg);
  for (const [, file] of text.matchAll(/(n8n-nodes-airprompter-[\w.-]+?)\.tgz/g)) {
    if (file !== `${pkg.name}-${pkg.version}`) fail(readme, `${file}.tgz is not what npm pack writes (${pkg.name}-${pkg.version}.tgz)`);
  }
  const liveN8n = /n8nVersion: process\.env\.N8N_VERSION\?\.trim\(\) \|\| "([^"]+)"/.exec(readFileSync(join(integration, "scripts", "live-n8n.mjs"), "utf8"))?.[1];
  if (liveN8n !== N8N_OWN_NODES_VERSION) fail("examples/ci/check-automations.mjs", `N8N_OWN_NODES was read from n8n ${N8N_OWN_NODES_VERSION}, but the node's live check runs ${liveN8n}: read the nodes again and move both`);
  for (const [, version] of text.matchAll(/n8n[@ ](\d+\.\d+\.\d+)/g)) if (version !== liveN8n) fail(readme, `n8n ${version} is not the n8n the node's live check runs (${liveN8n})`);
  const openAi = workflow.nodes.find((n) => n.type === "@n8n/n8n-nodes-langchain.openAi");
  if (openAi && !text.includes(`OpenAI node at version ${openAi.typeVersion}`)) fail(readme, `does not say the workflow uses the OpenAI node at version ${openAi.typeVersion}`);
  if (!text.includes(prompt.slot)) fail(readme, `does not name the slot ${prompt.slot}`);
  checkLinks(readme);
}

async function checkZapier() {
  const where = "examples/zapier/zap.json";
  const integration = join(repo, "integrations", "zapier");
  const pkg = readJson(join(integration, "package.json"));
  const appPath = join(integration, "dist", "zapier", "app.js");
  if (!existsSync(appPath)) throw new Error(`${appPath} is missing: build the integration first (cd integrations/zapier && npm run build)`);
  const { default: App } = await import(pathToFileURL(appPath).href);
  const { VARIABLE_PREFIX } = await import(pathToFileURL(join(integration, "dist", "zapier", "steps.js")).href);

  const zap = readJson(join(repo, where));
  const prompt = promptFile(zap.prompt.replace(/^\.\.\/prompts\//, ""));
  if (zap.slot !== prompt.slot) fail(where, `slot ${zap.slot} is not ${prompt.slot}, the slot ${zap.prompt} serves`);
  const readme = join(repo, "examples", "zapier", "README.md");
  const text = prose(readme);

  zap.steps.forEach((step, index) => {
    const at = `${where} › step ${index + 1}`;
    for (const [field, mapped] of Object.entries(step.inputs ?? {})) {
      for (const [, from, key] of String(mapped).matchAll(/\{\{(\d+)\.(\w+)\}\}/g)) {
        const source = zap.steps[Number(from) - 1];
        if (!source || Number(from) > index) fail(at, `${field} maps step ${from}, which does not come before it`);
        else if (source.action) {
          const output = App.creates[source.action]?.operation.outputFields?.find((f) => f.key === key);
          if (!output) fail(at, `${field} maps ${key}, which ${source.label} does not output`);
          else if (!text.includes(`**${output.label}**`)) fail(readme, `does not name ${source.label}'s output **${output.label}**`);
        } else if (!(source.outputs ?? []).includes(key)) fail(at, `${field} maps ${key}, which step ${from} does not list`);
      }
    }
    if (!step.action) {
      if (!text.includes(`**${step.app}**`)) fail(readme, `does not name the step **${step.app}**`);
      return;
    }
    const action = App.creates[step.action];
    if (!action) return fail(at, `${step.action} is not an action of the app (${Object.keys(App.creates).join(", ")})`);
    if (action.display.label !== step.label) fail(at, `${step.action}'s label is ${action.display.label}, not ${step.label}`);
    if (!text.includes(`**${action.display.label}**`)) fail(readme, `does not name the step **${action.display.label}**`);
    const fields = action.operation.inputFields.filter((f) => typeof f === "object");
    const variables = [];
    for (const key of Object.keys(step.inputs ?? {})) {
      if (key.startsWith(VARIABLE_PREFIX)) variables.push(key.slice(VARIABLE_PREFIX.length));
      else {
        const field = fields.find((f) => f.key === key);
        if (!field) fail(at, `${key} is not an input field of ${step.label} (${fields.map((f) => f.key).join(", ")})`);
        else if (!text.includes(`| ${field.label} |`) && !text.includes(`**${field.label}**`)) fail(readme, `does not name ${step.label}'s field ${field.label}`);
      }
    }
    for (const field of fields) if (field.required && !(field.key in (step.inputs ?? {}))) fail(at, `${step.label}'s required field ${field.key} is not set`);
    if (step.action === "get_prompt") {
      checkVariables(at, variables, prompt);
      if (step.inputs.slot !== prompt.slot) fail(at, `slot is ${step.inputs.slot}, not ${prompt.slot}`);
    }
  });

  checkNpmScripts(readme, "zapier", pkg);
  const cli = /zapier-platform-cli@([\w.-]+)/.exec(pkg.scripts.validate)?.[1];
  for (const [, version] of text.matchAll(/zapier-platform-cli@([\w.-]+)/g)) if (version !== cli) fail(readme, `zapier-platform-cli@${version} is not the version the app is validated with (${cli})`);
  if (!text.includes(prompt.slot)) fail(readme, `does not name the slot ${prompt.slot}`);
  checkLinks(readme);
}

const checks = { n8n: checkN8n, zapier: checkZapier };
const chosen = process.argv.slice(2);
for (const name of chosen) if (!checks[name]) {
  console.error(`usage: node examples/ci/check-automations.mjs [${Object.keys(checks).join("|")}]…`);
  process.exit(2);
}
for (const name of chosen.length ? chosen : Object.keys(checks)) {
  await checks[name]();
  console.log(`${name}: checked`);
}
if (errors.length) {
  console.error(errors.map((e) => `✗ ${e}`).join("\n"));
  process.exit(1);
}
console.log("The no-code examples match their integrations.");
