/**
 * A log line said once per distinct key, not once per run: what a host logs for a release's own fault (rules that
 * overlap, 0.4.8), which every run of that release would otherwise repeat. The memory is capped, so a long-lived host
 * cannot grow it without bound: at the cap it forgets everything and may say a line again.
 *
 * @example
 * ```ts
 * const overlaps = new OnceLog();
 * if (overlaps.first([generation, tag])) log({ event: "variant_rules_overlap", tag, generation });
 * ```
 */
export class OnceLog {
  private readonly seen = new Set<string>();
  private readonly cap: number;

  constructor(cap = 1024) {
    this.cap = cap;
  }

  /** True the first time this key is seen (since the memory was last cleared); the key's parts are compared as JSON. */
  first(key: readonly unknown[]): boolean {
    const text = JSON.stringify(key);
    if (this.seen.has(text)) return false;
    if (this.seen.size >= this.cap) this.seen.clear();
    this.seen.add(text);
    return true;
  }
}
