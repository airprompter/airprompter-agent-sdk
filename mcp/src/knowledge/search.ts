/**
 * Ranked search over the SDK's docs sections: BM25 over each section's words, with its title and path counted
 * three times, so "langgraph interrupts" finds the LangGraph section's interrupt bullet before a passing mention.
 * Pure: an index is built once from the sections and answers every query from memory, deterministically (ties break
 * by section id), so two calls with the same query return the same list in the same order.
 *
 * @example
 * ```ts
 * import { buildIndex, searchIndex } from "./search.js";
 *
 * const index = buildIndex(knowledge.docs);
 * const hits = searchIndex(index, "rate a run thumbs", { limit: 5 }); // [{ id: "docs/telemetry.md#rate-a-run", … }]
 * ```
 */

import type { DocSection } from "./types.js";

export interface SearchHit {
  id: string;
  title: string;
  path: string;
  score: number;
  snippet: string;
}

interface Indexed {
  section: DocSection;
  terms: Map<string, number>;
  length: number;
}

export interface SearchIndex {
  docs: Indexed[];
  df: Map<string, number>;
  avgLength: number;
}

const STOP = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "on", "is", "it", "for", "with", "how", "do", "does", "i", "my", "what", "when", "be", "as", "at", "by", "this", "that", "can", "are", "from", "its", "your", "you"]);

/** Lower-case words of two or more letters or digits; camelCase and snake_case split too, keeping the whole word. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.match(/[A-Za-z0-9_]+/g) ?? []) {
    const whole = raw.toLowerCase();
    const parts = raw.split(/_|(?<=[a-z0-9])(?=[A-Z])/).map((p) => p.toLowerCase());
    for (const word of new Set([whole, ...parts])) if (word.length >= 2 && !STOP.has(word)) out.push(word);
  }
  return out;
}

export function buildIndex(sections: readonly DocSection[]): SearchIndex {
  const docs: Indexed[] = [];
  const df = new Map<string, number>();
  for (const section of sections) {
    const words = [...tokenize(section.text)];
    const heading = tokenize(`${section.title} ${section.path.replace(/[/.#-]/g, " ")}`);
    for (let i = 0; i < 3; i += 1) words.push(...heading);
    const terms = new Map<string, number>();
    for (const word of words) terms.set(word, (terms.get(word) ?? 0) + 1);
    for (const word of terms.keys()) df.set(word, (df.get(word) ?? 0) + 1);
    docs.push({ section, terms, length: words.length });
  }
  const avgLength = docs.reduce((sum, d) => sum + d.length, 0) / Math.max(docs.length, 1);
  return { docs, df, avgLength };
}

const K1 = 1.2;
const B = 0.75;

/** The best sections for a query, at most `limit`, optionally only under a path prefix. */
export function searchIndex(index: SearchIndex, query: string, options: { limit?: number; pathPrefix?: string } = {}): SearchHit[] {
  const words = [...new Set(tokenize(query))];
  if (words.length === 0) return [];
  const n = index.docs.length;
  const scored: SearchHit[] = [];
  for (const doc of index.docs) {
    if (options.pathPrefix && !doc.section.path.startsWith(options.pathPrefix)) continue;
    let score = 0;
    for (const word of words) {
      const tf = doc.terms.get(word);
      if (!tf) continue;
      const df = index.df.get(word) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      score += idf * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * doc.length) / index.avgLength)));
    }
    if (score > 0) scored.push({ id: doc.section.id, title: doc.section.title, path: doc.section.path, score: Math.round(score * 1000) / 1000, snippet: snippetOf(doc.section.text, words) });
  }
  scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return scored.slice(0, options.limit ?? 8);
}

/** About 240 characters around the first query word, on whole words, with newlines flattened. */
export function snippetOf(text: string, words: readonly string[]): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  let at = -1;
  for (const word of words) {
    const found = lower.indexOf(word);
    if (found !== -1 && (at === -1 || found < at)) at = found;
  }
  const start = Math.max(0, at - 80);
  const slice = flat.slice(start, start + 240);
  return `${start > 0 ? "…" : ""}${slice}${start + 240 < flat.length ? "…" : ""}`;
}
