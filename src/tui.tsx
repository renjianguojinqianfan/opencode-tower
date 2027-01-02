/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui";
import type { Context, PanelInput } from "@opencode/plugin/tui/context";
import { For, Show, createSignal } from "solid-js";
import { missionFrontier, missionGraphState, nextFrontierWave, towerGraphCounts, type GraphMission } from "./graph";
import { readTuiSnapshot as snapshotFrom, type Mission, type ModeState, type Review, type RosterEntry, type Snapshot } from "./state-snapshot";

const REFRESH_INTERVAL_MS = 1500;

function candidateDirectories(context: Context): string[] {
  // .tower lives in the project canonical checkout, never in a worktree.
  return [...new Set(context.data.project.list().map((project) => project.canonical))];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function statusColor(context: Context, status: string) {
  const feedback = context.theme.text.feedback;
  if (status === "merged") return feedback.success.base;
  if (status === "blocked") return feedback.error.base;
  if (status === "active" || status === "completed") return feedback.warning.base;
  if (status === "planned") return context.theme.text.muted;
  return context.theme.text.base;
}

function missionLine(mission: Mission): string {
  const review = typeof mission.reviewRound === "number" && mission.reviewRound > 0 ? ` r${mission.reviewRound}` : "";
  const title = typeof mission.title === "string" ? mission.title : "";
  return `${mission.id.padEnd(4)} ${mission.status.padEnd(10)}${review.padEnd(4)} ${title}`;
}

function stateLine(state: ModeState): string {
  const mode = typeof state.mode === "string" ? state.mode : "?";
  const base = typeof state.base === "string" ? state.base : "?";
  const owner = typeof state.ownerSessionID === "string" ? state.ownerSessionID : "-";
  return `mode ${mode} · base ${base} · owner ${owner}`;
}

function rosterLine(roster: Record<string, RosterEntry> | undefined): string {
  const entries = Object.values(isPlainObject(roster) ? roster : {}).filter(isPlainObject) as RosterEntry[];
  if (entries.length === 0) return "roster empty";
  const active = entries.filter((entry) => entry.status === "active").length;
  const workers = entries.filter((entry) => entry.role === "worker").length;
  const reviewers = entries.filter((entry) => entry.role === "reviewer").length;
  return `roster ${entries.length} · ${workers} worker · ${reviewers} reviewer · ${active} active`;
}

function reviewLine(reviews: Review[]): string {
  return `reviews ${reviews.map((review) => `${review.missionID ?? "?"}:${review.status}`).join(" · ")}`;
}

function graphInputs(missions: Mission[], reviews: Review[]): GraphMission[] {
  const reviewByID = new Map(
    reviews
      .filter((review) => typeof review.missionID === "string")
      .map((review) => [review.missionID as string, review.status]),
  );
  return missions.map((mission) => ({
    id: mission.id,
    status: mission.status,
    deps: stringList(mission.deps),
    scope: stringList(mission.scope),
    review: reviewByID.get(mission.id) ?? "none",
  }));
}

function missionGraphLine(mission: Mission, graph: ReturnType<typeof missionGraphState>, review: string): string {
  const state = graph.ready ? "ready" : graph.reason ? `blocked:${graph.reason}` : mission.status;
  const ticket = typeof mission.ticketID === "string" ? mission.ticketID : mission.id;
  return `      ticket ${ticket} · deps ${stringList(mission.deps).join(",") || "-"} · ${state} · wave ${graph.wave} · review ${review}`;
}

function TowerPanel(props: { snapshot: () => Snapshot | null }) {
  const context = usePlugin();
  const snapshot = props.snapshot;
  return (
    <box
      flexDirection="column"
      border
      borderStyle="rounded"
      borderColor={context.theme.border.base}
      title="Tower"
      paddingLeft={1}
      paddingRight={1}
      gap={1}
    >
      <Show
        when={snapshot()}
        fallback={
          <text fg={context.theme.text.muted}>
            No .tower/comms state. Run /tower on in this project.
          </text>
        }
      >
        {(current: () => Snapshot) => {
          const inputs = graphInputs(current().missions, current().reviews);
          const frontier = missionFrontier(inputs);
          const reviewByID = new Map(current().reviews.map((review) => [review.missionID, review.status]));
          return (
            <box flexDirection="column" gap={1}>
              <text fg={context.theme.text.base}>{stateLine(current().state)}</text>
              <Show when={current().recovered}>
                {(recovered: () => "missing" | "corrupt" | "foreign") => (
                  <text fg={context.theme.text.feedback.warning.base}>
                    {"state recovered (" + recovered() + ")"}
                  </text>
                )}
              </Show>
              <text fg={context.theme.text.muted}>{rosterLine(current().state.roster)}</text>
              <text fg={context.theme.text.feedback.info.base}>
                {"frontier " + (frontier.join(",") || "-")}
              </text>
              <text fg={context.theme.text.muted}>{current().directory}</text>
              <For
                each={current().missions}
                fallback={<text fg={context.theme.text.muted}>No missions.</text>}
              >
                {(mission) => {
                  const graph = missionGraphState(inputs.find((entry) => entry.id === mission.id)!, inputs);
                  const blockers = stringList(mission.blockers);
                  return (
                    <box flexDirection="column">
                      <text fg={statusColor(context, graph.reason ? "blocked" : mission.status)}>{missionLine(mission)}</text>
                      <text fg={context.theme.text.muted}>
                        {missionGraphLine(mission, graph, reviewByID.get(mission.id) ?? "none")}
                      </text>
                      <Show when={blockers.length > 0}>
                        <text fg={context.theme.text.feedback.error.base}>
                          {"      " + blockers.join("; ")}
                        </text>
                      </Show>
                    </box>
                  );
                }}
              </For>
              <Show when={current().reviews.length > 0}>
                <text fg={context.theme.text.muted}>{reviewLine(current().reviews)}</text>
              </Show>
            </box>
          );
        }}
      </Show>
    </box>
  );
}

export default Plugin.define({
  id: "tower.tui",
  async setup(context) {
    const [snapshot, setSnapshot] = createSignal<Snapshot | null>(null);
    let alive = true;

    async function refresh() {
      for (const directory of candidateDirectories(context)) {
        try {
          const found = await snapshotFrom(directory);
          if (found) {
            if (alive) setSnapshot(found);
            return;
          }
        } catch {
          // Skip unreadable/bad-shape projects instead of crashing the refresh loop.
        }
      }
      if (alive) setSnapshot(null);
    }

    await context.data.project.sync().catch(() => undefined);
    await refresh();
    const timer = setInterval(() => void refresh(), REFRESH_INTERVAL_MS);

    context.ui.slot({
      append: "session.panel",
      render: (input: PanelInput) =>
        input.name === "tower" ? <TowerPanel snapshot={snapshot} /> : <box />,
    });

    context.ui.slot({
      append: "prompt.footer.status",
      render: () => {
        const current = snapshot();
        if (current?.state.mode !== "on") return <text />;
        const inputs = graphInputs(current.missions, current.reviews);
        const counts = towerGraphCounts(inputs);
        const nextWave = nextFrontierWave(inputs);
        const parts = [
          `Tower ${counts.merged}/${current.missions.length} merged`,
          `${counts.ready} ready`,
          `${counts.active} active`,
          `${counts.blocked} blocked`,
          `next wave ${nextWave ?? "-"}`,
        ];
        return <text fg={context.theme.text.feedback.info.base}>{parts.join(" · ")}</text>;
      },
    });

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "tower.panel",
          title: "Toggle Tower status",
          description: "Show missions, reviews, and blockers from .tower/comms",
          group: "Tower",
          bind: "ctrl+shift+t",
          palette: true,
          run: () => {
            const current = context.ui.panel.current();
            if (current?.name === "tower") context.ui.panel.close();
            else context.ui.panel.open("tower");
          },
        },
      ],
      bindings: ["tower.panel"],
    }));

    return () => {
      alive = false;
      clearInterval(timer);
    };
  },
});
