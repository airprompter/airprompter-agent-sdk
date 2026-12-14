/**
 * The Zapier connection: custom auth over an agent's Update key, the client each step builds from it, and the one
 * place an `AutomationError` becomes a Zapier error.
 *
 * Fields: the agent id, the Update key (a password field), the environment the key is bound to (default `prod`), the
 * API base URL (default the production API; only AirPrompter's production or dev API is accepted, see `baseUrlOf`),
 * and an advanced root key, only for a local development registry (`airprompter dev`'s `root.pub.json`).
 *
 * Errors, mapped for Zapier's own retry semantics:
 * - `unauthorized` → `ExpiredAuthError` (Zapier asks the user to reconnect);
 * - retryable (AirPrompter unreachable with nothing usable stored, a report not delivered, a lapsed lease, storage
 *   down) → `ThrottledError` with a delay, so Zapier runs the step again later instead of dropping it;
 * - everything else (a slot that is not in the release, a missing variable, a disabled slot, a tampered copy with
 *   AirPrompter answering, and since SDK 1.0.0-rc.6 a root that does not verify, `refused`, AIR-2565) →
 *   `z.errors.Error` with the code: the step fails with a sentence that says what to fix, and Zapier does not retry it.
 *
 * @example
 * ```ts
 * const perform = async (z, bundle) => withClient(z, bundle, (client) => client.listSlots());
 * ```
 */

import type { Bundle, ZObject } from "zapier-platform-core";
import { connectionLabel, createAutomationClient, isAutomationError, type AutomationClient, type HostedEnvironment, type P256PublicJwk } from "@airprompter/agent-sdk/frameworks/steps";
import { zapierDatastore, type ZapierCache } from "./storage.js";

export const PRODUCTION_API = "https://api.airprompter.com";
/** How long Zapier waits before running a retryable step again. */
export const RETRY_AFTER_SECONDS = 120;

export interface AuthData {
  agentId: string;
  updateKey: string;
  environment?: string;
  baseUrl?: string;
  rootKey?: string;
}

/**
 * Which hosted root signs this API's manifests, chosen by the API host, never by the environment: environments are
 * slugs the customer names (AIR-2695), all served by the same deployment. The production API is verified against the
 * prod root; the dev API (and a local registry, which brings its own root key) against the dev root.
 */
export function hostedEnvironmentOf(baseUrl: string): HostedEnvironment {
  return baseUrl.replace(/\/+$/, "").toLowerCase() === PRODUCTION_API ? "prod" : "dev";
}

function rootOf(raw: string | undefined): P256PublicJwk | undefined {
  if (!raw || !raw.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Root key must be the JSON of a public key ({\"kty\":\"EC\",\"crv\":\"P-256\",\"x\":…,\"y\":…}).");
  }
  const jwk = parsed as Partial<P256PublicJwk>;
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") throw new Error("Root key must be a P-256 public JWK.");
  return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
}

/** AirPrompter's dev deployment: its API, whose root this app also pins. */
export const DEV_API = "https://api.airprompter.dev";
/** The only hosts a connection may send its Update key to: AirPrompter's production and dev APIs. */
export const ALLOWED_API_HOSTS: readonly string[] = Object.freeze([new URL(PRODUCTION_API).hostname, new URL(DEV_API).hostname]);
/**
 * Set to `1` in the developer's own process (never on the deployed app) to let `zapier invoke`, the tests and the
 * conformance harness reach a registry on this machine (`airprompter dev`, `http://127.0.0.1:4180`) and use the Root
 * key field. Only `process.env` counts: a connection's user cannot set it.
 */
export const LOCAL_REGISTRY_ENV = "AIRPROMPTER_ZAPIER_LOCAL_REGISTRY";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The API base URL a connection may use: an https origin on one of `ALLOWED_API_HOSTS`, on the default port, with no
 * path, query or credentials. A registry on this machine (http or https) only with `LOCAL_REGISTRY_ENV` set to `1`.
 */
export function baseUrlOf(raw: string, { allowLocal = process.env[LOCAL_REGISTRY_ENV] === "1" }: { allowLocal?: boolean } = {}): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`API base URL is not a URL: ${raw}`);
  }
  const local = allowLocal && LOOPBACK.has(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new Error("API base URL must use https.");
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) throw new Error("API base URL is the origin only, like https://api.airprompter.com.");
  if (!local && (!ALLOWED_API_HOSTS.includes(url.hostname) || url.port !== "")) {
    throw new Error(`API base URL must be AirPrompter's API: ${ALLOWED_API_HOSTS.map((host) => `https://${host}`).join(" or ")}.`);
  }
  return url.origin;
}

/** The connection a step's auth fields describe: the base URL checked, and the signing root chosen by its host. */
export function connectionOf(auth: AuthData): { agentId: string; updateKey: string; environment: string; baseUrl: string; hostedEnvironment: HostedEnvironment; root?: P256PublicJwk } {
  const developer = process.env[LOCAL_REGISTRY_ENV] === "1";
  const baseUrl = baseUrlOf(String(auth.baseUrl ?? "").trim() || PRODUCTION_API, { allowLocal: developer });
  // A root key would replace the root this app pins, so whoever edits the connection could make it trust any root:
  // refused unless the app's own process opted in, before any request is made or any manifest is read.
  if (auth.rootKey && String(auth.rootKey).trim() && !developer) {
    throw new Error("Root key must be left empty: this app verifies AirPrompter's APIs against the roots it pins.");
  }
  const root = rootOf(auth.rootKey);
  return {
    agentId: String(auth.agentId ?? "").trim(),
    updateKey: String(auth.updateKey ?? "").trim(),
    environment: String(auth.environment ?? "").trim() || "prod",
    baseUrl,
    hostedEnvironment: hostedEnvironmentOf(baseUrl),
    ...(root ? { root } : {}),
  };
}

export function clientFor(z: ZObject, bundle: Bundle, overrides: { now?: () => number } = {}): AutomationClient {
  const connection = connectionOf(bundle.authData as unknown as AuthData);
  const { agentId, updateKey, environment } = connection;
  return createAutomationClient({
    ...connection,
    datastore: zapierDatastore(z.cache as unknown as ZapierCache, connectionLabel({ updateKey, agentId, environment })),
    ...(overrides.now ? { now: overrides.now } : {}),
    logger: (event) => z.console.log(JSON.stringify(event)),
  });
}

/** Run with a client; turn an `AutomationError` into the Zapier error with the right retry behaviour. */
export async function withClient<T>(z: ZObject, bundle: Bundle, body: (client: AutomationClient) => Promise<T>): Promise<T> {
  try {
    return await body(clientFor(z, bundle));
  } catch (error) {
    throw zapierError(z, error);
  }
}

export function zapierError(z: ZObject, error: unknown): Error {
  if (!isAutomationError(error)) return error instanceof Error ? error : new Error(String(error));
  if (error.code === "unauthorized") return new z.errors.ExpiredAuthError(error.message);
  if (error.retryable) return new z.errors.ThrottledError(error.message, RETRY_AFTER_SECONDS);
  return new z.errors.Error(error.message, error.code, 400);
}

export const authentication = {
  type: "custom" as const,
  fields: [
    { key: "agentId", label: "Agent ID", required: true, type: "string" as const, helpText: "The agent whose approved prompts these steps serve, shown on its Settings tab. [Where to find it](https://airprompter.com/docs/integrations#before-you-integrate)" },
    { key: "updateKey", label: "Update key", required: true, type: "password" as const, helpText: "An Agent key for that agent and environment, from its Settings › Keys. [About Agent keys](https://airprompter.com/docs/integrations#before-you-integrate)" },
    { key: "environment", label: "Environment", required: false, type: "string" as const, default: "prod", helpText: "The environment slug the key is bound to (often `prod`). [Environments](https://airprompter.com/docs/integrations#what-an-integration-is)" },
    { key: "baseUrl", label: "API base URL", required: false, type: "string" as const, default: PRODUCTION_API, helpText: "Leave as is, or use `https://api.airprompter.dev` for AirPrompter's dev deployment. [Base URL and root](https://airprompter.com/docs/integrations/typescript#the-root)" },
    { key: "rootKey", label: "Root key (advanced)", required: false, type: "text" as const, helpText: "Leave empty: this app pins the roots of both AirPrompter APIs and refuses a root key for them. [About roots](https://airprompter.com/docs/integrations/typescript#the-root)" },
  ],
  test: async (z: ZObject, bundle: Bundle) => {
    const result = await withClient(z, bundle, (client) => client.testConnection());
    if (!result.ok) throw new z.errors.Error(result.reason, "connection_failed", 401);
    return result;
  },
  connectionLabel: (_z: ZObject, bundle: Bundle) => {
    const auth = bundle.authData as unknown as AuthData;
    return `${auth.agentId} (${auth.environment || "prod"})`;
  },
};
