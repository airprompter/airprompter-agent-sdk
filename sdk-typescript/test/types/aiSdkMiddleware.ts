/**
 * Compile-only (AIR-2625): `airprompterMiddleware(...)` is each supported AI SDK's own `LanguageModelMiddleware` with
 * no cast. `npm run typecheck` checks it (tsconfig.json takes `test/**`); nothing runs it, since it is not a
 * `*.test.ts`. `ai` is AI SDK 7, `ai-v6` and `ai-v5` are the earlier majors in the peer range (`ai >= 5`), installed
 * under aliases for their types only.
 *
 *   $ npm run typecheck
 */

import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware as Middleware7 } from "ai";
import type { LanguageModelMiddleware as Middleware6 } from "ai-v6";
import type { LanguageModelMiddleware as Middleware5 } from "ai-v5";
import type { MockLanguageModelV4 } from "ai/test";

import { airprompterMiddleware, type AiSdkMiddleware } from "../../packages/sdk/src/frameworks/ai-sdk.js";

declare const ap: Parameters<typeof airprompterMiddleware>[0];
declare const model: MockLanguageModelV4;
declare const someVersion: "v1" | "v2" | "v3" | "v4" | undefined;

// AI SDK 7: the default stamps, `"v4"`, and the example's own line.
export const seven: Middleware7[] = [airprompterMiddleware(ap, { slot: "s" }), airprompterMiddleware(ap, { slot: "s", version: "v4" })];
export const wrapped: LanguageModel = wrapLanguageModel({ model, middleware: airprompterMiddleware(ap, { slot: "support.reply" }) });
export const stacked: LanguageModel = wrapLanguageModel({ model, middleware: [airprompterMiddleware(ap, { slot: "a" }), airprompterMiddleware(ap, { slot: "b", modelFor: () => model })] });

// AI SDK 6 types `specificationVersion: "v3"` as required: `version: "v3"` says so, and the default does not.
export const six: Middleware6 = airprompterMiddleware(ap, { slot: "s", version: "v3" });
// @ts-expect-error -- the default carries `v4`, which AI SDK 6's type refuses (its run time does not read the stamp)
export const sixDefault: Middleware6 = airprompterMiddleware(ap, { slot: "s" });
// @ts-expect-error -- a stamp for another major
export const sixWrong: Middleware6 = airprompterMiddleware(ap, { slot: "s", version: "v4" });

// AI SDK 5: the default stamps and `"v2"`.
export const five: Middleware5[] = [airprompterMiddleware(ap, { slot: "s" }), airprompterMiddleware(ap, { slot: "s", version: "v2" })];

// A version not known until run time gets the general type, still AI SDK 7's middleware.
export const general: AiSdkMiddleware = airprompterMiddleware(ap, { slot: "s", ...(someVersion ? { version: someVersion } : {}) });
export const generalSeven: Middleware7 = general;
