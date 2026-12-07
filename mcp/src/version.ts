/**
 * This package's version (lockstep with the SDK) and the SDK version the bundled knowledge describes, both from the
 * generated JSON modules (the generator copies the version from mcp/package.json; a test holds them equal), so the
 * server never answers for an SDK version it was not built from and reads no file at run time.
 *
 * @example
 * ```ts
 * import { KNOWLEDGE_SDK_VERSION, SDK_MCP_VERSION } from "./version.js";
 *
 * console.log(`airprompter-agent-sdk ${SDK_MCP_VERSION}, content for SDK ${KNOWLEDGE_SDK_VERSION}`);
 * ```
 */

import curated from "./generated/knowledge.json" with { type: "json" };
import facts from "./generated/sdk-facts.json" with { type: "json" };

/** `@airprompter/agent-sdk-mcp`'s own version. */
export const SDK_MCP_VERSION: string = curated.mcpVersion;

/** The TypeScript SDK version the knowledge is for (Python spells it in PEP 440, e.g. 1.0.0rc8). */
export const KNOWLEDGE_SDK_VERSION: string = facts.sdkVersion.typescript;
