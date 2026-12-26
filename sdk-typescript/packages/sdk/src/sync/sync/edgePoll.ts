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

const FALLBACK_MS = 300_000;
const REFRESH_MAX_MS = 3_600_000;
const POINTER_URL = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?\/[A-Za-z0-9._~/%-]*$/;

/** A pointer URL the server may hand this host: https, a plain host and path; no credentials, query or fragment. */
export function pointerUrlOk(url: unknown): url is string {
  return typeof url === "string" && url.length <= 2048 && POINTER_URL.test(url);
}

export type EdgeRead = { status: "ok"; generation: number; etag: string | null; holds: RolloutHold[] | null } | { status: "not_modified" } | { status: "unavailable" };
export type EdgePlan = "quiet" | "wait" | "origin" | "origin_no_root";

/** The pointer, checked. Anything but a `304` or a well-formed pointer is `unavailable`. Never throws. */
export async function readEdge(client: SyncClient, url: string, etag: string | null): Promise<EdgeRead> {
  try {
    const edge = await client.edgePointer(url, etag);
    if (edge.status !== "ok") return edge;
    const { generation, holds } = edge.pointer;
    if (!Number.isInteger(generation) || generation < 1) return { status: "unavailable" };
    return { status: "ok", generation, etag: edge.etag, holds: holds === undefined ? null : parseRolloutHolds(holds) };
  } catch {
    return { status: "unavailable" };
  }
}

/** One pointer URL's state. Each poll: `reads(now)`, then `plan(...)`, then `done(...)` after an origin pass. */
export class EdgePoll {
  /** Sent only once this host holds what the pointer named, so a pass that failed is never hidden behind a `304`. */
  etag: string | null = null;
  holds: RolloutHold[] | null = null;
  failing = false;
  answered = false;
  private readonly pollMs: number;
  private named = 0;
  private probeMs = 0;
  private probeDelay = 0;
  private dueMs: number | null = null;
  private rootDueMs = 0;
  private retries = 0;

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

  /**
   * `quiet`: the pointer names nothing newer. `wait`: it cannot answer and the origin is not due. `origin`: a pass now;
   * `origin_no_root`: a pass that leaves the root document out (a spaced fallback). `seen` is the newest generation held.
   */
  plan(now: number, read: EdgeRead | null, { seen, leaseSeconds }: { seen: number; leaseSeconds: number }): EdgePlan {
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
        this.etag = read.generation <= seen ? read.etag : null;
        if (read.generation > Math.max(seen, this.named)) {
          this.retries = 0;
          this.dueMs = now;
        }
        this.named = read.generation;
      }
    }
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
