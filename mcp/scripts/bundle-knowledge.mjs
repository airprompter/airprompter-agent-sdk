#!/usr/bin/env node
/**
 * Bundles what the server serves besides the SDK facts, at the package's own build (typecheck, test, build, prepack
 * all run it first): the curated knowledge under `mcp/knowledge/` (framework guides and project structures as
 * Markdown with YAML front matter, review rules as YAML, the snippets) and this repository's docs and READMEs split
 * into sections. It writes `src/generated/knowledge.json` and `src/generated/sdk-docs.json`, which are not checked in:
 * a docs change never has to touch `mcp/`, and the server imports them as JSON modules, so it reads no file at run
 * time. The YAML parser is a devDependency only.
 *
 *   $ node scripts/bundle-knowledge.mjs      # from mcp/
 */

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

const mcp = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(mcp, "..");
const knowledge = join(mcp, "knowledge");
const out = join(mcp, "src", "generated");
const read = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

/** A Markdown file's YAML front matter and its `## ` sections. */
function markdown(path) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(read(path));
  if (!match) throw new Error(`${path}: no YAML front matter`);
  const sections = {};
  let current;
  for (const line of match[2].split("\n")) {
    const heading = /^## (.+)$/.exec(line);
    if (heading) sections[(current = heading[1].trim())] = [];
    else if (current) sections[current].push(line);
  }
  const text = (name) => {
    if (!(name in sections)) throw new Error(`${path}: no "## ${name}" section`);
    return sections[name].join("\n").trim();
  };
  const items = (name, marker) => text(name).split("\n").filter((l) => marker.test(l)).map((l) => l.replace(marker, "").trim());
  return { data: parse(match[1]), text, items, has: (name) => name in sections };
}

function guides() {
  return readdirSync(join(knowledge, "frameworks")).filter((f) => f.endsWith(".md")).sort().map((f) => {
    const m = markdown(join(knowledge, "frameworks", f));
    const traps = m.items("Traps", /^- /).filter((t) => t !== "None known.");
    return { ...m.data, summary: m.text("Summary"), seam: m.text("The framework's seam"), steps: m.items("Steps", /^\d+\. /), traps };
  });
}

function structures() {
  return readdirSync(join(knowledge, "structures")).filter((f) => f.endsWith(".md")).sort().map((f) => {
    const m = markdown(join(knowledge, "structures", f));
    return { ...m.data, summary: m.text("Summary"), principles: m.items("Principles", /^- /) };
  });
}

/**
 * Rule texts name SDK versions only through placeholders, filled from the checked-in facts (mcp/package.json's
 * `airprompter` block): `{{signatureChange}}` and `{{sdkVersion}}`, npm-spelled. A renumber changes the facts, not the rules.
 */
const facts = JSON.parse(read(join(out, "sdk-facts.json")));
const VERSIONS = { signatureChange: facts.signatureChange.typescript, sdkVersion: facts.sdkVersion.typescript };
function fill(text, file) {
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, name) => {
    if (!(name in VERSIONS)) throw new Error(`knowledge/rules/${file}: unknown placeholder ${whole}; known: ${Object.keys(VERSIONS).join(", ")}`);
    return VERSIONS[name];
  });
}

function rules() {
  return readdirSync(join(knowledge, "rules")).filter((f) => f.endsWith(".yaml")).sort().map((f) => parse(fill(read(join(knowledge, "rules", f)), f)));
}

function snippets() {
  const found = {};
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir).sort()) {
      if (entry === "node_modules" || entry === "__pycache__" || entry.startsWith(".")) continue;
      const path = join(dir, entry);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (statSync(path).isDirectory()) walk(path, rel);
      else if (/\.(ts|py)$/.test(entry)) found[rel] = read(path);
    }
  };
  walk(join(knowledge, "snippets"), "");
  return found;
}

/** The docs the search and read tools serve: the customer pages, the READMEs, the contribution guide. */
function docFiles() {
  const files = ["README.md", "CONTRIBUTING.md", "sdk-typescript/README.md", "sdk-python/README.md", "cli/README.md", "examples/README.md", "conformance/frameworks/README.md"];
  for (const entry of readdirSync(join(repo, "docs")).sort()) if (entry.endsWith(".md")) files.push(`docs/${entry}`);
  for (const entry of readdirSync(join(repo, "examples")).sort()) if (existsSync(join(repo, "examples", entry, "README.md"))) files.push(`examples/${entry}/README.md`);
  return files.filter((file) => existsSync(join(repo, file)));
}

/** GitHub's heading slug, as docs/check-links.mjs computes it. */
function slug(heading) {
  return heading.trim().toLowerCase().replace(/[`*_~]/g, "").replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-");
}

function docSections() {
  const sections = [];
  for (const file of docFiles()) {
    const seen = new Map();
    let fence = false;
    let current = { id: file, path: file, anchor: "", title: "", level: 1, lines: [] };
    const flush = () => {
      const text = current.lines.join("\n").trim();
      if (text.length > 0 || current.title) sections.push({ id: current.id, path: current.path, anchor: current.anchor, title: current.title || file, level: current.level, text });
    };
    for (const line of read(join(repo, file)).split("\n")) {
      if (/^\s*```/.test(line)) fence = !fence;
      const heading = fence ? null : /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (heading) {
        const base = slug(heading[2]);
        const n = seen.get(base) ?? 0;
        seen.set(base, n + 1);
        const anchor = n === 0 ? base : `${base}-${n}`;
        const level = heading[1].length;
        if (level === 1) {
          current.title = heading[2].replace(/`/g, "");
          continue;
        }
        if (level <= 3) {
          flush();
          current = { id: `${file}#${anchor}`, path: file, anchor, title: heading[2].replace(/`/g, ""), level, lines: [] };
          continue;
        }
      }
      current.lines.push(line);
    }
    flush();
  }
  return sections;
}

const comment = "Generated by mcp/scripts/bundle-knowledge.mjs at build. Not checked in; do not edit.";
writeFileSync(join(out, "knowledge.json"), `${JSON.stringify({ $comment: comment, mcpVersion: JSON.parse(read(join(mcp, "package.json"))).version, guides: guides(), structures: structures(), rules: rules(), snippets: snippets() })}\n`);
writeFileSync(join(out, "sdk-docs.json"), `${JSON.stringify({ $comment: comment, sections: docSections() })}\n`);
