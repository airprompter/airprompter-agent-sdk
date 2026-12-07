/**
 * Test helpers: an in-process MCP client connected to a fresh server over the SDK's in-memory transport, so a test
 * speaks the real protocol without stdio or HTTP.
 *
 * @example
 * ```ts
 * const { client, close } = await connectInMemory();
 * await client.callTool({ name: "list_frameworks", arguments: {} });
 * await close();
 * ```
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createSdkMcpServer } from "../src/server.js";

export async function connectInMemory() {
  const server = createSdkMcpServer();
  const client = new Client({ name: "sdk-mcp-test", version: "0.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}
