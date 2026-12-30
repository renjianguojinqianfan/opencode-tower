# opencode-tower

Tower 是 [OpenCode](https://opencode.ai) V2 的多 agent 协作模式：主控 session 把目标拆成多个 mission，worker 在独立 git worktree 中执行，独立 reviewer 审查后，Tower 通过门禁把分支合并回本地 base。本仓库是它的独立插件实现，所有操作都在本地完成，不依赖托管服务。
当前支持 **build mission**、只读 **survey mission** 与 **artifact mission**（交付物 + 整 tip 验收）。

## 适合什么任务
- 适合：能拆成多个相对独立、验证方式明确、scope 清晰，且希望并行推进、逐分支独立 review 的任务。
- 不适合：一个小文件的小改动，或必须改同一批文件、只能近似串行的任务。
- 不适合：需要频繁人工审批、密钥、生产操作、worker 反复提问或无人值守自动验收。

## 环境要求与兼容性
- 运行时基线为 OpenCode `>=2.6.7` 的 `2.x`；低于基线、非 2.x（如 3.x）或版本无法解析时只告警，不阻止启动。
- `package.json` 使用 `@opencode/plugin ^2.6.7`；`bun.lock` 只固定本仓库依赖解析，用于本地/CI 复现，不是使用方限制。
- 需要 Git 在 `PATH` 上；目标目录必须是 git 仓库，且 checkout 在本地 base branch 上，Tower 不会自动 `git init` 或创建 branch；Windows 空格路径、反斜杠与 CRLF 已覆盖。
- `compat.yml` 检查 npm latest `@opencode/plugin` / `@opencode/theme` 和最新 `@opencode/cli`，基线检查通过后运行 `test:mock-e2e`；细节见 [docs/protocol-invariants.md](docs/protocol-invariants.md) §7；2.x 新 minor 只验证不自动开票。

## 安装与加载
本包的 npm 包名是 `opencode-tower`。在 OpenCode 的 `opencode.json(c)` 中加入：
```jsonc
{ "$schema": "https://opencode.ai/config.json", "plugins": ["opencode-tower"] }
```
需要固定版本时写成 `"opencode-tower@0.4.1"`。OpenCode 对未 pin 的 npm 插件缓存不自动刷新，升级后建议 pin 版本或清理 `~/.cache/opencode/npm/` 下对应缓存目录再重启。一个 `plugins` 条目会同时加载 server part（`/tower` 与 `Tower*` 工具）、TUI part（`./tui`）和桌面 GUI part。

配置可放在**全局** `opencode.json(c)`，或将项目级配置提交到仓库。worker 的 worktree 是独立 location，只在主 checkout 声明插件可能导致 worker 看不到 `Tower*` 工具；桌面端加载 server 与 GUI，不加载 TUI 面板。

### 本地开发
从源码开发时可以直接指向本地目录；运行中的 OpenCode 会监听该目录源码并在保存时热重载。建议在独立 worktree 里改完、跑过门禁再合并到被加载的目录，避免半成品直接生效：
```jsonc
{ "$schema": "https://opencode.ai/config.json", "plugins": ["E:/path/to/opencode-tower"] }
```

## 使用方式
```text
/tower | /tower status   查看状态（mode、base、owner、missions）
/tower on                开启 Tower 模式
/tower on <branch> | /tower <branch>  指定本地 base branch 开启
/tower teardown          清理可移除的 worktree（branch 和状态保留）
/tower off               退出 Tower 模式
```
`/tower status` 和 `TowerStatus` 的首行都是 `Tower: <mode> | base: <base> | owner: <owner>`，owner 为 session ID 或 `none`。开启入口只有 `/tower` 命令且只能由用户执行；`/tower on` 只开启模式，不会发送任务。开启后像平常一样对主控说要做什么：
```text
把这个目标拆成 2-3 个 build mission 并跑完：目标：... 验收：... 范围：只允许改 src/ 和对应的 test/。
每个 mission 完成后请求独立 review；review clean 才 merge；遇到 stale-base 先 rebase。
```
主控调用 `TowerPlan` + `TowerSpawn`；worker 在 scope 内实现、测试、提交并调用 `TowerComplete`。build mission 的 reviewer 只读，通过 `TowerReview` 返回 `clean` / `hold` / `fix-then-merge`，只有 clean、merge 已批准且 tip 匹配才可合并。survey 是零改动只读分支，merge 为 noop 且不需要 review；artifact 在 `TowerComplete` 带 `keyArtifacts`，主控用 `TowerMission action:"accept"` 将 `acceptanceTip` 绑定到 `completionTip`，review 仅 advisory。

`TowerMission` 还支持 `resume`（恢复卡住或重启后的 worker）、`transcript`（截断的 worker transcript）、`inbox` / `inbox-ack`（读取与确认消息）；active roster 可用 `TowerSend` 发 inbox、用 `TowerFinding` 记录 finding。完整状态机、拒绝原因、merge/rebase 门禁与恢复语义见 [docs/protocol-invariants.md](docs/protocol-invariants.md)。

### 可选 ticket-graph 模式
ticket-graph 默认关闭，开启后仍使用 `/tower on` 和同一套 worker/review/merge 门禁，只增加 WorkItem 图入口：
```jsonc
{
  "plugins": [
    {
      "package": "opencode-tower",
      "options": { "ticketGraph": true }
    }
  ]
}
```
```jsonc
{
  "items": [{ "id": "alpha", "title": "Alpha feature", "deps": [], "acceptance": ["alpha works"], "scope": ["src/alpha.ts"], "context": "optional context" }]
}
```

先用 `TowerPlanItems { items }` 全量校验与预览，再用 `{ items, apply: true }` 原子落成 mission，随后调用 `TowerSpawnFrontier`。`scope` 必须显式提供，Tower 不推断。本地 JSON/markdown importer、`to-tickets` 与 `scopeMap` 见 [docs/work-item-importer.md](docs/work-item-importer.md)。
`spawnRequiresDeps` 仅在 ticket-graph 下默认开启；`autoSpawn` 也仅在 ticket-graph 下生效。`TowerSpawnFrontier` 在任意模式都检查 deps 与 active scope。常用 options：`maxRunning`、`reconcile` / `reconcileIntervalMs`、`reviewerTimeoutMs`、`workItemPattern`、`autoSpawn`、`spawnRequiresDeps`，默认值与白名单见 [docs/protocol-invariants.md](docs/protocol-invariants.md) §7。

插件 options 也可按角色指定模型（`variant` 可选）：
```jsonc
{
  "plugins": [{ "package": "opencode-tower", "options": {
    "workerModel": { "providerID": "opencode-go", "id": "deepseek-v4.1-flash", "variant": "high" },
    "reviewerModel": { "providerID": "opencode-go", "id": "deepseek-v4.1-flash" }
  } }]
}
```

新建 worker 的模型优先级为 `本次显式 model` > `mission.model` > `workerModel` > owner（Tower 主控）当前模型；reviewer 默认继承 owner（Tower 主控）当前模型，可用 `reviewerModel` 覆盖。显式模型形状非法返回 `invalid-input`，provider/model 不存在、停用或 variant 缺失返回 `model-unavailable`。模型只影响新建 session，resume/steer/返工复用原会话；细节见 [docs/protocol-invariants.md](docs/protocol-invariants.md) §8。

所有 mission 进入 `merged` / `abandoned` 后，可调用 `TowerFinalize { target }`，由只读 reviewer 通过 `TowerFinalReview` 提交 `clean` / `hold`。clean 只关闭已 merge 的 ticket-backed mission（abandoned 保留 retained）；本地 ticket 系统可注入 `TicketCloseAdapter`。完整语义见 [docs/ticket-graph.md](docs/ticket-graph.md)。

## TUI 面板
- 打开方式：`Ctrl+P` → **Toggle Tower status**。`Ctrl+Shift+T` 可能被 Windows Terminal 占用，优先用 `Ctrl+P`。
- 显示 mode/base/owner、roster、mission、frontier、deps、ready/blocked reason、wave、review 与 blockers；footer 为 `merged / ready / active / blocked / next wave`。只读，读取 canonical `.tower/comms`，每 1.5 秒刷新，不会停止或接管 agent。
- `state.json` 缺失或损坏但 `missions/` 有文件时，显示 `state recovered (missing|corrupt)` 只读快照；`foreign` 表示 `.tower/comms` 或 `.tower/worktrees` 属于 Kimi Code Tower，仅显示只读占位，不显示其内容。

## Desktop 后台子 Agent 看板（只读）
- 侧边栏「后台 Agent」标题栏显示 `N 运行中 · M 已完成`，网格按宽度自适应为 1/2/3 列。
- 卡片显示序号 `01`、紧凑标题（`M1 · 任务标题` / `M1 review r1: 分支` / `final review: 目标`）、`模型显示名 · 档位`、状态（运行中/完成/失败/已停止）与耗时；运行中耗时本地每秒刷新。
- 数据来自 canonical `.tower/comms` roster（仅 worker/reviewer）与 `ctx.session.get`。released 不等于完成：idle 未交付、pause、abandon、中断显示「已停止」并在 tooltip 说明；死亡/执行失败显示「失败」；会话删除或查询失败时保守显示为未运行。
- 纯只读：server 仅注册 `snapshot` RPC，错误为 `snapshot_failed`，没有写操作或停止按钮。点卡片通过 `Tabs.Open` 打开子 Agent 会话。
- 「刷新」按钮、session 事件防抖刷新、15 秒兜底轮询与断线重连共同更新快照；首次等 `props.directory` 非空，随后固定 canonical 目录。把插件写进 `opencode.json(c)` 的 `plugins`（全局或项目配置），**不要写进 `cli.json`**。

- 信任与重载：`gui/plugin.toml` 使用 contract `1.22`，能力仅为 `server-rpc`；桌面按文件 SHA-256 记忆信任，修改文件或切换开关后会重新询问。本地修改后点 `Reload`。
- 开关与彻底关闭：`Settings > Extensions > Plugins` 的开关只关闭桌面 UI，server/mission 继续运行；在 `plugins` 中写 `"-tower"` 才关闭整个插件。
- 开发参数与远程 server：`--plugin-dir` / `--plugin-hot` 是 `opencode-desktop` 参数，桌面已运行时第二个带 `--plugin-dir` 的启动受单实例转发限制。GUI 来自 app 自己 server 的全局或 active 本地项目配置，远程 server 可能不列出它。

## 状态与安全边界
协议状态位于项目根目录 `.tower/comms/`：`state.json`、`missions/*.json`、`reviews/*.json`、`reviews/history/…`、`inbox/*.json`、`findings/*.json`。

把 `.tower/` 加入 `.gitignore`；不要手改协议文件。写入有锁和原子 rename，merge 门禁绑定 mission、review tip 与 branch tip。

- 一个 workspace 只有一个 owner；只有用户 `/tower on` 能开启模式，agent 不能自行进入。
- 角色隔离使用 session permission deny + service 校验；`TowerSend` / `TowerFinding` 供 active roster 共享，reviewer 的 `edit` 被禁用。shell guards 尽力拦截 merge/rebase、删除 `.tower`、主 checkout 的 `git reset --hard` / `git clean -f -x`；worktree 只隔离写入，不是安全沙箱。
- `spawnBase` 会把主 checkout 的 dirty 改动快照进 mission 分支；敏感命名（`.env` / 非 example 的 `.env.*`、keys、证书、常见私钥）或 `>10 MiB` 文件拒绝 spawn（`base-snapshot-sensitive`），其他临时文件仍可能进入快照。细节见 [docs/protocol-invariants.md](docs/protocol-invariants.md) §4。
- `TowerMerge` 要求主 checkout 在记录的 base 上，并拒绝覆盖未提交的 base 文件；只做本地 merge，不 push、不提供远端 PR 流程。
- `.tower/comms` 与 Kimi Code Tower 不兼容；`state.json` 为 Kimi 形状，或目录含 Kimi 标记且没有本插件证据（`log.jsonl`、`lock`、协议子目录含 `reviews/history` 的 `.json`）时，命令与工具以 `Tower refused (foreign-state)` 拒绝，桌面 RPC 返回 `snapshot_failed`（`reason: "foreign-state"`），TUI 显示 `state recovered (foreign)`；不备份、不写文件。拒绝消息列出证据；请移走 `.tower/comms`（如有 `.tower/worktrees` 一并移走），或在 Kimi Code 中继续使用。

## 开发与验证（源码仓库）
```bash
bun install
bun run typecheck && bun test
bun run test:tui-smoke && bun run test:ticket-graph-smoke
bun run test:mock-e2e            # 零模型额度：本地 mock 模型 + 隔离真 opencode serve E2E
# bun run test:model-smoke       # 真模型最小 smoke（消耗模型额度，发布闸门用，默认需 DEEPSEEK_API_KEY）
```
`bun run typecheck` 依次运行根 `tsc --noEmit`、`tsc -p gui/tsconfig.json` 和 `scripts/check-agents.mjs`；测试数量以实际 `bun test` 输出为准。模型驱动脚本与使用说明见 [scripts/e2e/README.md](scripts/e2e/README.md)，发布/compat 细节见 [docs/protocol-invariants.md](docs/protocol-invariants.md) §7/§8。

## 发布（维护者）
1. 更新 `package.json` 与 `gui/plugin.toml` 的 `version`，同步 README 的固定版本示例，并把 `CHANGELOG.md` 的 `Unreleased` 改为目标版本与 UTC 日期；提交并推送 `main`。
2. 创建并推送 `v<version>` tag。
3. 在 GitHub 用该 tag 创建并发布 Release。
4. `.github/workflows/publish.yml` 安装依赖并跑 typecheck、`bun test`、两个 smoke；Release 触发时校验 tag 与版本一致，手动触发要求 `main`，随后执行 `npm publish --provenance`。

npm 使用 Trusted Publishing OIDC，无需保存 `NPM_TOKEN`。发布后 registry/CDN 可能延迟 1–2 分钟，用 `npm view opencode-tower version --prefer-online` 等待目标版本，不要因暂未查到而重跑发布。`compat.yml` 的依赖巡检策略见 [docs/protocol-invariants.md](docs/protocol-invariants.md) §7。

## 已知边界
- `.tower/comms` 与 Kimi Code Tower 不兼容；Kimi Code 也不理解本插件写入的 `state.json`，不要共用同一目录。
- artifact：`keyArtifacts` 校验、整 tip `accept`；rebase 清除 acceptance 后需重新 accept，review 仅 advisory。
- `spawnBase` snapshot commit 会留在分支历史并随 merge 进入 base；其他未命中敏感规则的临时文件也可能被快照（见 §4）。
- survey 要求零改动，merge 为 noop；build 仅 Tower 发起的无冲突 rebase 可豁免重审。
- worker/reviewer 默认继承 owner（Tower 主控）当前模型，可用 `workerModel` / `reviewerModel` 覆盖，没有 model pool；inbox / findings 是精简本地 scope，没有跨 workspace、广播、消息线程或自动建 mission。
- TUI 与桌面看板均只读；`maxRunning` 默认 4，按 active mission 数计算。重启后不会自动恢复 worker，需要显式 `resume`；reconcile 只唤醒 owner。
- `TowerMerge dryRun` 只跑 merge 前门禁，不预测冲突；legacy `TowerPlan` title 要求 ASCII，WorkItem 支持非 ASCII。

## License
本项目使用 MIT。Tower 的设计参考 Kimi Code 的 Tower 模式；Kimi Code 的 MIT 版权与许可全文见 `NOTICE`。Kimi Code 是 Moonshot AI 的产品，OpenCode 是其各自权利人的产品；本项目与 Moonshot AI、OpenCode 项目均无隶属或背书关系。