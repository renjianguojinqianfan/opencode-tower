export const TRANSCRIPT_MAX_LINES = 40;
export const TRANSCRIPT_MAX_LINE_LENGTH = 500;
export const TRANSCRIPT_MAX_TOTAL_LENGTH = 12000;

export interface TranscriptLimits {
  maxLines?: number;
  maxLineLength?: number;
  maxTotalLength?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function oneLine(value: string): string {
  return value.replace(/\s*\r?\n\s*/g, " ").trim();
}

function truncateLine(line: string, max: number): string {
  if (line.length <= max) return line;
  return `${line.slice(0, Math.max(0, max - 1))}…`;
}

function previewOf(record: Record<string, unknown>): string {
  for (const key of ["text", "summary", "command", "name", "skill", "outcome", "reason", "status"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  try {
    return JSON.stringify(record) ?? "";
  } catch {
    return "";
  }
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

export function formatTranscript(messages: readonly unknown[], limits: TranscriptLimits = {}): string[] {
  const maxLines = Math.max(1, limits.maxLines ?? TRANSCRIPT_MAX_LINES);
  const maxLineLength = Math.max(1, limits.maxLineLength ?? TRANSCRIPT_MAX_LINE_LENGTH);
  const maxTotalLength = Math.max(1, limits.maxTotalLength ?? TRANSCRIPT_MAX_TOTAL_LENGTH);
  const lines: string[] = [];
  const push = (raw: string) => {
    const line = truncateLine(oneLine(raw), maxLineLength);
    if (line) lines.push(line);
  };

  for (const message of messages) {
    const record = asRecord(message);
    if (!record) continue;
    const type = typeof record.type === "string" ? record.type : "unknown";
    switch (type) {
      case "user":
        push(`user: ${stringField(record.text)}`);
        break;
      case "synthetic": {
        const description = stringField(record.description);
        push(`synthetic${description ? `(${description})` : ""}: ${stringField(record.text)}`);
        break;
      }
      case "system":
        push(`system: ${stringField(record.text)}`);
        break;
      case "shell": {
        const command = stringField(record.command);
        const status = stringField(record.status) || "unknown";
        const exit = record.exit;
        const output = asRecord(record.output);
        const outText = output ? stringField(output.output) : "";
        const meta = `shell: ${command} [${status}${exit !== undefined && exit !== null ? ` exit=${String(exit)}` : ""}]`;
        push(outText.trim() ? `${meta} ${outText}` : meta);
        break;
      }
      case "assistant": {
        const content = Array.isArray(record.content) ? record.content : [];
        for (const part of content) {
          const item = asRecord(part);
          if (!item) continue;
          if (item.type === "text" && typeof item.text === "string") {
            push(`assistant: ${item.text}`);
          } else if (item.type === "tool") {
            const name = stringField(item.name) || "tool";
            const state = asRecord(item.state);
            const status = state ? stringField(state.status) : "";
            const input = state && state.input !== undefined ? safeJsonStringify(state.input) : "";
            push(`assistant tool ${name}${status ? ` [${status}]` : ""}${input ? `: ${input}` : ""}`);
          }
        }
        break;
      }
      case "skill":
        push(`skill ${stringField(record.name) || stringField(record.skill)}: ${stringField(record.text)}`);
        break;
      default: {
        const preview = previewOf(record);
        push(`[${type}]${preview ? ` ${preview}` : ""}`);
        break;
      }
    }
  }

  let selected = lines;
  let omitted = 0;
  if (selected.length > maxLines) {
    const kept = maxLines - 1;
    omitted += selected.length - kept;
    selected = kept === 0 ? [] : selected.slice(-kept);
  }
  const omittedPrefix = (count: number) => `… ${count} earlier line(s) omitted`;
  const withMarker = () => (omitted > 0 ? [omittedPrefix(omitted), ...selected] : selected);
  while (selected.length > 1 && withMarker().join("\n").length > maxTotalLength) {
    selected = selected.slice(1);
    omitted += 1;
  }
  if (selected.length === 1 && withMarker().join("\n").length > maxTotalLength) {
    const markerLine = omitted > 0 ? omittedPrefix(omitted) : "";
    const budget = maxTotalLength - (markerLine ? markerLine.length + 1 : 0);
    selected = [selected[0]!.slice(0, Math.max(1, budget))];
  }
  return withMarker();
}
