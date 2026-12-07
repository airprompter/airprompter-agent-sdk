/**
 * The server's instructions, sent once at initialize: what this server is for, which call comes first, and what it
 * is not for, so a host routes "save this prompt" to the AirPrompter MCP and a local-only request to neither. Kept
 * under 3,500 characters (a test holds it).
 *
 * @example
 * ```ts
 * import { SERVER_INSTRUCTIONS } from "./instructions.js";
 *
 * new McpServer(info, { instructions: SERVER_INSTRUCTIONS });
 * ```
 */

export const SERVER_INSTRUCTIONS = [
  "AirPrompter Agent SDK server: for a coding agent adding the AirPrompter Agent SDK (TypeScript @airprompter/agent-sdk, Python airprompter-agent) to the customer's own app or agent, in their codebase.",
  "Use it when the customer says things like: add AirPrompter to my LangChain / LangGraph / OpenAI Agents / Mastra / AI SDK / Pydantic AI agent; start a new agent with the AirPrompter SDK; version our agent's prompts and roll them out; how does the SDK fit my framework; check my AirPrompter integration; my framework has no adapter.",
  "Start with plan_integration: pass the customer's goal and paste the manifests (package.json, pyproject.toml, requirements, a lockfile excerpt). It returns the install line, the composition-root module that owns `ap`, the framework wiring, a test, the local dev loop and the next calls. Then get_framework_guide for one framework in depth, get_project_structure for where files go, review_integration on the changed code before finishing, search_sdk_docs and read_sdk_doc for anything else, get_adapter_contract when there is no adapter.",
  "Every answer is for the SDK version this server ships with and says which; when the customer's manifest pins another version, the plan says so and gives the upgrade line.",
  "Patterns every answer follows: one composition root starts `ap` once and pins the root in source; agents and clients are given `ap` (or the framework's context or DI carries it); prompts are never built inline; one request is one run and a stream is read inside it; the run reference stays on the server; packages are pinned exactly on one version.",
  "Everything here is read-only and stateless. It never reads a path: paste the code and manifests. Over stdio nothing leaves the machine.",
  "Not for: saving, finding, sharing or running prompts, templates, workflows or skills in an AirPrompter account (that is the AirPrompter MCP server); anything the customer wants kept local or in another product; general coding unrelated to the AirPrompter SDK.",
].join("\n\n");
