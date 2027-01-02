import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import {
  isBindingElement,
  isCallExpression,
  isClassDeclaration,
  isExportAssignment,
  isExportDeclaration,
  isExternalModuleReference,
  isFunctionDeclaration,
  isGetAccessorDeclaration,
  isIdentifier,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isJsxAttribute,
  isLiteralTypeNode,
  isMethodDeclaration,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isSetAccessorDeclaration,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isVariableDeclaration,
  SyntaxKind,
  type Node,
} from "typescript/ast";
import { API } from "typescript/sync";

const ROOT = join(import.meta.dir, "..");
const ts = new API();
afterAll(() => ts.close());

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
  const retained = ts.createSourceFile(fileName, source);
  try {
    const walk = (node: Node): void => {
      visit(node);
      node.forEachChild(walk);
    };
    retained.sourceFile.forEachChild(walk);
  } finally {
    retained.dispose();
  }
}

function moduleSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  walkSource(source, (node) => {
    if ((isImportDeclaration(node) || isExportDeclaration(node)) && node.moduleSpecifier && isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      isImportEqualsDeclaration(node) &&
      isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      isStringLiteral(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
    } else if (
      isImportTypeNode(node) &&
      node.argument &&
      isLiteralTypeNode(node.argument) &&
      isStringLiteral(node.argument.literal)
    ) {
      specifiers.push(node.argument.literal.text);
    } else if (isCallExpression(node)) {
      const expression = node.expression;
      const argument = node.arguments[0];
      if (expression && argument && isStringLiteral(argument)) {
        const isDynamicImport = expression.kind === SyntaxKind.ImportKeyword;
        const isRequire = isIdentifier(expression) && expression.text === "require";
        if (isDynamicImport || isRequire) specifiers.push(argument.text);
      }
    }
  });
  return specifiers;
}

function forbiddenKimiCodeSpecifiers(source: string): string[] {
  return moduleSpecifiers(source).filter((specifier) => /(^|[/\\])kimi-code(?:[/\\]|$)/.test(specifier));
}

function unwrapParentheses(node: Node): Node {
  while (isParenthesizedExpression(node)) node = node.expression;
  return node;
}

function defaultWindowExport(source: string): { hasDefaultExport: boolean; defineWindow: boolean } {
  const pluginImports = new Set<string>();
  const windowBindings = new Set<string>();
  let hasDefaultExport = false;
  let defineWindow = false;
  walkSource(source, (node) => {
    if (
      isImportDeclaration(node) &&
      isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "@opencode/plugin"
    ) {
      const importName = node.importClause?.name;
      if (importName && isIdentifier(importName)) pluginImports.add(importName.text);
    }
    if (
      isVariableDeclaration(node) &&
      isIdentifier(node.name) &&
      node.initializer
    ) {
      const initializer = unwrapParentheses(node.initializer);
      if (
        isCallExpression(initializer) &&
        isPropertyAccessExpression(initializer.expression) &&
        isIdentifier(initializer.expression.expression) &&
        pluginImports.has(initializer.expression.expression.text) &&
        initializer.expression.name.text === "defineWindow"
      ) {
        windowBindings.add(node.name.text);
      }
    }
    if (isExportAssignment(node) && !node.isExportEquals) {
      hasDefaultExport = true;
      const expression = unwrapParentheses(node.expression);
      defineWindow = (
        isCallExpression(expression) &&
        isPropertyAccessExpression(expression.expression) &&
        isIdentifier(expression.expression.expression) &&
        pluginImports.has(expression.expression.expression.text) &&
        expression.expression.name.text === "defineWindow"
      ) || (isIdentifier(expression) && windowBindings.has(expression.text));
    } else if (
      (isFunctionDeclaration(node) || isClassDeclaration(node)) &&
      node.modifiers?.some((modifier) => modifier.kind === SyntaxKind.DefaultKeyword)
    ) {
      hasDefaultExport = true;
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
    isPropertyAssignment(node) ||
    isMethodDeclaration(node) ||
    isGetAccessorDeclaration(node) ||
    isSetAccessorDeclaration(node) ||
    isShorthandPropertyAssignment(node)
  ) {
    return isIdentifier(node.name) && node.name.text === name;
  }
  if (isPropertyAccessExpression(node)) return node.name.text === name;
  if (isJsxAttribute(node)) return isIdentifier(node.name) && node.name.text === name;
  if (isBindingElement(node)) {
    return (node.name !== undefined && isIdentifier(node.name) && node.name.text === name) ||
      (node.propertyName !== undefined && isIdentifier(node.propertyName) && node.propertyName.text === name);
  }
  return false;
}

function forbiddenApis(source: string, fileName = "module.ts"): string[] {
  const forbidden: string[] = [];
  walkSource(source, (node) => {
    if (isCallExpression(node)) {
      const callee = node.expression;
      const name = isIdentifier(callee)
        ? callee.text
        : isPropertyAccessExpression(callee)
          ? callee.name.text
          : undefined;
      if (name === "setTimeout" || name === "setInterval") forbidden.push(name);
    }
    if (hasForbiddenName(node, "onClick")) forbidden.push("onClick");
    if (
      isPropertyAccessExpression(node) &&
      isIdentifier(node.expression) &&
      node.expression.text === "Intl" &&
      node.name.text === "DurationFormat"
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
    expect(moduleSpecifiers(source)).toEqual([
      "node:fs",
      "fs",
      "@opencode/server",
      "node:path",
      "child_process",
      "util",
      "node:os",
    ]);
    expect(moduleSpecifiers('const prose = "kimi-code"; // import "node:fs";')).toEqual([]);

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
      const fileSpecifiers = moduleSpecifiers(source);
      specifiers.push(...fileSpecifiers);
      expect(fileSpecifiers.filter(forbiddenGuiSpecifier)).toEqual([]);

      expect(forbiddenApis(source, file)).toEqual([]);
    }

    expect(specifiers.length).toBeGreaterThan(0);
  });
});
