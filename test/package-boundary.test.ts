import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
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

describe("package and GUI boundaries", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    version: string;
    exports: Record<string, string>;
    files: string[];
    scripts: Record<string, string>;
  };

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
