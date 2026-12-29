import plugin from "@opencode/plugin";
import ui from "@opencode/ui";
import {
  applyPanelDirectory,
  assignSerials,
  beginFetch,
  completeFetch,
  formatClock,
  formatElapsed,
  gridColumns,
  headerMeta,
  initialFetchState,
  initialSerialState,
  modelLine,
  pad2,
  parseSnapshotResponse,
  resetSerialsForProjectSwitch,
  sortCards,
  stateView,
  type FetchSource,
  type SnapshotParseResult,
} from "./logic.ts";
import type { TowerAgentCard } from "./types";

function cardHelp(card: TowerAgentCard): string {
  return `${card.title}\nsessionID: ${card.sessionID}${card.missionID ? ` · mission: ${card.missionID}` : ""}\n角色: ${card.role}${card.round ? ` (r${card.round})` : ""}\n状态说明: ${card.statusNote}\n点击打开该子 Agent 会话`;
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Tabs = ctx.GetService("Tabs");
  const Models = ctx.GetService("Models");
  const Layout = ctx.GetService("Layout");

  const changed = ctx.CreateSignal();
  const connections: Connection[] = [];
  let stopped = false;
  let activeDir = "";
  let canonicalDir = "";
  let bootStarted = false;
  let fetchState = initialFetchState();
  let serialState = initialSerialState();
  let eventDebounce: TaskHandle | null = null;

  function notifyChange(): void {
    if (!stopped) changed.Fire();
  }

  function resolveModelName(card: TowerAgentCard): string | null {
    if (!card.modelId) return null;
    if (!card.providerId) return card.modelId;
    try {
      const info = Models.Get(card.providerId, card.modelId);
      return info && info.modelName ? info.modelName : card.modelId;
    } catch {
      return card.modelId;
    }
  }

  function openSession(sessionID: string): void {
    try {
      Tabs.Open({ sessionId: sessionID, focus: true });
    } catch {
      // Read-only navigation only; ignore host navigation failures without breaking render.
    }
  }

  async function refresh(source: FetchSource): Promise<void> {
    if (stopped) return;
    const directory = canonicalDir || activeDir;
    if (!directory) return;
    const began = beginFetch(fetchState, source);
    fetchState = began.state;
    if (began.seq === null) return;
    const seq = began.seq;
    notifyChange();

    let parsed: SnapshotParseResult;
    try {
      if (!Server.IsLive()) {
        parsed = { ok: false, message: "Server 未连接（当前不是 live server）", errorType: "offline" };
      } else {
        const res = await Server.RpcAsync<{ output: unknown }, Record<string, never>>("tower", "snapshot", {}, { directory, timeout: 10 });
        parsed = parseSnapshotResponse(res);
      }
    } catch (cause) {
      parsed = {
        ok: false,
        message: cause instanceof Error ? cause.message : String(cause),
        errorType: "exception",
      };
    }

    if (stopped) return;
    const completed = completeFetch(fetchState, seq, parsed, Date.now());
    fetchState = completed.state;
    if (completed.applied && parsed.ok) {
      serialState = assignSerials(parsed.snapshot.agents, serialState);
      canonicalDir = parsed.snapshot.canonical;
    }
    notifyChange();
  }

  function scheduleEventRefresh(): void {
    if (stopped) return;
    if (eventDebounce) eventDebounce.cancel();
    eventDebounce = task.delay(0.4, () => {
      eventDebounce = null;
      void refresh("event");
    });
  }

  function renderCard(card: TowerAgentCard, serial: number, now: number): UiNode {
    const viewState = stateView(card.state);
    const label = modelLine(card, resolveModelName(card));
    return ui.col(
      {
        fill: "surface-2",
        radius: 8,
        pad: 10,
        gap: 5,
        onPress: () => openSession(card.sessionID),
        help: cardHelp(card),
        cursor: "pointer",
      },
      [
        ui.row({ gap: 6, align: "center" }, [
          ui.text(pad2(serial), { color: "text-weak", size: 11 }),
          ui.text(card.title, { color: "text-strong", weight: "semibold", size: 12, truncate: true, grow: 1 }),
        ]),
        ui.text(label || "模型未知", { color: "text-weak", size: 11, truncate: true }),
        ui.row({ justify: "between", align: "center" }, [
          ui.text(`${viewState.glyph} ${viewState.label}`, { color: viewState.token, size: 11 }),
          ui.text(formatElapsed(card, now), { color: "text-weak", size: 11 }),
        ]),
      ],
    );
  }

  function buildBody(cols: number, now: number): UiNode {
    const snapshot = fetchState.snapshot;
    if (!snapshot || snapshot.agents.length === 0) {
      const text = !snapshot && fetchState.phase === "loading"
        ? "加载中…"
        : fetchState.phase === "error" && !snapshot
          ? "加载失败，点右上角「刷新」重试"
          : "暂无后台子 Agent（开启 Tower 并 spawn worker / reviewer 后显示）";
      return ui.text(text, { color: "text-weak", size: 12, wrap: true, pad: 12 });
    }
    const ordered = sortCards(snapshot.agents);
    const cards = ordered.map((card) => renderCard(card, serialState.serials[card.sessionID] ?? 0, now));
    return ui.col({ gap: 8, cols }, cards);
  }

  ctx.AddPanel({
    id: "main",
    title: "后台 Agent",
    render: (view, props) => {
      const panel = applyPanelDirectory({
        activeDir,
        canonicalDir,
        fetchState,
        bootStarted,
        directory: props.directory,
        active: props.active,
      });
      activeDir = panel.activeDir;
      canonicalDir = panel.canonicalDir;
      fetchState = panel.fetchState;
      bootStarted = panel.bootStarted;
      serialState = resetSerialsForProjectSwitch(serialState, panel.resetSnapshot);
      if (panel.shouldFetch) {
        const source: FetchSource = panel.shouldStartBoot ? "boot" : "event";
        task.defer(() => {
          void refresh(source);
        });
      }
      const live = Server.IsLive();
      const cols = gridColumns(props.width);
      const now = Date.now();
      const version = `${changed.Version()}:${live}:${cols}:${props.sessionId}`;
      return view.Memo("tower-background-agents", version, () => {
        const agents = fetchState.snapshot?.agents ?? [];
        const errorLine = fetchState.phase === "error" && fetchState.errorMessage
          ? ui.text(fetchState.snapshot ? `${fetchState.errorMessage}（显示上次成功结果）` : fetchState.errorMessage, {
              color: "status-danger",
              size: 11,
              wrap: true,
            })
          : null;
        return ui.col(
          { fill: "surface-1", border: "border-weak", radius: 10, pad: 10, gap: 8, grow: 1 },
          [
            ui.row({ justify: "between", align: "center", gap: 6 }, [
              ui.row({ gap: 6, align: "center", grow: 1 }, [
                ui.text("后台 Agent", { color: "text-strong", weight: "semibold", size: 12 }),
                ui.text(headerMeta(agents), { color: "text-weak", size: 11 }),
              ]),
              ui.button({
                text: fetchState.phase === "loading" ? "刷新中…" : "刷新",
                variant: "ghost",
                onPress: () => {
                  void refresh("manual");
                },
              }),
            ]),
            errorLine,
            ui.col({ scrollY: true, grow: 1, minH: 60 }, [buildBody(cols, now)]),
            ui.text(`${canonicalDir || activeDir} · ${formatClock(fetchState.lastSuccessAt)}`, {
              color: "text-faint",
              size: 10,
              truncate: true,
            }),
          ],
        );
      });
    },
  });

  ctx.AddCommand({
    id: "open",
    title: "Tower: Open panel",
    run: () => {
      Layout.OpenPanel("main");
    },
  });

  connections.push(Server.OnEvent("session.").Connect(scheduleEventRefresh));
  connections.push(
    Server.Connected.Connect((up) => {
      if (up && !stopped) void refresh("reconnect");
    }),
  );
  ctx.Disposing.Connect(() => {
    stopped = true;
    if (eventDebounce) {
      eventDebounce.cancel();
      eventDebounce = null;
    }
    for (const connection of connections) connection.Disconnect();
  });

  // Background poll and 1s local clock tick only update reactive signal; loops exit on Disposing.
  task.spawn(async () => {
    while (!stopped) {
      await task.wait(15);
      if (!stopped) void refresh("poll");
    }
  });
  task.spawn(async () => {
    while (!stopped) {
      await task.wait(1);
      if (stopped) break;
      if (fetchState.snapshot?.agents.some((card) => card.state === "run")) notifyChange();
    }
  });

});
