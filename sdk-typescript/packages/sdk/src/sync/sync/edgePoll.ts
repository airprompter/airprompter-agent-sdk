/**
 * When a resident poll reads the CDN's edge pointer, and when it goes to the API: one small state machine, no I/O of its
 * own beyond `readEdge`. The Python twin is `edge_poll.py`; both run `protocol/vectors/edge-poll.json`.
 *
 * The pointer is unsigned: it only ever decides *when* to read the signed manifest, never what is trusted. While it
 * answers and names nothing newer, a poll makes no API request, except one origin pass (root document and manifest) each
 * `refreshMs`: it keeps the lease, bounds a pinned pointer and picks up a renewed root. When a pointer that used to
 * answer stops, the fleet must not move to the API together: each host's origin passes are spread over, then spaced by,
 * `FALLBACK_MS` (the heartbeat still names a newer generation at its own cadence). A pointer that never answered here
 * (an egress rule that allows the API only) leaves the host polling the origin at its poll interval, as with no pointer.
 *
 * @example
 * ```ts
 * const read = edge.reads(now) ? await readEdge(client, edge.url, edge.etag) : null;
 * const plan = edge.plan(now, read, { seen, leaseSeconds });
 * if (plan === "origin" || plan === "origin_no_root") edge.done(now, { plan, answered: await sync(plan === "origin"), seen, leaseSeconds });
 * ```
 */

import { parseRolloutHolds } from "../../core/index.js";
import type { RolloutHold, SyncClient } from "../../core/index.js";

export const FALLBACK_MS = 300_000;
const REFRESH_MAX_MS = 3_600_000;
const POINTER_URL = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?\/[A-Za-z0-9._~/%-]*$/;

/** A pointer URL the server may hand this host: https, a plain host and path; no credentials, query or fragment. */
export function pointerUrlOk(url: unknown): url is string {
  return typeof url === "string" && url.length <= 2048 && POINTER_URL.test(url);
}

/**
 * What a heartbeat answer says about the pointer. A missing URL is the kill switch only beside a `latestGeneration`: an
 * answer with neither came from a server that could not read its pointer record, and says nothing (`keep`).
 */
export function pointerWord(answer: { edgePointerUrl?: unknown; latestGeneration?: unknown }): { word: "use"; url: string } | { word: "keep" | "withdraw" | "refuse" } {
  const { edgePointerUrl: url, latestGeneration: latest } = answer;
  if (pointerUrlOk(url)) return { word: "use", url };
  if (url !== undefined && url !== null && url !== "") return { word: "refuse" };
  return { word: typeof latest === "number" && Number.isInteger(latest) && latest >= 0 ? "withdraw" : "keep" };
}

/**
 * The same of a manifest answer's `x-agent-edge-pointer-url`. Not every service sends the header, so a missing one is the
 * kill switch only where an earlier answer carried it (`named`).
 */
export function headerWord(url: string | null, named: boolean): ReturnType<typeof pointerWord> {
  return pointerWord({ edgePointerUrl: url, latestGeneration: named ? 0 : null });
}

/** One read of the pointer's holds: `document` is the whole pointer as text, its identity (a `304` names the one last fetched). */
export interface PointerHolds {
  document: string;
  holds: RolloutHold[] | null;
}

/** How many pointer documents a host remembers: more than a CDN's locations lag behind each other. */
const SEEN_DOCUMENTS = 16;

const holdsKey = (holds: readonly RolloutHold[]): string => JSON.stringify(holds.map((hold) => [hold.experimentId, hold.atStepIndex]).sort());

/**
 * Whether a pointer's rollout holds may count beside the API's. Holds carry no revision, so the order is learned: an API
 * answer that carries holds supersedes the pointer document last read, and while that document says something else its
 * holds are ignored, however often a stuck CDN repeats it. `ask`: this host cannot tell which side is newer (the first
 * document since it started or since the URL changed, or one read before that came back: a lagging CDN location, or a hold
 * set as it was), so the API must be read now.
 */
export class HoldOrder {
  private last: string | null = null;
  private readonly seen = new Set<string>();
  private superseded: string | null = null;
  private origin: string | null = null;

  /** The API's answer carried holds. */
  heardOrigin(holds: readonly RolloutHold[]): void {
    this.origin = holdsKey(holds);
    this.superseded = this.last;
  }

  readPointer({ document, holds }: PointerHolds): { take: boolean; ask: boolean } {
    const first = this.last === null;
    const again = this.last === document;
    const back = !again && this.seen.delete(document);
    this.last = document;
    this.seen.add(document);
    for (const oldest of this.seen) if (this.seen.size > SEEN_DOCUMENTS) this.seen.delete(oldest);
    if (!holds) return { take: false, ask: false };
    // No API answer to compare with (a restart, or a service that serves no holds there): the pointer is all there is.
    if (this.origin === null) return { take: true, ask: back || (first && holds.length > 0) };
    // An earlier document came back: what the API said then may be old by now too, so nothing counts until it answers.
    if (back) {
      this.origin = "";
      this.superseded = document;
      return { take: false, ask: true };
    }
    if (holdsKey(holds) === this.origin) return { take: true, ask: false };
    if (first) this.superseded = document;
    return document === this.superseded ? { take: false, ask: !again } : { take: true, ask: false };
  }

  /** Another pointer URL: its first document is not known to be newer than anything. */
  moved(): void {
    this.last = null;
  }
}

export type EdgeRead = ({ status: "ok"; generation: number; etag: string | null } & PointerHolds) | { status: "not_modified" } | { status: "unavailable" };
export type EdgePlan = "quiet" | "wait" | "origin" | "origin_no_root";

/** The pointer, checked. Anything but a `304` or a well-formed pointer is `unavailable`. Never throws. */
export async function readEdge(client: SyncClient, url: string, etag: string | null): Promise<EdgeRead> {
  try {
    const edge = await client.edgePointer(url, etag);
    if (edge.status !== "ok") return edge;
    const { generation, holds } = edge.pointer;
    if (!Number.isInteger(generation) || generation < 1) return { status: "unavailable" };
    return { status: "ok", generation, etag: edge.etag, holds: holds === undefined ? null : parseRolloutHolds(holds), document: JSON.stringify(edge.pointer) };
  } catch {
    return { status: "unavailable" };
  }
}

/** One pointer URL's state. Each poll: `reads(now)`, then `plan(...)`, then `done(...)` after an origin pass. */
export class EdgePoll {
  /** Sent only once this host holds what the pointer named, so a pass that failed is never hidden behind a `304`. */
  etag: string | null = null;
  holds: RolloutHold[] | null = null;
  document = "";
  failing = false;
  answered = false;
  private readonly pollMs: number;
  private named = 0;
  /** The newest generation the pointer sent this host to the origin for. */
  private tried = 0;
  private probeMs = 0;
  private probeDelay = 0;
  private dueMs: number | null = null;
  private rootDueMs = 0;
  private retries = 0;
  private asking = false;
  private askMs = 0;

  constructor(readonly url: string, pollSeconds: number, private readonly random: () => number) {
    this.pollMs = pollSeconds * 1000;
  }

  private soon(delayMs: number): number {
    // Only ever earlier than the bound, by up to 20 %: hosts spread out and no bound is exceeded.
    return delayMs * (0.8 + 0.2 * this.random());
  }

  private refreshMs(leaseSeconds: number): number {
    // Half the lease, less one late poll, so the lease never lapses on the pointer's silence alone.
    return Math.max(0, Math.min(REFRESH_MAX_MS, leaseSeconds * 500) - 1.2 * this.pollMs);
  }

  /** Whether this poll reads the pointer: always while it answers; a failing one is tried again with a backoff. */
  reads(now: number): boolean {
    return !this.failing || now >= this.probeMs;
  }

  /** Something only the API can settle (a failed heartbeat, holds in doubt): the next poll goes there, at most once in `FALLBACK_MS`. */
  ask(): void {
    this.asking = true;
  }

  /**
   * `quiet`: the pointer names nothing newer. `wait`: it cannot answer and the origin is not due. `origin`: a pass now;
   * `origin_no_root`: a pass that leaves the root document out (a spaced fallback). `seen` is the newest generation held;
   * `failures`, that the API's last pass failed, whoever made it, or that a heartbeat named a generation the pointer has
   * not shown: only the API's answer ends that, so it is asked until it does.
   */
  plan(now: number, read: EdgeRead | null, { seen, leaseSeconds, failures = false }: { seen: number; leaseSeconds: number; failures?: boolean }): EdgePlan {
    // Anywhere in the first window: a fleet started together must not refresh together.
    this.dueMs ??= this.rootDueMs = now + this.random() * this.refreshMs(leaseSeconds);
    if (read?.status === "unavailable") {
      if (this.answered && !this.failing) this.dueMs = Math.min(this.dueMs, now + this.random() * FALLBACK_MS);
      this.failing = true;
      this.probeDelay = Math.min(this.answered ? FALLBACK_MS : REFRESH_MAX_MS, this.probeDelay * 2 || FALLBACK_MS);
      this.probeMs = now + this.soon(this.probeDelay);
    } else if (read) {
      this.failing = false;
      this.answered = true;
      this.probeDelay = 0;
      if (read.status === "ok") {
        this.holds = read.holds;
        this.document = read.document;
        this.etag = read.generation <= seen ? read.etag : null;
        if (read.generation > Math.max(seen, this.named)) {
          // A lagging location names it again and again: only a generation not tried yet ends a backoff.
          if (read.generation > this.tried) this.retries = 0;
          if (this.retries === 0) this.dueMs = now;
          this.tried = Math.max(this.tried, read.generation);
        }
        this.named = read.generation;
      }
    }
    if (this.asking && now >= this.askMs) {
      this.asking = false;
      // A pass that failed is already being retried, with its own backoff.
      if (this.retries === 0) {
        this.dueMs = Math.min(this.dueMs, now);
        this.askMs = now + this.soon(FALLBACK_MS);
      }
    }
    // A failed pass this pointer did not make (before it was adopted, a forced sync) has no retry pending yet.
    if (failures && this.retries === 0) this.dueMs = Math.min(this.dueMs, now);
    if (this.failing && !this.answered) return "origin";
    if (now < this.dueMs) return this.failing || this.named > seen ? "wait" : "quiet";
    return this.failing && this.retries === 0 && now < this.rootDueMs ? "origin_no_root" : "origin";
  }

  /** After an origin pass: `answered` when the origin's answer was taken (not refused, not unavailable). */
  done(now: number, { plan, answered, seen, leaseSeconds }: { plan: EdgePlan; answered: boolean; seen: number; leaseSeconds: number }): void {
    const refresh = this.refreshMs(leaseSeconds);
    if (answered && seen >= this.named) {
      this.retries = 0;
      this.dueMs = now + this.soon(this.failing ? Math.min(refresh, FALLBACK_MS) : refresh);
      if (plan === "origin") this.rootDueMs = now + this.soon(refresh);
      return;
    }
    this.retries += 1;
    this.dueMs = now + this.soon(Math.min(FALLBACK_MS, this.pollMs * 2 ** Math.min(this.retries - 1, 10)));
  }
}
