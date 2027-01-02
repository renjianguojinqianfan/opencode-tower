import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve } from "node:path";
import type { TicketCloseAdapter, TicketCloseInput } from "./closeout";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function createLocalTicketCloseAdapter(canonical: string): TicketCloseAdapter {
  return {
    async close(input: TicketCloseInput) {
      if (!input.source || extname(input.source).toLowerCase() !== ".md") return;
      const root = resolve(canonical);
      const source = resolve(input.source);
      const pathFromRoot = relative(root, source);
      if (!pathFromRoot || isAbsolute(pathFromRoot) || pathFromRoot === ".." || pathFromRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
        throw new Error(`Refusing to close a ticket outside the project: ${source}`);
      }
      const text = await readFile(source, "utf8");
      const newline = text.includes("\r\n") ? "\r\n" : "\n";
      const heading = new RegExp(`^#{1,2}[ \\t]+${escapeRegExp(input.ticketID)}:[^\\r\\n]*`, "m");
      const match = heading.exec(text);
      if (!match) throw new Error(`Ticket section not found in ${source}: ${input.ticketID}`);
      const sectionStart = match.index + match[0].length;
      const nextHeading = /^#{1,2}[ \t]+/m.exec(text.slice(sectionStart));
      const sectionEnd = nextHeading ? sectionStart + nextHeading.index : text.length;
      const section = text.slice(sectionStart, sectionEnd);
      const status = /^([ \t]*(?:-\s+)?(?:\*\*)?Status:(?:\*\*)?[ \t]*)([^\r\n]*)/im.exec(section);
      if (status && status[2]!.trim().toLowerCase() === "closed") return;
      const updatedSection = status
        ? section.replace(status[0], `${status[1]}closed`)
        : `${newline}- Status: closed${section}`;
      const updated = `${text.slice(0, sectionStart)}${updatedSection}${text.slice(sectionEnd)}`;
      const temporary = `${source}.${randomUUID()}.tmp`;
      await writeFile(temporary, updated, "utf8");
      await rename(temporary, source);
    },
  };
}
