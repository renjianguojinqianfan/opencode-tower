import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { collectModuleSpecifiers, walkAst } from "./helpers";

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

function walkSource(source: string, visit: (node: Node) => void, fileName = "module.ts"): void {
  const ast = parse(source, { sourceType: "module", sourceFilename: fileName, plugins: ["typescript", "jsx"] });
  walkAst(ast.program, visit);
}

function forbiddenKimiCodeSpecifiers(source: string): string[] {
  return collectModuleSpecifiers(source).filter((specifier) => /(^|[/\\])kimi-code(?:[/\\]|$)/.test(specifier));
}

function unwrapParentheses(node: Node): Node {
  while (node.type === "ParenthesizedExpression") node = node.expression;
  return node;
}

function isDefineWindowCall(node: Node, pluginImports: ReadonlySet<string>): boolean {
  if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return false;
  const callee = node.callee;
  return callee.property.type === "Identifier" &&
    callee.property.name === "defineWindow" &&
    callee.object.type === "Identifier" &&
    pluginImports.has(callee.object.name);
}

function defaultWindowExport(source: string): { hasDefaultExport: boolean; defineWindow: boolean } {
  const pluginImports = new Set<string>();
  const windowBindings = new Set<string>();
  let hasDefaultExport = false;
  let defineWindow = false;
  walkSource(source, (node) => {
    if (node.type === "ImportDeclaration" && node.source.value === "@opencode/plugin") {
      for (const specifier of node.specifiers) {
        if (specifier.type === "ImportDefaultSpecifier") pluginImports.add(specifier.local.name);
      }
    }
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      node.init !== null && node.init !== undefined &&
      isDefineWindowCall(unwrapParentheses(node.init), pluginImports)
    ) {
      windowBindings.add(node.id.name);
    }
    if (node.type === "ExportDefaultDeclaration") {
      hasDefaultExport = true;
      const expression = unwrapParentheses(node.declaration);
      defineWindow = isDefineWindowCall(expression, pluginImports) ||
        (expression.type === "Identifier" && windowBindings.has(expression.name));
    }
  });
  return { hasDefaultExport, defineWindow };
}

function forbiddenGuiSpecifier(specifier: string): boolean {
  return specifier.startsWith("node:") ||
    specifier.startsWith("bun:") ||
    isBuiltin(specifier) ||
    specifier.startsWith("solid-js") ||
    specifier.startsWith("@opentui/") ||
    specifier.startsWith("../") ||
    specifier.startsWith("@opencode/plugin/") ||
    specifier === "@opencode/server" ||
    specifier.startsWith("@opencode/server/");
}

function hasForbiddenName(node: Node, name: string): boolean {
  if (
    (node.type === "ObjectProperty" || node.type === "ObjectMethod" || node.type === "ClassMethod") &&
    ((!node.computed && node.key.type === "Identifier" && node.key.name === name) ||
      (node.key.type === "StringLiteral" && node.key.value === name))
  ) return true;
  if (node.type === "MemberExpression") {
    return (!node.computed && node.property.type === "Identifier" && node.property.name === name) ||
      (node.property.type === "StringLiteral" && node.property.value === name);
  }
  return node.type === "JSXAttribute" && node.name.type === "JSXIdentifier" && node.name.name === name;
}

function calledName(expression: Node): string | undefined {
  if (expression.type === "Identifier") return expression.name;
  if (expression.type === "MemberExpression" && !expression.computed && expression.property.type === "Identifier") {
    return expression.property.name;
  }
  return undefined;
}

function forbiddenApis(source: string, fileName = "module.ts"): string[] {
  const forbidden: string[] = [];
  walkSource(source, (node) => {
    if (node.type === "CallExpression") {
      const name = calledName(node.callee);
      if (name === "setTimeout" || name === "setInterval") forbidden.push(name);
    }
    if (hasForbiddenName(node, "onClick")) forbidden.push("onClick");
    if (
      node.type === "MemberExpression" &&
      node.object.type === "Identifier" &&
      node.object.name === "Intl" &&
      node.property.type === "Identifier" &&
      node.property.name === "DurationFormat"
    ) {
      forbidden.push("Intl.DurationFormat");
    }
  }, fileName);
  return forbidden;
}

describe("package and GUI boundaries", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    version: string;
    exports: Record<string, string>;
    files: string[];
    scripts: Record<string, string>;
  };
  const manifest = parseFlatToml(readFileSync(join(ROOT, "gui", "plugin.toml"), "utf8"));

  test("module scanner recognizes executable specifiers and ignores comments and strings", () => {
    const source = [
      'import "node:fs";',
      'import x from "fs";',
      'export * from "@opencode/server";',
      'const dynamicImport = import("node:path");',
      'const required = require("child_process");',
      'import eq = require("util");',
      'type T = import("node:os").T;',
      '// import "kimi-code";',
      'const prose = "require(\\"kimi-code\\")";',
    ].join("\n");
    expect(collectModuleSpecifiers(source)).toEqual([
      "node:fs",
      "fs",
      "@opencode/server",
      "node:path",
      "child_process",
      "util",
      "node:os",
    ]);
    expect(collectModuleSpecifiers('const prose = "kimi-code"; // import "node:fs";')).toEqual([]);

    expect(forbiddenApis([
      "ui.col({ onClick: () => {} });",
      "globalThis.setTimeout(fn, 0);",
      "window.setInterval(fn, 0);",
      "setTimeout(fn, 0);",
      "setInterval(fn, 0);",
      "const { onClick } = props;",
      "const box = <box onClick={fn} />;",
    ].join("\n"), "module.tsx")).toEqual([
      "onClick",
      "setTimeout",
      "setInterval",
      "setTimeout",
      "setInterval",
      "onClick",
      "onClick",
    ]);
    expect(forbiddenApis([
      "// onClick and setTimeout(fn, 0)",
      'const prose = "globalThis.setTimeout(x)";',
      "const options = { onPress: fn };",
    ].join("\n"))).toEqual([]);

    const forbiddenGui = ["node:fs", "@opencode/server", "../types"];
    expect(forbiddenGui.filter(forbiddenGuiSpecifier)).toEqual(forbiddenGui);
    expect(["@opencode/plugin", "@opencode/ui", "./logic.ts"].filter(forbiddenGuiSpecifier)).toEqual([]);
    const forbiddenKimi = ["kimi-code", "../kimi-code", "E:\\repo\\kimi-code\\src"];
    expect(forbiddenKimiCodeSpecifiers(forbiddenKimi.map((specifier) => `import ${JSON.stringify(specifier)};`).join("\n"))).toEqual(forbiddenKimi);
    const allowedKimi = ["@opencode/plugin", "./kimi-code-bridge"];
    expect(forbiddenKimiCodeSpecifiers(allowedKimi.map((specifier) => `import ${JSON.stringify(specifier)};`).join("\n"))).toEqual([]);

    for (const source of [
      'import api from "@opencode/plugin"; export default api.defineWindow(() => {});',
      'import api from "@opencode/plugin"; export default (api.defineWindow(() => {}));',
      'import api from "@opencode/plugin"; const w = api.defineWindow(() => {}); export default w;',
    ]) {
      expect(defaultWindowExport(source)).toEqual({ hasDefaultExport: true, defineWindow: true });
    }
    expect(defaultWindowExport('import api from "@opencode/plugin";')).toEqual({
      hasDefaultExport: false,
      defineWindow: false,
    });
    expect(defaultWindowExport('import api from "@opencode/plugin"; export default somethingElse();')).toEqual({
      hasDefaultExport: true,
      defineWindow: false,
    });
  });

  test("tests do not import the child-process typescript/sync API", () => {
    const isTsSync = (specifier: string) =>
      specifier === "typescript/sync" || specifier.startsWith("typescript/sync/");
    expect(["typescript/sync", "typescript/sync/transport", "@babel/parser", "./helpers"].filter(isTsSync)).toEqual([
      "typescript/sync",
      "typescript/sync/transport",
    ]);

    const offenders: string[] = [];
    for (const file of listTsFiles(import.meta.dir)) {
      const specifiers = collectModuleSpecifiers(readFileSync(file, "utf8"), file);
      if (specifiers.some(isTsSync)) offenders.push(file.slice(ROOT.length + 1).replaceAll("\\", "/"));
    }
    expect(offenders).toEqual([]);
  });

  test("runtime and GUI sources do not import the kimi-code repository", () => {
    const offenders: string[] = [];
    for (const dir of ["src", "gui"]) {
      for (const file of listTsFiles(join(ROOT, dir))) {
        const specifiers = forbiddenKimiCodeSpecifiers(readFileSync(file, "utf8"));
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

  test("package.json exposes existing RPC and GUI entrypoints", () => {
    expect(pkg.exports["."]).toBe("./src/index.ts");
    expect(pkg.exports["./tui"]).toBe("./src/tui.tsx");
    expect(pkg.exports["./rpc"]).toBe("./src/rpc.ts");
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml");
    for (const target of Object.values(pkg.exports)) expect(existsSync(join(ROOT, target))).toBe(true);
    expect(pkg.files).toContain("src");
    expect(pkg.files).toContain("gui");
    expect(pkg.scripts.typecheck).toContain("tsc --noEmit");
    expect(pkg.scripts.typecheck).toContain("tsc -p gui/tsconfig.json");
    expect(pkg.scripts.typecheck).toContain("node scripts/check-agents.mjs");
  });

  test("gui/plugin.toml manifest fields and version match package.json", () => {
    expect(manifest.id).toBe("tower");
    expect(manifest.name).toBe("Tower");
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.contract).toBe("1.22");
    expect(typeof manifest.entry).toBe("string");
    expect(manifest.capabilities).toEqual(["server-rpc"]);
  });

  test("GUI manifest entry exists and default-exports plugin.defineWindow", () => {
    const guiDir = join(ROOT, "gui");
    const entry = manifest.entry;
    expect(typeof entry).toBe("string");
    if (typeof entry !== "string") throw new Error("GUI manifest entry must be a string");
    const entryPath = join(guiDir, entry);
    expect(existsSync(entryPath)).toBe(true);
    expect(defaultWindowExport(readFileSync(entryPath, "utf8"))).toEqual({
      hasDefaultExport: true,
      defineWindow: true,
    });
  });

  test("GUI sources stay inside sandbox constraints and local module boundary", () => {
    const guiDir = join(ROOT, "gui");
    const files = listTsFiles(guiDir);
    const specifiers: string[] = [];
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const fileSpecifiers = collectModuleSpecifiers(source, file);
      specifiers.push(...fileSpecifiers);
      expect(fileSpecifiers.filter(forbiddenGuiSpecifier)).toEqual([]);

      expect(forbiddenApis(source, file)).toEqual([]);
    }

    expect(specifiers.length).toBeGreaterThan(0);
  });
});
