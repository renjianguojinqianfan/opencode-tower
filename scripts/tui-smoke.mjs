// TUI part smoke: load src/tui.tsx, call setup with a fake context, and check
// that the slot/keymap contributions are registered and cleaned up.
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const directory = await mkdtemp(join(tmpdir(), "tower-tui-"));
const comms = join(directory, ".tower", "comms");
const writeJSON = (path, value) => writeFile(path, JSON.stringify(value));
await mkdir(join(comms, "missions"), { recursive: true });
await mkdir(join(comms, "reviews"), { recursive: true });
await writeJSON(
  join(comms, "state.json"),
  {
    version: 1,
    mode: "on",
    base: "main",
    ownerSessionID: "ses_test",
    roster: {
      ses_test: { role: "tower", mission: null, status: "active" },
      ses_worker: { role: "worker", mission: "m1", status: "active" },
      ses_reviewer: { role: "reviewer", mission: "m1", status: "released" },
    },
  },
);
await writeJSON(
  join(comms, "missions", "m1.json"),
  { id: "m1", title: "demo", status: "active", reviewRound: 1 },
);
await writeJSON(
  join(comms, "reviews", "m1.json"),
  { missionID: "m1", status: "clean", round: 1 },
);

const tuiModule = await import(pathToFileURL(join(import.meta.dir, "..", "src", "tui.tsx")).href);
const plugin = tuiModule.default;
if (plugin?.id !== "tower.tui") throw new Error(`unexpected TUI plugin id: ${plugin?.id}`);

const slots = [];
const layers = [];
const panels = { active: undefined, opened: [], closed: 0 };
const context = {
  location: { directory },
  data: {
    project: {
      sync: async () => undefined,
      list: () => [{ canonical: directory }],
    },
  },
  ui: {
    slot: (claim) => {
      slots.push(claim);
      return () => undefined;
    },
    panel: {
      current: () => panels.active,
      open: (name) => {
        panels.active = { name };
        panels.opened.push(name);
        return true;
      },
      close: () => {
        panels.active = undefined;
        panels.closed += 1;
      },
    },
  },
  keymap: {
    layer: (factory) => {
      layers.push(factory());
      return () => undefined;
    },
  },
};

const cleanup = await plugin.setup(context);
const paths = slots.map((claim) => claim.append);
for (const expected of ["session.panel", "prompt.footer.status"]) {
  if (!paths.includes(expected)) throw new Error(`missing slot ${expected}: ${paths.join(", ")}`);
}
const command = layers[0]?.commands?.[0];
if (command?.id !== "tower.panel") throw new Error(`unexpected keymap command: ${command?.id}`);
if (command.bind !== "ctrl+shift+t") throw new Error(`unexpected binding: ${command.bind}`);
command.run();
if (panels.opened[0] !== "tower") throw new Error(`panel did not open: ${panels.opened}`);
command.run();
if (panels.closed !== 1) throw new Error(`panel did not close: ${panels.closed}`);

cleanup();
await rm(directory, { recursive: true, force: true });
console.log(`TUI smoke passed: slots=${paths.join(",")} bind=${command.bind}`);
