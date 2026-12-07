#!/usr/bin/env node
/**
 * The `airprompter-sdk-mcp` binary. With no flag it serves MCP over stdio, which is what a coding host launches;
 * `--http` serves the same tools over stateless Streamable HTTP on `--host` (default 127.0.0.1) and `--port`
 * (default 8787), for hosting. The server makes no outbound call either way, and over stdio nothing leaves the
 * machine. Logs go to stderr, never stdout (stdout is the MCP channel), and never carry a body.
 *
 *   $ airprompter-sdk-mcp                                  # stdio
 *   $ airprompter-sdk-mcp --http --port 8787 --host 0.0.0.0
 *   $ airprompter-sdk-mcp --version
 */

import { realpathSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { createHttpHandler } from "./transports/http.js";
import { serveStdio } from "./transports/stdio.js";
import { KNOWLEDGE_SDK_VERSION, SDK_MCP_VERSION } from "./version.js";

const USAGE = `airprompter-sdk-mcp ${SDK_MCP_VERSION} — the AirPrompter Agent SDK MCP server (content for SDK ${KNOWLEDGE_SDK_VERSION})

  airprompter-sdk-mcp                       serve over stdio (what a coding host launches)
  airprompter-sdk-mcp --http [--port 8787] [--host 127.0.0.1]
                                            serve stateless Streamable HTTP: POST /mcp, GET /healthz
  airprompter-sdk-mcp --version | --help
`;

export interface CliOptions {
  mode: "stdio" | "http" | "version" | "help";
  port: number;
  host: string;
}

/** Parses argv; throws a usage error on anything it does not know. */
export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { mode: "stdio", port: 8787, host: "127.0.0.1" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--http") options.mode = "http";
    else if (arg === "--version" || arg === "-v") options.mode = "version";
    else if (arg === "--help" || arg === "-h") options.mode = "help";
    else if (arg === "--port" || arg === "--host") {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      if (arg === "--port") {
        const port = Number(value);
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port must be 0–65535, not ${value}`);
        options.port = port;
      } else options.host = value;
    } else throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

function toRequest(req: IncomingMessage, host: string): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(new URL(req.url ?? "/", `http://${req.headers.host ?? host}`), { method: req.method ?? "GET", headers, ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" } : {}) } as RequestInit);
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}

export async function serveHttp(port: number, host: string) {
  // Bound to a loopback address, a browser page from elsewhere must not reach it (DNS rebinding): loopback origins only.
  const loopback = /^(127\.\d+\.\d+\.\d+|localhost|::1|\[::1\])$/.test(host);
  const handle = createHttpHandler({ loopbackOriginsOnly: loopback, onRequest: (e) => process.stderr.write(`${JSON.stringify(e)}\n`) });
  const server = createServer((req, res) => {
    handle(toRequest(req, host)).then((response) => send(res, response)).catch(() => {
      res.statusCode = 500;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  process.stderr.write(`airprompter-sdk-mcp ${SDK_MCP_VERSION} on http://${host}:${typeof address === "object" && address ? address.port : port}/mcp\n`);
  return server;
}

/** Node 22 or later (the SDK's floor): an older Node gets one clear line, not a stack trace. */
export function nodeSupported(version = process.versions.node): boolean {
  return Number(version.split(".")[0]) >= 22;
}

async function main(argv: readonly string[]): Promise<number> {
  if (!nodeSupported()) {
    process.stderr.write(`airprompter-sdk-mcp needs Node.js 22 or later; this is ${process.versions.node}.\n`);
    return 1;
  }
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (options.mode === "version") process.stdout.write(`${SDK_MCP_VERSION}\n`);
  else if (options.mode === "help") process.stdout.write(USAGE);
  else if (options.mode === "http") await serveHttp(options.port, options.host);
  else await serveStdio();
  return 0;
}

/** Whether this module is the process's entry, through any symlink (npm's bin links point at dist/main.js). */
function isEntry(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

// Run only as the entry point, so tests can import parseArgs.
if (isEntry()) {
  main(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exitCode = code;
  });
}
