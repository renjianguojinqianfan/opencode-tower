import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) out.push(full);
  }
  return out;
}

function parseFlatToml(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    result[key] = JSON.parse(line.slice(eq + 1).trim());
  }
  return result;
}

function forbiddenModuleSpecifiers(source: string): string[] {
  // Match syntax, not mentions in comments or string literals.
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, "");
  const specifiers: string[] = [];
  for (const match of withoutComments.matchAll(/(?:^|[;\n])\s*(?:import|export)\s+(?:[^"'();]*?\s+from\s+)?["']([^"']+)["']/g)) {
    specifiers.push(match[1]!);
  }
  for (const match of withoutComments.matchAll(/(?<![\w$."'`])(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    specifiers.push(match[1]!);
  }
  return specifiers.filter((specifier) => /(^|[/\\])kimi-code(?:[/\\]|$)/.test(specifier));
}

describe("package and GUI boundaries", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    version: string;
    exports: Record<string, string>;
    files: string[];
    scripts: Record<string, string>;
  };

  test("kimi-code matcher rejects only executable module specifiers", () => {
    expect(forbiddenModuleSpecifiers('import { x } from "kimi-code";')).toEqual(["kimi-code"]);
    expect(forbiddenModuleSpecifiers('const x = import("E:/code/kimi-code/src/x");')).toEqual(["E:/code/kimi-code/src/x"]);
    expect(forbiddenModuleSpecifiers('const x = require("../kimi-code/src/x");')).toEqual(["../kimi-code/src/x"]);
    expect(forbiddenModuleSpecifiers('export * from "kimi-code";')).toEqual(["kimi-code"]);
    expect(forbiddenModuleSpecifiers('// import { x } from "kimi-code";\n/* require("kimi-code") */')).toEqual([]);
    expect(forbiddenModuleSpecifiers('import { createPlugin } from "@opencode/plugin";')).toEqual([]);
    expect(forbiddenModuleSpecifiers('const prose = "kimi-code";')).toEqual([]);
    expect(forbiddenModuleSpecifiers('throw new Error(\'import("kimi-code")\');')).toEqual([]);
  });

  test("runtime and GUI sources do not import the kimi-code repository", () => {
    const offenders: string[] = [];
    for (const dir of ["src", "gui"]) {
      for (const file of listTsFiles(join(ROOT, dir))) {
        const specifiers = forbiddenModuleSpecifiers(readFileSync(file, "utf8"));
        if (specifiers.length > 0) offenders.push(`${file}: ${specifiers.join(", ")}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(listTsFiles(join(ROOT, "src")).length).toBeGreaterThan(0);
    expect(listTsFiles(join(ROOT, "gui")).length).toBeGreaterThan(0);
  });

  test("README pin examples match the package version and files include runtime contracts", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const pins = Array.from(readme.matchAll(/opencode-tower@(\d+\.\d+\.\d+)/g), (match) => match[1]);
    expect(pins.length).toBeGreaterThan(0);
    for (const pin of pins) expect(pin).toBe(pkg.version);
    expect(pkg.files).toEqual(expect.arrayContaining([
      "src",
      "gui",
      "docs/ticket-graph.md",
      "docs/protocol-invariants.md",
      "docs/work-item-importer.md",
      "docs/examples",
      "GLOSSARY.md",
      "NOTICE",
    ]));
  });

  test("package.json exports, files, version and typecheck script include RPC and GUI", () => {
    expect(pkg.version).toBe("0.4.1");
    expect(pkg.exports["."]).toBe("./src/index.ts");
    expect(pkg.exports["./tui"]).toBe("./src/tui.tsx");
    expect(pkg.exports["./rpc"]).toBe("./src/rpc.ts");
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml");
    expect(pkg.files).toContain("src");
    expect(pkg.files).toContain("gui");
    expect(pkg.scripts.typecheck).toContain("tsc --noEmit");
    expect(pkg.scripts.typecheck).toContain("tsc -p gui/tsconfig.json");
    expect(pkg.scripts.typecheck).toContain("node scripts/check-agents.mjs");
  });

  test("gui/plugin.toml manifest fields and version match package.json", () => {
    const manifest = parseFlatToml(readFileSync(join(ROOT, "gui", "plugin.toml"), "utf8"));
    expect(manifest.id).toBe("tower");
    expect(manifest.name).toBe("Tower");
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.contract).toBe("1.22");
    expect(manifest.entry).toBe("init.ts");
    expect(manifest.capabilities).toEqual(["server-rpc"]);
  });

  test("GUI sources stay inside sandbox constraints and local module boundary", () => {
    const guiDir = join(ROOT, "gui");
    const files = listTsFiles(guiDir);
    expect(files.map((f) => f.replaceAll("\\", "/")).some((f) => f.endsWith("/gui/init.ts"))).toBe(true);
    expect(files.map((f) => f.replaceAll("\\", "/")).some((f) => f.endsWith("/gui/logic.ts"))).toBe(true);

    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const specifiers = Array.from(source.matchAll(/\bfrom\s+["']([^"']+)["']/g)).map((m) => m[1] ?? "");
      for (const spec of specifiers) {
        expect(spec.startsWith("node:") || spec.startsWith("bun:")).toBe(false);
        expect(spec === "fs" || spec === "path" || spec === "child_process").toBe(false);
        expect(spec.startsWith("solid-js") || spec.startsWith("@opentui/")).toBe(false);
        expect(spec.startsWith("../")).toBe(false);
        expect(spec.startsWith("@opencode/plugin/")).toBe(false);
      }
      expect(source).not.toContain("setInterval(");
      expect(source).not.toContain("setTimeout(");
      expect(source).not.toContain("onClick");
      expect(source).not.toContain("Intl.DurationFormat");
    }

    const initSource = readFileSync(join(guiDir, "init.ts"), "utf8");
    expect(initSource).toContain("plugin.defineWindow");
    expect(initSource).toContain("export default");
  });
});
