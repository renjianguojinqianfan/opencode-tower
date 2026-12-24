import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MAX_LINES = 45;
const MAX_BYTES = 4000;

export function checkAgentsText(text) {
  const normalized = String(text).replace(/\r\n?/g, "\n");
  const lines = normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n");
  const bytes = Buffer.byteLength(normalized, "utf8");

  const errors = [];
  if (lines.length > MAX_LINES) errors.push(`line count ${lines.length} exceeds ${MAX_LINES}`);
  if (bytes > MAX_BYTES) errors.push(`byte size ${bytes} exceeds ${MAX_BYTES}`);

  const volatilePatterns = [
    [/\b\d+\s*pass\b/i, "test pass count"],
    [/\d+\s*个\s*\/\s*\d+\s*文件/, "test count and file count"],
    [/约\s*\d+(?:\.\d+)?\s*k?\s*行/, "source line estimate"],
  ];
  for (const [pattern, label] of volatilePatterns) {
    if (pattern.test(normalized)) errors.push(`contains ${label}`);
  }
  return { errors, lines: lines.length, bytes };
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
  const path = new URL("../AGENTS.md", import.meta.url);
  const result = checkAgentsText(readFileSync(path, "utf8"));
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error(`AGENTS.md check failed: ${error}`);
    process.exit(1);
  }
  console.log(`AGENTS.md check passed: ${result.lines} lines, ${result.bytes} bytes`);
}
