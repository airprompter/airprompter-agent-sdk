/**
 * The tools, in the one order every host sees them. `mcp/tool-inventory.json` lists the same names in the same order
 * under customer categories, and a test holds the two equal: a tool is added here and there together, or not at all.
 *
 * @example
 * ```ts
 * import { TOOL_NAMES } from "./registry.js";
 *
 * TOOL_NAMES; // ["plan_integration", "list_frameworks", …, "get_adapter_contract"]
 * ```
 */

import { getAdapterContract } from "./get-adapter-contract.js";
import { getFrameworkGuide } from "./get-framework-guide.js";
import { getProjectStructure } from "./get-project-structure.js";
import { listFrameworks } from "./list-frameworks.js";
import { planIntegration } from "./plan-integration.js";
import { readSdkDoc } from "./read-sdk-doc.js";
import { reviewIntegration } from "./review-integration.js";
import { searchSdkDocs } from "./search-sdk-docs.js";
import type { ToolDefinition } from "./types.js";

// Each tool keeps its own schema types; the list holds them as the shared interface.
export const TOOLS: readonly ToolDefinition[] = [planIntegration, listFrameworks, getFrameworkGuide, getProjectStructure, reviewIntegration, searchSdkDocs, readSdkDoc, getAdapterContract] as unknown as readonly ToolDefinition[];

/** The tool names, in registry order. */
export const TOOL_NAMES: readonly string[] = Object.freeze(TOOLS.map((tool) => tool.name));
