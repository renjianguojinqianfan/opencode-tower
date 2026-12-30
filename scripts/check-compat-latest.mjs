#!/usr/bin/env node
// Check npm for newer @opencode/plugin / @opencode/theme releases than the
// versions declared in package.json baseline. Pure helpers are exported for tests.
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGES = {
  plugin: { name: "@opencode/plugin", url: "https://registry.npmjs.org/@opencode%2fplugin/latest" },
  theme: { name: "@opencode/theme", url: "https://registry.npmjs.org/@opencode%2ftheme/latest" },
};

export function parseSemver(version) {
  if (typeof version !== "string") return null;
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+].*)?$/.exec(version.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3]),
  };
}

export function isOutdated(baseline, latest) {
  const base = parseSemver(baseline);
  const next = parseSemver(latest);
  if (!base || !next) {
    throw new Error(`Cannot compare versions: baseline="${baseline}" latest="${latest}"`);
  }
  if (next.major !== base.major) return next.major > base.major;
  if (next.minor !== base.minor) return next.minor > base.minor;
  return next.patch > base.patch;
}

function stripRange(range) {
  return String(range ?? "").trim().replace(/^[\^~]\s*/, "");
}

export function classifyVersionGap(baseline, latest) {
  const base = parseSemver(stripRange(baseline));
  const next = parseSemver(stripRange(latest));
  if (!base || !next) {
    throw new Error(`Cannot compare versions: baseline="${baseline}" latest="${latest}"`);
  }
  if (next.major !== base.major) return next.major > base.major ? "cross-minor" : "none";
  if (next.minor !== base.minor) return next.minor > base.minor ? "cross-minor" : "none";
  return next.patch > base.patch ? "patch" : "none";
}

export function isMajorAhead(baseline, latest) {
  const base = parseSemver(stripRange(baseline));
  const next = parseSemver(stripRange(latest));
  if (!base || !next) {
    throw new Error(`Cannot compare versions: baseline="${baseline}" latest="${latest}"`);
  }
  return next.major > base.major;
}

async function fetchLatest(url) {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`GET ${url} failed with ${response.status} ${response.statusText}`);
  }
  const body = await response.json();
  if (typeof body?.version !== "string" || body.version.length === 0) {
    throw new Error(`GET ${url} returned no version`);
  }
  return body.version;
}

async function main() {
  const packagePath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
  const baselinePluginRange = String(pkg.dependencies?.[PACKAGES.plugin.name] ?? "").trim();
  const baselineThemeRange = String(pkg.devDependencies?.[PACKAGES.theme.name] ?? "").trim();
  const baselinePlugin = stripRange(baselinePluginRange);
  const baselineTheme = stripRange(baselineThemeRange);
  if (!baselinePlugin || !baselineTheme) {
    throw new Error("package.json is missing @opencode/plugin or @opencode/theme");
  }

  const [latestPlugin, latestTheme] = await Promise.all([
    fetchLatest(PACKAGES.plugin.url),
    fetchLatest(PACKAGES.theme.url),
  ]);
  const pluginGap = classifyVersionGap(baselinePlugin, latestPlugin);
  const themeGap = classifyVersionGap(baselineTheme, latestTheme);
  const outdated = pluginGap !== "none" || themeGap !== "none";
  const crossMinor = pluginGap === "cross-minor" || themeGap === "cross-minor";
  const crossMajor = isMajorAhead(baselinePlugin, latestPlugin) || isMajorAhead(baselineTheme, latestTheme);

  const lines = [
    `baseline_plugin=${baselinePluginRange}`,
    `baseline_theme=${baselineThemeRange}`,
    `latest_plugin=${latestPlugin}`,
    `latest_theme=${latestTheme}`,
    `outdated=${outdated}`,
    `cross_minor=${crossMinor}`,
    `cross_major=${crossMajor}`,
  ];
  for (const line of lines) console.log(line);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((error) => {
    console.error(`[compat] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
