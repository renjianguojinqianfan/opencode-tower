/** @jsxImportSource @opentui/solid */
import { Plugin, usePlugin } from "@opencode/plugin/tui";
import type { Context, PanelInput } from "@opencode/plugin/tui/context";
import { For, Show, createSignal } from "solid-js";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { missionFrontier, missionGraphState, nextFrontierWave, towerGraphCounts, type GraphMission } from "./graph";

type RosterEntry = {
  role?: string;
  mission?: string;
  status?: string;
};

type ModeState = {
  mode?: "on" | "off";
  base?: string | null;
  ownerSessionID?: string | null;
  missions?: string[];
  roster?: Record<string, RosterEntry>;
  reviews?: Record<string, unknown>;
};

type Mission = {
  id: string;
  ticketID?: string;
  title?: string;
  status: string;
  deps?: string[];
  scope?: string[];
  reviewRound?: number;
  blockers?: string[];
};

type Review = {
  missionID?: string;
  status: string;
};

type Snapshot = {
  directory: string;
  state: ModeState;
  missions: Mission[];
  reviews: Review[];
  recovered?: "missing" | "corrupt";
};

const REFRESH_INTERVAL_MS = 1500;

function candidateDirectories(context: Context): string[] {
  // .tower lives in the project canonical checkout, never in a worktree.
  return [...new Set(context.data.project.list().map((project) => project.canonical))];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function isModeState(value: unknown): value is ModeState {
  if (!isPlainObject(value)) return false;
  if (value.mode !== "on" && value.mode !== "off") return false;
  if (value.missions !== undefined && !isStringArray(value.missions)) return false;
  if (value.reviews !== undefined && !isPlainObject(value.reviews)) return false;
  if (value.roster !== undefined) {
    if (!isPlainObject(value.roster)) return false;
    if (!Object.values(value.roster).every(isPlainObject)) return false;
  }
  return true;
}

function isMission(value: unknown): value is Mission {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== "string" || typeof value.status !== "string") return false;
  if (value.deps !== undefined && !isStringArray(value.deps)) return false;
  if (value.scope !== undefined && !isStringArray(value.scope)) return false;
  if (value.blockers !== undefined && !isStringArray(value.blockers)) return false;
  return true;
}

function isReview(value: unknown): value is Review {
  if (!isPlainObject(value)) return false;
  if (typeof value.status !== "string") return false;
  if (value.missionID !== undefined && typeof value.missionID !== "string") return false;
  return true;
}

type JsonRead<T> =
  | { status: "ok"; value: T }
  | { status: "missing" }
  | { status: "corrupt" };

async function readJSON<T>(path: string, validate: (value: unknown) => value is T): Promise<JsonRead<T>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "corrupt" };
  }
  try {
    const value = JSON.parse(text) as unknown;
    return validate(value) ? { status: "ok", value } : { status: "corrupt" };
  } catch {
    return { status: "corrupt" };
  }
}

async function readJSONDirectory<T>(directory: string, validate: (value: unknown) => value is T): Promise<T[]> {
  const files = await readdir(directory).catch(() => [] as string[]);
  const values = await Promise.all(
    files
      .filter((file) => file.endsWith(".json"))
      .map((file) => readJSON<T>(join(directory, file), validate)),
  );
  return values.flatMap((value) => (value.status === "ok" ? [value.value] : []));
}

function sortSnapshotData(missions: Mission[], reviews: Review[]): void {
  missions.sort((a, b) =>
    (typeof a.id === "string" ? a.id : "").localeCompare(typeof b.id === "string" ? b.id : ""),
  );
  reviews.sort((a, b) =>
    (typeof a.missionID === "string" ? a.missionID : "").localeCompare(
      typeof b.missionID === "string" ? b.missionID : "",
    ),
  );
}

async function snapshotFrom(directory: string): Promise<Snapshot | null> {
  const comms = join(directory, ".tower", "comms");
  const stateResult = await readJSON<ModeState>(join(comms, "state.json"), isModeState);
  const [missions, reviews] = await Promise.all([
    readJSONDirectory<Mission>(join(comms, "missions"), isMission),
    readJSONDirectory<Review>(join(comms, "reviews"), isReview),
  ]);
  sortSnapshotData(missions, reviews);

  if (stateResult.status === "ok") {
    return { directory, state: stateResult.value, missions, reviews };
  }
  if (missions.length === 0) return null;

  return {
    directory,
    state: { mode: "off", base: null, ownerSessionID: null, roster: {} },
    missions,
    reviews,
    recovered: stateResult.status,
  };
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
  const id = typeof mission.id === "string" ? mission.id : "?";
  const status = typeof mission.status === "string" ? mission.status : "unknown";
  const review = typeof mission.reviewRound === "number" && mission.reviewRound > 0 ? ` r${mission.reviewRound}` : "";
  const title = typeof mission.title === "string" ? mission.title : "";
  return `${id.padEnd(4)} ${status.padEnd(10)}${review.padEnd(4)} ${title}`;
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
  return `reviews ${reviews
    .map(
      (review) =>
        `${typeof review.missionID === "string" ? review.missionID : "?"}:${
          typeof review.status === "string" ? review.status : "?"
        }`,
    )
    .join(" · ")}`;
}

function graphInputs(missions: Mission[], reviews: Review[]): GraphMission[] {
  const reviewByID = new Map(
    reviews
      .filter((review) => typeof review.missionID === "string" && typeof review.status === "string")
      .map((review) => [review.missionID as string, review.status]),
  );
  return missions.map((mission) => ({
    id: typeof mission.id === "string" ? mission.id : "",
    status: typeof mission.status === "string" ? mission.status : "unknown",
    deps: stringList(mission.deps),
    scope: stringList(mission.scope),
    review: reviewByID.get(mission.id) ?? "none",
  }));
}

function missionGraphLine(mission: Mission, graph: ReturnType<typeof missionGraphState>, review: string): string {
  const state = graph.ready ? "ready" : graph.reason ? `blocked:${graph.reason}` : mission.status;
  const ticket = typeof mission.ticketID === "string" ? mission.ticketID : typeof mission.id === "string" ? mission.id : "?";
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
                {(recovered: () => "missing" | "corrupt") => (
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
