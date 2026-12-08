/**
 * Every snippet the server shows runs against the real thing. TypeScript: `tsc` over knowledge/snippets/ts against the
 * built SDK (sdk-typescript, `npm ci && npm run build` first) and the framework versions it installs. Python: every
 * import in every snippet resolves in a venv with the SDK and the framework extras (sdk-python/.venv, or MCP_PYTHON),
 * and the snippet tests run with pytest. It runs when MCP_SNIPPETS=1 (`npm run test:snippets`, the mcp-snippets CI
 * job), where a missing build or venv fails; `npm test` skips it with the reason.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const mcp = fileURLToPath(new URL("../", import.meta.url));
const repo = join(mcp, "..");
const tsDir = join(mcp, "knowledge", "snippets", "ts");
const pyDir = join(mcp, "knowledge", "snippets", "py");
const enabled = process.env.MCP_SNIPPETS === "1";

function need(ok: boolean, why: string, t: { skip(message: string): void }): boolean {
  if (!enabled) {
    t.skip("snippet checks run with MCP_SNIPPETS=1 (npm run test:snippets)");
    return false;
  }
  assert.ok(ok, why);
  return true;
}

test("TypeScript snippets type-check against the built SDK and the installed frameworks", (t) => {
  const sdkModules = join(repo, "sdk-typescript", "node_modules");
  if (!need(existsSync(join(repo, "sdk-typescript", "packages", "sdk", "dist", "esm", "index.d.ts")) && existsSync(sdkModules), "build sdk-typescript first (npm ci && npm run build there)", t)) return;
  const link = join(tsDir, "node_modules");
  if (!existsSync(link) && !(() => { try { return lstatSync(link).isSymbolicLink(); } catch { return false; } })()) symlinkSync(join("..", "..", "..", "..", "sdk-typescript", "node_modules"), link, "junction");
  try {
    execFileSync(process.execPath, [join(mcp, "node_modules", "typescript", "bin", "tsc"), "-p", join(tsDir, "tsconfig.json")], { stdio: "pipe" });
  } catch (error) {
    assert.fail(`tsc on the snippets failed:\n${String((error as { stdout?: Buffer }).stdout ?? error)}`);
  }
});

const IMPORT_CHECK = `
import ast, importlib, pathlib, sys
root = pathlib.Path(sys.argv[1]); local = {p.stem for p in root.rglob("*.py")}; failures = []; checked = 0
for path in sorted(root.rglob("*.py")):
    for node in ast.walk(ast.parse(path.read_text())):
        if isinstance(node, ast.ImportFrom) and node.module and node.module.split(".")[0] not in local:
            try:
                module = importlib.import_module(node.module)
            except Exception as error:
                failures.append(f"{path.relative_to(root)}: import {node.module}: {error}"); continue
            for alias in node.names:
                checked += 1
                if not hasattr(module, alias.name):
                    try: importlib.import_module(f"{node.module}.{alias.name}")
                    except Exception: failures.append(f"{path.relative_to(root)}: {node.module} has no {alias.name}")
        elif isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.split(".")[0] in local: continue
                checked += 1
                try: importlib.import_module(alias.name)
                except Exception as error: failures.append(f"{path.relative_to(root)}: import {alias.name}: {error}")
print(checked)
if failures: print("\\n".join(failures)); sys.exit(1)
`;

test("Python snippets import-check, and their tests pass", (t) => {
  const python = process.env.MCP_PYTHON ? resolve(mcp, process.env.MCP_PYTHON) : join(repo, "sdk-python", ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  if (!need(existsSync(python), `no Python venv at ${python} (sdk-python: python tools/install_dev.py $(node conformance/frameworks/pins.mjs py)), or set MCP_PYTHON`, t)) return;
  let out = "";
  try {
    out = execFileSync(python, ["-I", "-c", IMPORT_CHECK, pyDir], { stdio: "pipe", encoding: "utf8" });
  } catch (error) {
    assert.fail(`import check failed:\n${String((error as { stdout?: string }).stdout ?? error)}`);
  }
  assert.ok(Number(out.trim()) > 40, `checked ${out.trim()} imports`);
  for (const dir of readdirSync(pyDir)) {
    const tests = readdirSync(join(pyDir, dir)).filter((f) => /^test_.*\.py$/.test(f));
    if (tests.length === 0) continue;
    try {
      execFileSync(python, ["-m", "pytest", "-q", "-p", "no:cacheprovider", ...tests], { cwd: join(pyDir, dir), stdio: "pipe", encoding: "utf8", env: { ...process.env, PYTHONPATH: [join(pyDir, "root"), join(pyDir, dir)].join(process.platform === "win32" ? ";" : ":"), PYTHONDONTWRITEBYTECODE: "1" } });
    } catch (error) {
      assert.fail(`pytest in ${dir} failed:\n${String((error as { stdout?: string }).stdout ?? error)}`);
    }
  }
});
