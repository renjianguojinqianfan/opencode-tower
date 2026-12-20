import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

function jsoncBlocks(markdown: string): string[] {
  return [...markdown.replace(/\r\n/g, "\n").matchAll(/```jsonc\n([\s\S]*?)\n```/g)].map((match) => match[1]!);
}

describe("documented plugin configuration", () => {
  test("README keeps ticketGraph options on the plugin entry", async () => {
    const markdown = await readFile(new URL("../README.md", import.meta.url), "utf8");
    const block = jsoncBlocks(markdown).find((value) => value.includes('"ticketGraph"'));

    expect(block).toBeDefined();
    expect(JSON.parse(block!)).toEqual({
      plugins: [{ package: "opencode-tower", options: { ticketGraph: true } }],
    });
  });

  test("importer docs keep WorkItem options on the plugin entry", async () => {
    const markdown = await readFile(new URL("../docs/work-item-importer.md", import.meta.url), "utf8");
    const block = jsoncBlocks(markdown).find((value) => value.includes('"workItemImporter"'));

    expect(block).toBeDefined();
    expect(JSON.parse(block!)).toEqual({
      plugins: [{
        package: "opencode-tower",
        options: {
          ticketGraph: true,
          workItemImporter: true,
          workItemSource: "docs/examples/work-items.md",
        },
      }],
    });
  });
});
