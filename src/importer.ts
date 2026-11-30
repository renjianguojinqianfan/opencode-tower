import { readFile, readdir, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { matchesScope } from "./scope";
import { TicketGraphPlanner, type WorkItem } from "./work-item";

export type WorkItemFormat = "json" | "markdown";
export type WorkItemScopeMap = Record<string, string[]>;

export interface WorkItemImportResult {
  items: WorkItem[];
  source: string;
  sources: Record<string, string>;
  format: WorkItemFormat;
}

export type WorkItemImportResponse =
  | { ok: true; data: WorkItemImportResult }
  | { ok: false; reason: string; message: string };

export interface WorkItemImporter {
  read(input: { source: string; format?: WorkItemFormat; pattern?: string; scopeMap?: WorkItemScopeMap }): Promise<WorkItemImportResponse>;
}

function failure(reason: string, message: string): { ok: false; reason: string; message: string } {
  return { ok: false, reason, message };
}

function validated(
  items: unknown,
  source: string,
  format: WorkItemFormat,
  sources: Record<string, string> | ((items: WorkItem[]) => Record<string, string>),
): WorkItemImportResponse {
  const planned = new TicketGraphPlanner().preview(items as WorkItem[], { base: "import-preview" });
  if (!planned.ok) return failure(planned.reason, planned.message);
  const valid = items as WorkItem[];
  return {
    ok: true,
    data: {
      items: valid,
      source,
      sources: typeof sources === "function" ? sources(valid) : sources,
      format,
    },
  };
}

export function parseWorkItemsJson(text: string, source: string): WorkItemImportResponse {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return failure("invalid-json", `Invalid JSON in ${source}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const items = Array.isArray(value)
    ? value
    : typeof value === "object" && value !== null && Array.isArray((value as { items?: unknown }).items)
      ? (value as { items: unknown[] }).items
      : undefined;
  if (!items) return failure("invalid-json", `JSON source ${source} must be an array or an object with an items array.`);
  return validated(
    items,
    source,
    "json",
    (valid) => Object.fromEntries(valid.map((item) => [item.id, source])),
  );
}

function splitList(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "none" || trimmed === "-") return [];
  return trimmed.split(",").map((entry) => entry.trim()).filter(Boolean);
}

function parseBlockers(value: string): string[] | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "-" || /^none\b/i.test(trimmed)) return [];
  const deps: string[] = [];
  for (const entry of trimmed.split(/[;,]/).map((part) => part.trim())) {
    const blocker = /^(\d+)(?:\s*(?:—|–|-)\s*.+)?$/.exec(entry);
    if (!blocker) return undefined;
    deps.push(blocker[1]!);
  }
  return deps;
}

type RawMarkdownResponse =
  | { ok: true; items: WorkItem[] }
  | { ok: false; reason: string; message: string };

function parseMarkdownItems(text: string, source: string, scopeMap: WorkItemScopeMap = {}): RawMarkdownResponse {
  const items: WorkItem[] = [];
  let current: WorkItem | undefined;
  let acceptanceMode = false;
  let seenScope = false;
  let seenAcceptance = false;
  const seenFields = new Set<string>();
  const lines = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");

  function finishItem(item: WorkItem | undefined, hasScope: boolean, hasAcceptance: boolean): RawMarkdownResponse | undefined {
    if (!item) return undefined;
    if (!hasScope) return failure("missing-scope", `Work item ${item.id} requires scope.`);
    if (!hasAcceptance) return failure("empty-acceptance", `Work item ${item.id} requires acceptance criteria.`);
    return undefined;
  }

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!;
    const line = raw.trim();
    const lineNumber = index + 1;
    if (!line) continue;

    const heading = /^#{1,2}\s+([^:]+):\s+(.+)$/.exec(line);
    if (heading) {
      const incomplete = finishItem(current, seenScope, seenAcceptance);
      if (incomplete) return incomplete;
      const id = heading[1]!.trim();
      const mappedScope = scopeMap[id];
      if (mappedScope !== undefined && !Array.isArray(mappedScope)) {
        return failure("invalid-scope", `Work item ${id} scopeMap entry must be an array of paths.`);
      }
      current = { id, title: heading[2]!.trim(), deps: [], acceptance: [], scope: mappedScope ? [...mappedScope] : [] };
      items.push(current);
      acceptanceMode = false;
      seenScope = mappedScope !== undefined;
      seenAcceptance = false;
      seenFields.clear();
      continue;
    }
    if (line.startsWith("#")) continue;
    if (!current) return failure("invalid-markdown", `${source}:${lineNumber}: metadata appears before the first # id: title item.`);

    const metadata = /^(?:-\s+)?(?:\*\*)?(Deps|Scope|Acceptance|Context|Status|Blocked by|What to build):(?:\*\*)?\s*(.*)$/.exec(line);
    if (metadata) {
      const field = metadata[1]!;
      const value = metadata[2]!.trim();
      if (seenFields.has(field)) return failure("invalid-markdown", `${source}:${lineNumber}: duplicate ${field} field.`);
      seenFields.add(field);
      acceptanceMode = field === "Acceptance";
      if (field === "Deps") current.deps = splitList(value);
      if (field === "Blocked by") {
        const deps = parseBlockers(value);
        if (!deps) return failure("unknown-dep", `Work item ${current.id} has an unresolved blocker: ${value}`);
        current.deps = deps;
      }
      if (field === "Scope") {
        seenScope = true;
        current.scope = splitList(value);
      }
      if (field === "Acceptance") seenAcceptance = true;
      if (field === "Context" || field === "What to build") current.context = value;
      continue;
    }

    const checkbox = /^-\s+\[ \]\s+(.+)$/.exec(line);
    if (checkbox) {
      current.acceptance.push(checkbox[1]!.trim());
      seenAcceptance = true;
      continue;
    }

    if (acceptanceMode && /^-\s+.+$/.test(line)) {
      current.acceptance.push(line.replace(/^-\s+/, ""));
      continue;
    }
    return failure("invalid-markdown", `${source}:${lineNumber}: unsupported markdown line: ${line}`);
  }

  if (items.length === 0) return failure("no-items", "No work items were provided.");
  const incomplete = finishItem(current, seenScope, seenAcceptance);
  if (incomplete) return incomplete;
  return { ok: true, items };
}

export function parseWorkItemsMarkdown(
  text: string,
  source: string,
  scopeMap?: WorkItemScopeMap,
): WorkItemImportResponse {
  const parsed = parseMarkdownItems(text, source, scopeMap);
  if (!parsed.ok) return parsed;
  return validated(
    parsed.items,
    source,
    "markdown",
    (valid) => Object.fromEntries(valid.map((item) => [item.id, source])),
  );
}

async function collectMarkdownFiles(directory: string, pattern: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && matchesScope(relative(directory, path), pattern)) files.push(path);
    }
  }
  await walk(directory);
  return files.sort((a, b) => a.localeCompare(b));
}

export function createWorkItemImporter(canonical: string): WorkItemImporter {
  return {
    async read(input) {
      const source = input.source.trim();
      if (!source) return failure("invalid-source", "A local source path is required.");
      const target = isAbsolute(source) ? source : resolve(canonical, source);
      let targetStat;
      try {
        targetStat = await stat(target);
      } catch (error) {
        const missing = typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
        return failure(missing ? "source-not-found" : "source-read-failed", `${missing ? "Source not found" : "Could not read source"}: ${target}`);
      }
      if (targetStat.isDirectory()) {
        if (!input.pattern) return failure("pattern-required", "A directory source requires a file pattern.");
        if ((input.format ?? "markdown") !== "markdown") return failure("unsupported-format", "Directory sources only support markdown.");
        let files: string[];
        try {
          files = await collectMarkdownFiles(target, input.pattern);
        } catch (error) {
          return failure("source-read-failed", `Could not read source directory: ${target}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (files.length === 0) return failure("no-items", `No files matched ${input.pattern} in ${target}.`);
        const items: WorkItem[] = [];
        const sources: Record<string, string> = {};
        for (const file of files) {
          let text: string;
          try {
            text = await readFile(file, "utf8");
          } catch (error) {
            return failure("source-read-failed", `Could not read source: ${file}: ${error instanceof Error ? error.message : String(error)}`);
          }
          const parsed = parseMarkdownItems(text, file, input.scopeMap);
          if (!parsed.ok) return parsed;
          items.push(...parsed.items);
          for (const item of parsed.items) sources[item.id] = file;
        }
        return validated(items, target, "markdown", sources);
      }

      const requestedFormat = input.format ?? (extname(target).toLowerCase() === ".json" ? "json" : extname(target).toLowerCase() === ".md" ? "markdown" : undefined);
      if (!requestedFormat) return failure("unsupported-format", "Source must be a .json or .md file, or specify a format.");
      let text: string;
      try {
        text = await readFile(target, "utf8");
      } catch (error) {
        const missing = typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
        return failure(missing ? "source-not-found" : "source-read-failed", `${missing ? "Source not found" : "Could not read source"}: ${target}`);
      }
      return requestedFormat === "json" ? parseWorkItemsJson(text, target) : parseWorkItemsMarkdown(text, target, input.scopeMap);
    },
  };
}
