# AGENTS.md - Tower

> 本文件是 `Tower` 目录的 Agent 操作手册：把 Kimi Code 的 Tower 多 Agent 协作模式移植成 OpenCode V2 独立插件。只写本目录特有的事实与约束，不重复全局 `~/.agents/AGENTS.md` 的工作循环纪律。

## 1. 快照

- **是什么**：OpenCode V2 插件（TypeScript ESM 包），不是 Kimi 内部 feature，也不是 opencode 源码子包。
- **目标**：main session 作控制塔，把目标拆成 build / survey / artifact 三类 mission；worker 在独立 git worktree + branch 执行；build 由独立 reviewer 审查，artifact 由人验收，survey 只读；通过门禁后由 Tower 合并回本地 base。当前是独立 `src/` 包，只做 build；含 TUI 状态面板。
- **事实源**：OpenCode 文档 <https://opencode.ai/docs/build/plugins> 与 `@opencode/plugin@2.4.1` 类型；Kimi 行为参考 `E:\code\kimi-code\docs\zh\guides\tower.md` 和 `packages/agent-core-v2/src/features/tower/`。
- **环境**：Windows；本机 `opencode v2.4.3`；按 `@opencode/plugin@2.4.1` 类型验证；Bun / Node / pnpm 可用。

## 2. 硬规则（踩过的坑，改前必读）

1. **只依赖公开插件 API。** 禁止 import `E:\code\kimi-code` 的内部模块或照搬其 DI / 类型；Kimi 源码只读参考。内部实现搬过来，OpenCode 一升级就整体失效。
2. **插件不能注册新 agent。** `AgentEditor` 只有 list/get/default/update/remove，没有 `add`。worker/reviewer 必须复用现有 agent（默认 `general`，可由 options 覆盖；`general` 在 2.4.0 是 subagent 模式，但已实测可作 top-level session；ticket-graph E2E 已验证 worker 在 worktree 中以 top-level session 调用 `TowerComplete`），再用 session 级 instructions + `session.hook("context")` 注入角色；reviewer 加 `edit` deny 且一次性。不要用 `update` 改全局 agent 来伪造 worker，也不要直译 Kimi 的 `workerProfile.ts`——Kimi 的 worker 是专用 profile，不是 `build` agent。
3. **角色隔离不能靠提示词，也不能假设工具全局。** 工具注册表按 location 隔离：同一 location 内所有 session 可见，worktree 是独立 location、独立插件实例。每个 `Tower*` 工具必须用 `context.sessionID` 校验调用者。**2.4.0 实测：`context` hook 的 `event.tools` 只含内置工具，看不到插件工具，因此它不能隐藏 `Tower*` 工具。** 真正有效的可见性控制是 session 级 permission deny（`action` 用工具名、`resource:"*"`）；`context` hook 只做角色提示注入和尽力而为的隐藏。跨 location 的 roster/state 必须从 `.tower` 磁盘读。V2 删 subagent 工具用 `event.tools["subagent"]`，不是 `task`。
4. **`.tower/comms/` 是唯一协议事实源。** 状态写入必须加锁 + 临时文件原子 rename；禁止手写/半写协议文件，禁止绕过 `TowerMerge` / `TowerRebase` 直接 `git merge/rebase`。门禁依赖 mission、review、branch tip 三者绑定，手改会让状态和真实分支脱节。`.tower` 必须从 `ctx.location.project.canonical`（主 checkout）解析，不能相对 worktree；worktree 里没有 `.tower` 是正常的。
5. **合并时 base 必须是本地 branch，主 checkout 必须在 base 上；spawn 只在 dirty 时要求 base。** 合并前还要保证被覆盖文件没有未提交改动；worktree 只隔离写入，不是安全沙箱。内置 `ctx.worktree.create` 只生成 detached HEAD，不建 branch；**`branch` 是起始 ref，`from` 是源目录，不是 ref**。mission branch 要自己建：`ctx.worktree.create({ branch: base })` 后 `git switch -c feat/<slug>`，再 `worktree.refresh`；`list`/`remove` 前先 `refresh`。`deps` 默认只 gate merge；`spawnRequiresDeps` 打开后才 gate spawn，ticket-graph 模式默认打开它。宿主若原生 gate spawn，只记录差异，不算失败。重叠 scope 自动加 merge dep，或确定性串行化（二选一，记录选择）；ticket-graph 模式下 `TowerSpawn` 对 active scope 冲突返回 `scope-busy`。spawn 顺序是提示约定。`TowerMerge` 的门禁顺序以 Kimi `protocol/missionGate.ts` 为准，不要简化成“review clean 就合并”。
6. **拒绝是契约。** `stale-base`、`tip-moved`、`out-of-scope`、`base-dirty` 等结构化 reason 必须按提示恢复，不要 fallback 到手动 git；冲突 rebase 必须 abort 并交还 worker，不能留下半合并工作区。
7. **一个 workspace 一个 Tower 主控；只能用户开启。** `/tower` 命令是唯一入口，agent 不得自行进入；主控 session ID 要持久化到磁盘 + 锁，不能只放内存（worktree 实例不共享），换会话时接管/释放 roster。
8. **worker 拓扑有硬限制。** `session.create({ parentID })` 的 child location 强制等于 parent；worker 在 worktree 里使用 top-level session（E2E 已验证）；child 后 `session.move` 仍未验证。插件必须在 worktree location 也可见（隔离全局配置或提交到样例仓库，不能只放主 checkout 的 `opencode.jsonc`），否则 worker 拿不到 `Tower*` 工具。
9. **`session.wait` 只保证 idle，不保证成功。** 失败/中断不 throw；不要仅凭 `busy > idle` 判活，`busy` 会跨 server 重启保留。判定见 `src/liveness.ts`：`busy > idle` 且 `busy >=` 本插件实例加载时间；查询失败默认 alive，绝不立即判死。实测 server 重启不会自动 resume 卡在 shell 的 worker，用 `TowerMission action: "resume"`（接受 active/blocked/paused；worker 仍在跑时拒绝）。
10. **版本对齐。** `@opencode/plugin` 与目标 `opencode` 同步升级；新 API 先查 V2 文档和类型，不靠记忆。

## 3. 目录结构

| 路径 | 内容 | 用途 |
|---|---|---|
| `AGENTS.md` | 本文件 | Agent 操作手册 |
| `GLOSSARY.md` | 领域术语（Tower mode、worker session、mission、tip、deps 等） | 命名/文档前先读 |
| `docs/ticket-graph.md` | WorkItem、frontier、finalize 语义 | 用 ticket-graph 前读 |
| `docs/work-item-importer.md` + `docs/examples/` | 可选 importer 配置/格式 | 配 importer 前读 |
| `.scratch/tower-ticket-graph/` | 冻结 spec + 11 张票（测试直接读取） | 追溯需求 |
| `package.json` / `tsconfig.json` | ESM 包、`@opencode/plugin` 依赖、TS 配置 | 本地加载与类型检查 |
| `README.md` / `LICENSE` | 使用说明与 MIT 许可 | 分发准备 |
| `src/index.ts` | `Plugin.define` 入口，装配 tools / commands / hooks | 插件生命周期 |
| `src/liveness.ts` | session 存活的纯函数判定（busy/idle + 实例加载时间） | 恢复与清理 |
| `src/store.ts` | `.tower/comms` 状态、锁、原子写、恢复 | 跨 location 状态 |
| `src/mission.ts` | mission 状态机，spawn/complete/review/merge/rebase/teardown/status | 协议核心 |
| `src/closeout.ts` | final review 报告与本地关票 | closeout 边界 |
| `src/scope.ts` | 路径规范化、scope 匹配/校验、slug | 共享纯函数 |
| `src/mode.ts` + `src/command.ts` | `/tower on|off|status|teardown|<base>` | 用户入口 |
| `src/tools.ts` + `src/roles.ts` | 13 个 `Tower*` 工具、owner/roster 校验、角色白名单 | 工具与权限 |
| `src/work-item.ts` + `src/graph.ts` | 中性 WorkItem 校验、frontier/blocked/wave 计算 | ticket-graph 纯逻辑 |
| `src/importer.ts` + `src/ticket-close.ts` | 可选本地 JSON/markdown 导入、逐项来源、本地关票 | 外部文件边界 |
| `src/git.ts` + `src/lease.ts` + `src/guards.ts` | git 端口、merge/rebase 租约、手工 git 拦截 | 执行层 |
| `test/` | `bun test`；174 个单元/集成测试 | 门禁、恢复、并发、ticket-graph |
| `scripts/local-load.mjs` | 隔离 profile 的本地加载 smoke（需手工起 server） | 加载验证 |
| `scripts/e2e/` | 手工模型驱动 E2E：T1–T4、权限负向、packed、restart；见该目录 README | 验收证据 |
| `src/tui.tsx` | TUI 状态面板：`session.panel` slot、prompt footer、`Ctrl+Shift+T` | 首版范围 |

## 4. 常用命令

```bash
bun install
bun run typecheck        # tsc --noEmit
bun test                 # 174 个测试
bun run test:local-load  # 需先起隔离 server，见下
bun run test:tui-smoke   # 用假 context 加载 TUI part，检查 slot/keymap
bun run test:ticket-graph-smoke  # 真实 renderer 验证 frontier/wave/review
bun run test:ticket-graph-e2e    # 隔离 server/model；2026-11-30 完整通过（primary + markdown）
```

本地加载（在**测试项目**的 `opencode.jsonc`，不是 opencode 源码仓库）：

```jsonc
{ "plugins": ["E:/code/oc-plugin/Tower"] }
```

```bash
# TUI 内 /reload；未被监听的本地依赖改动后
opencode service restart
tail -f ~/.local/share/opencode/log/opencode.log   # 筛 role=server
```

隔离 profile 的本地加载 smoke：

```bash
XDG_CONFIG_HOME=$PWD/.spike/standalone/profile/config \
XDG_DATA_HOME=$PWD/.spike/standalone/profile/data \
OPENCODE_DB=$PWD/.spike/standalone/profile/opencode.db \
  opencode serve --hostname 127.0.0.1 --port 4099
# 另一个 shell，用 log 里的 server password：
OPENCODE_SERVER=http://127.0.0.1:4099 OPENCODE_PASSWORD=<password> \
  bun run test:local-load
```

## 5. 完成定义

机械验证，缺一不可：

- `bun run typecheck` 与 `bun test` 全绿；新增行为先有会失败的测试。
- **端到端**：临时 git 仓库 + 本地加载插件，`/tower on` → 规划 2–4 个 build mission → 并行 worker 完成 → 独立 review → merge；断言 base 历史、mission 状态、无残留 worktree。
- **跨 location**：主 checkout 与 worktree 两个插件实例读写同一 `.tower` 状态；worker 在 worktree 里能调 `TowerComplete`；主控能观察到 execution 结果；server 重启后 suspended session 的恢复/判死符合预期。
- **门禁反例**：未 review 就 merge 被拒；out-of-scope 文件被拒；base 落后先 rebase；主 checkout 中被 merge 覆盖的文件有未提交改动时拒合并；artifact 未验收拒合并。
- **恢复**：运行中删 `state.json`，`TowerStatus` 报 state-lost/recovered；脏 worktree 在 teardown 时保留，`force` 才删；live agent 不可 force。
- **Windows**：路径含空格、反斜杠、CRLF 的仓库跑通同一套集成测试。

## 6. 行为边界

- ✅ 允许：读 Kimi 源码/文档；改本目录插件代码与测试；在临时仓库运行 git；本地加载插件调试。
- ⚠️ 需确认：在用户真实仓库初始化/合并/改 base；删除 `.tower/` 或 worktree；`force` 清理；改插件 id / 公开 API；发布 npm；一次 spawn 超过 4 个 agent；直接复制 Kimi 代码（MIT，保留声明）。
- ⛔ 禁止：修改 `E:\code\kimi-code`；import Kimi 内部模块；手改 `.tower/comms/`；绕过 merge/rebase 门禁；agent 自行开启 Tower；在非测试仓库执行破坏性 git；把 worktree 当安全边界或提交密钥。
