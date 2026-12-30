import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PluginContextProvider } from "@opencode/plugin/tui";
import { testRender } from "@opentui/solid";

const root = await mkdtemp(join(tmpdir(), "tower graph tui "));
const canonical = join(root, "canonical checkout");
const worktree = join(root, "worktree checkout");
const comms = join(canonical, ".tower", "comms");
const writeJSON = (path, value) => writeFile(path, JSON.stringify(value));

await mkdir(join(comms, "missions"), { recursive: true });
await mkdir(join(comms, "reviews"), { recursive: true });
await mkdir(join(worktree, ".tower", "comms", "missions"), { recursive: true });
await writeJSON(join(comms, "state.json"), {
  version: 1,
  mode: "on",
  base: "main",
  ownerSessionID: "ses_tower",
  roster: { ses_tower: { role: "tower", mission: null, status: "active" } },
});
await writeJSON(join(comms, "missions", "alpha.json"), {
  id: "alpha", ticketID: "ticket-alpha", title: "Alpha", status: "active", deps: [], scope: ["src/shared/"],
});
await writeJSON(join(comms, "missions", "beta.json"), {
  id: "beta", ticketID: "ticket-beta", title: "Beta", status: "planned", deps: ["alpha"], scope: ["src/beta.ts"],
});
await writeJSON(join(comms, "missions", "delta.json"), {
  id: "delta", ticketID: "ticket-delta", title: "Delta", status: "planned", deps: [], scope: ["src/shared/delta.ts"],
});
await writeJSON(join(comms, "missions", "gamma.json"), {
  id: "gamma", ticketID: "ticket-gamma", title: "Gamma", status: "completed", deps: [], scope: ["src/gamma.ts"],
});
await writeJSON(join(comms, "reviews", "gamma.json"), {
  missionID: "gamma", status: "pending", round: 1,
});
await writeJSON(join(worktree, ".tower", "comms", "missions", "wrong.json"), {
  id: "wrong", title: "Wrong worktree", status: "active", deps: [], scope: ["wrong.ts"],
});

const tuiModule = await import(pathToFileURL(join(import.meta.dir, "..", "src", "tui.tsx")).href);
const plugin = tuiModule.default;

function contextFor(directory) {
  const slots = [];
  const layers = [];
  return {
    slots,
    layers,
    context: {
      location: { directory: worktree },
      data: {
        project: {
          sync: async () => undefined,
          list: () => [{ canonical: directory }],
        },
      },
      theme: {
        border: { base: "#888888" },
        text: {
          base: "#ffffff",
          muted: "#888888",
          feedback: {
            success: { base: "#00ff00" },
            error: { base: "#ff0000" },
            warning: { base: "#ffff00" },
            info: { base: "#0000ff" },
          },
        },
      },
      ui: {
        slot: (claim) => { slots.push(claim); return () => undefined; },
        panel: { current: () => undefined, open: () => true, close: () => undefined },
      },
      keymap: { layer: (factory) => { layers.push(factory()); return () => undefined; } },
    },
  };
}

async function renderText(context, makeNode, width, height) {
  const setup = await testRender(
    () => PluginContextProvider({ value: context, get children() { return makeNode(); } }),
    { width, height, exitOnCtrlC: false },
  );
  try {
    await setup.renderOnce();
    return setup.captureCharFrame();
  } finally {
    await setup.dispose();
  }
}

const loaded = contextFor(canonical);
const cleanup = await plugin.setup(loaded.context);
const panel = loaded.slots.find((slot) => slot.append === "session.panel");
const footer = loaded.slots.find((slot) => slot.append === "prompt.footer.status");
assert(panel && footer, "Tower panel and footer slots must register");
const panelText = await renderText(loaded.context, () => panel.render({ name: "tower" }), 120, 32);
const footerText = await renderText(loaded.context, () => footer.render(), 120, 4);
assert.match(panelText, /frontier -/);
assert.match(panelText, /ticket ticket-alpha · deps - · active · wave 1 · review none/);
assert.match(panelText, /ticket ticket-beta · deps alpha · blocked:deps-unmerged · wave 2 · review none/);
assert.match(panelText, /ticket ticket-delta · deps - · blocked:scope-busy · wave 1 · review none/);
assert.match(panelText, /ticket ticket-gamma · deps - · blocked:review-pending · wave 1 · review pending/);
assert.doesNotMatch(panelText, /Wrong worktree/);
assert.equal(footerText.replace(/\s+/g, " ").trim(), "Tower 0/4 merged · 0 ready · 1 active · 3 blocked · next wave -");

await writeJSON(join(comms, "missions", "alpha.json"), {
  id: "alpha", ticketID: "ticket-alpha", title: "Alpha", status: "merged", deps: [], scope: ["src/shared/"],
});
await writeJSON(join(comms, "missions", "delta.json"), {
  id: "delta", ticketID: "ticket-delta", title: "Delta", status: "abandoned", deps: [], scope: ["src/shared/delta.ts"],
});
await writeJSON(join(comms, "missions", "beta.json"), {
  id: "beta", ticketID: "ticket-beta", title: "Beta", status: "planned", deps: ["alpha"], scope: ["src/beta.ts"],
});
const advanced = contextFor(canonical);
const cleanupAdvanced = await plugin.setup(advanced.context);
const advancedFooter = advanced.slots.find((slot) => slot.append === "prompt.footer.status");
const nextWaveFooter = await renderText(advanced.context, () => advancedFooter.render(), 120, 4);
assert.equal(nextWaveFooter.replace(/\s+/g, " ").trim(), "Tower 1/4 merged · 1 ready · 0 active · 1 blocked · next wave 2");
cleanup();
cleanupAdvanced();

const missingDir = join(root, "missing state");
await mkdir(missingDir, { recursive: true });
const missing = contextFor(missingDir);
const cleanupMissing = await plugin.setup(missing.context);
const missingPanel = missing.slots.find((slot) => slot.append === "session.panel");
const missingFooter = missing.slots.find((slot) => slot.append === "prompt.footer.status");
assert.match(await renderText(missing.context, () => missingPanel.render({ name: "tower" }), 120, 8), /No \.tower\/comms state/);
assert.equal((await renderText(missing.context, () => missingFooter.render(), 120, 4)).trim(), "");
cleanupMissing();

const recoveredMissing = join(root, "recovered missing");
await mkdir(join(recoveredMissing, ".tower", "comms", "missions"), { recursive: true });
await mkdir(join(recoveredMissing, ".tower", "comms", "reviews"), { recursive: true });
await writeJSON(join(recoveredMissing, ".tower", "comms", "missions", "m1.json"), {
  id: "m1", ticketID: "ticket-m1", title: "Recovered mission", status: "active", deps: [], scope: [],
});
const missingSnapshot = contextFor(recoveredMissing);
const cleanupMissingSnapshot = await plugin.setup(missingSnapshot.context);
const missingSnapshotPanel = missingSnapshot.slots.find((slot) => slot.append === "session.panel");
const missingSnapshotText = await renderText(missingSnapshot.context, () => missingSnapshotPanel.render({ name: "tower" }), 120, 24);
assert.match(missingSnapshotText, /state recovered \(missing\)/);
assert.match(missingSnapshotText, /Recovered mission/);
cleanupMissingSnapshot();

const recoveredCorrupt = join(root, "recovered corrupt");
await mkdir(join(recoveredCorrupt, ".tower", "comms", "missions"), { recursive: true });
await mkdir(join(recoveredCorrupt, ".tower", "comms", "reviews"), { recursive: true });
await writeFile(join(recoveredCorrupt, ".tower", "comms", "state.json"), "{broken", "utf8");
await writeJSON(join(recoveredCorrupt, ".tower", "comms", "missions", "m2.json"), {
  id: "m2", ticketID: "ticket-m2", title: "Corrupt state mission", status: "completed", deps: [], scope: [],
});
const corruptSnapshot = contextFor(recoveredCorrupt);
const cleanupCorruptSnapshot = await plugin.setup(corruptSnapshot.context);
const corruptSnapshotPanel = corruptSnapshot.slots.find((slot) => slot.append === "session.panel");
const corruptSnapshotText = await renderText(corruptSnapshot.context, () => corruptSnapshotPanel.render({ name: "tower" }), 120, 24);
assert.match(corruptSnapshotText, /state recovered \(corrupt\)/);
assert.match(corruptSnapshotText, /Corrupt state mission/);
cleanupCorruptSnapshot();

const foreign = join(root, "foreign state");
await mkdir(join(foreign, ".tower", "comms"), { recursive: true });
await writeJSON(join(foreign, ".tower", "comms", "state.json"), {
  version: 1, base: "main", mode: "branch", createdAt: "2026-01-01T00:00:00.000Z",
  roster: { agents: [] },
  missions: [{ id: "KIMI-MISSION-1", title: "Kimi mission", slug: "x", kind: "build", scope: [], branch: "feat/x", worktree: "wt-1", deps: [], status: "planned", tasks: [], notes: [], blockers: [] }],
});
const foreignSnapshot = contextFor(foreign);
const cleanupForeignSnapshot = await plugin.setup(foreignSnapshot.context);
const foreignSnapshotPanel = foreignSnapshot.slots.find((slot) => slot.append === "session.panel");
const foreignSnapshotText = await renderText(foreignSnapshot.context, () => foreignSnapshotPanel.render({ name: "tower" }), 120, 24);
assert.match(foreignSnapshotText, /state recovered \(foreign\)/);
assert.doesNotMatch(foreignSnapshotText, /corrupt|Kimi mission|KIMI-MISSION-1/);
cleanupForeignSnapshot();

const foreignValidShape = join(root, "foreign valid shape");
await mkdir(join(foreignValidShape, ".tower", "comms"), { recursive: true });
await writeJSON(join(foreignValidShape, ".tower", "comms", "state.json"), {
  version: 1, mode: "off", base: null, ownerSessionID: null, missions: [], roster: {}, reviews: {},
  createdAt: "2026-01-01T00:00:00.000Z",
});
const foreignValidShapeSnapshot = contextFor(foreignValidShape);
const cleanupForeignValidShapeSnapshot = await plugin.setup(foreignValidShapeSnapshot.context);
const foreignValidShapePanel = foreignValidShapeSnapshot.slots.find((slot) => slot.append === "session.panel");
const foreignValidShapeText = await renderText(foreignValidShapeSnapshot.context, () => foreignValidShapePanel.render({ name: "tower" }), 120, 24);
assert.match(foreignValidShapeText, /state recovered \(foreign\)/);
assert.doesNotMatch(foreignValidShapeText, /corrupt|Kimi mission|KIMI-MISSION-1/);
cleanupForeignValidShapeSnapshot();

const foreignDirectory = join(root, "foreign directory");
await mkdir(join(foreignDirectory, ".tower", "comms", "log"), { recursive: true });
await writeFile(join(foreignDirectory, ".tower", "comms", "MISSIONS.md"), "kimi", "utf8");
await writeFile(join(foreignDirectory, ".tower", "comms", "log", "activity.log"), "kimi", "utf8");
const foreignDirectorySnapshot = contextFor(foreignDirectory);
const cleanupForeignDirectorySnapshot = await plugin.setup(foreignDirectorySnapshot.context);
const foreignDirectoryPanel = foreignDirectorySnapshot.slots.find((slot) => slot.append === "session.panel");
const foreignDirectoryText = await renderText(foreignDirectorySnapshot.context, () => foreignDirectoryPanel.render({ name: "tower" }), 120, 24);
assert.match(foreignDirectoryText, /state recovered \(foreign\)/);
assert.doesNotMatch(foreignDirectoryText, /corrupt/);
cleanupForeignDirectorySnapshot();

const badShapes = join(root, "bad shapes");
await mkdir(join(badShapes, ".tower", "comms", "missions"), { recursive: true });
await mkdir(join(badShapes, ".tower", "comms", "reviews"), { recursive: true });
await writeJSON(join(badShapes, ".tower", "comms", "state.json"), {
  version: 1,
  mode: "on",
  base: "main",
  ownerSessionID: "ses_tower",
  missions: ["good", "plain"],
  reviews: {},
  roster: { ses_tower: { role: "tower", mission: null, status: "active" } },
});
await writeJSON(join(badShapes, ".tower", "comms", "missions", "bad-deps.json"), {
  id: "bad-deps", title: "Bad nested mission", status: "active", deps: "not-an-array", scope: {}, blockers: 7,
});
await writeJSON(join(badShapes, ".tower", "comms", "missions", "bad-blockers.json"), {
  id: "bad-blockers", title: "Bad blockers mission", status: "active", blockers: "nope",
});
await writeJSON(join(badShapes, ".tower", "comms", "missions", "good.json"), {
  id: "good", ticketID: "ticket-good", title: "Good mission", status: "active", deps: [], scope: [], blockers: [],
});
await writeJSON(join(badShapes, ".tower", "comms", "missions", "plain.json"), {
  id: "plain", status: "planned",
});
await writeJSON(join(badShapes, ".tower", "comms", "reviews", "bad-status.json"), {
  missionID: "good", status: 7,
});
await writeJSON(join(badShapes, ".tower", "comms", "reviews", "bad-id.json"), {
  missionID: 5, status: "clean",
});
await writeJSON(join(badShapes, ".tower", "comms", "reviews", "plain.json"), {
  status: "clean",
});
const badShapesCtx = contextFor(badShapes);
const cleanupBadShapes = await plugin.setup(badShapesCtx.context);
const badShapesPanel = badShapesCtx.slots.find((slot) => slot.append === "session.panel");
const badShapesText = await renderText(badShapesCtx.context, () => badShapesPanel.render({ name: "tower" }), 120, 32);
assert.match(badShapesText, /Good mission/);
assert.match(badShapesText, /plain\s+planned/);
assert.doesNotMatch(badShapesText, /Bad nested mission/);
assert.doesNotMatch(badShapesText, /Bad blockers mission/);
assert.match(badShapesText, /reviews \?:clean/);
cleanupBadShapes();

const badRoster = join(root, "bad roster");
await mkdir(join(badRoster, ".tower", "comms", "missions"), { recursive: true });
await mkdir(join(badRoster, ".tower", "comms", "reviews"), { recursive: true });
await writeJSON(join(badRoster, ".tower", "comms", "state.json"), {
  version: 1,
  mode: "on",
  base: "main",
  ownerSessionID: "ses_tower",
  missions: [],
  reviews: {},
  roster: { broken: "not-an-object" },
});
await writeJSON(join(badRoster, ".tower", "comms", "missions", "good.json"), {
  id: "good", title: "Good roster mission", status: "active",
});
const badRosterCtx = contextFor(badRoster);
const cleanupBadRoster = await plugin.setup(badRosterCtx.context);
const badRosterPanel = badRosterCtx.slots.find((slot) => slot.append === "session.panel");
const badRosterText = await renderText(badRosterCtx.context, () => badRosterPanel.render({ name: "tower" }), 120, 24);
assert.match(badRosterText, /state recovered \(corrupt\)/);
assert.match(badRosterText, /Good roster mission/);
cleanupBadRoster();

await rm(root, { recursive: true, force: true });
console.log("Ticket-graph TUI smoke passed: frontier/reason/wave/review/footer/canonical/missing-state/recovered-state/foreign-state/bad-shapes");
