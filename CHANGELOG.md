# Changelog

本文件记录 `opencode-tower` 的版本变化。日期使用 UTC。

## 0.4.2 (2027-01-02)

### Fixed

- lifecycle 写回前在同一事务内复核最新 review 结论与 mission 状态，关闭 `lifecycle()` 先读后写（TOCTOU）竞态，避免覆盖并发生效的 review 结论或 `pause` 状态；协议 `reason`、日志字段与状态文件格式不变。

### Changed

- 内部实现收敛（协议契约、门禁顺序与 `reason` 不变）：工具 schema 枚举统一从领域常量派生；shell 拒绝统一由 `guards.ts` 组装；冲突回滚/恢复流程（`conflict-recovery.ts`）与 Tip 绑定规则（`tip-binding.ts`）各自收口；auto-wake 决策抽成纯模块（`auto-wake-policy.ts`）并把进度重置与成功结果绑定；TUI 只读快照解析抽出为 `state-snapshot.ts`；补强行为测试并统一测试用 AST/schema 辅助模块。

### CI

- `compat.yml` 不再为已通过测试的 2.x 新 minor 自动创建 `[compat] OpenCode dependency baseline is outdated` issue；仅在版本查询失败、测试失败、最新 host 检查失败或出现新 major（3.x）时开票，检查通过且无跨 major 落后时自动关闭旧 issue。

## 0.4.1 (2026-12-31)

### Fixed

- 检测到 Kimi Code Tower 的 `.tower/comms` 标记或 `.tower/worktrees` 时，命令与工具返回 `Tower refused (foreign-state)`，桌面 RPC 返回 `snapshot_failed` 且 `reason: "foreign-state"`，TUI 显示 `state recovered (foreign)` 只读占位，reconcile 跳过；拒绝消息列出检测证据并提示一并移走 `.tower/worktrees`，不备份、不覆盖、不创建状态或锁文件。Kimi 形状的 `state.json` 始终拒绝；目录启发式仅在没有本插件证据（`log.jsonl`、`lock`、协议子目录含 `reviews/history` 的 `.json`）时生效，混有证据时保持原有恢复行为。
- Tower 的 `context` / `execute.before` / `experimental.idle` hook 在意外内部错误时 fail-open（`console.warn` 后跳过 Tower 逻辑，不拦截命令、不改事件），只有显式 `TowerRefusal` 拒绝继续抛出；事件订阅逐条捕获异常，跳过当前事件并继续后续事件。避免插件异常拖垮 OpenCode 的 prompt/shell。
- review 先提交 verdict；`reviews/history` 归档失败（包括 foreign-state）不会让已提交的 review 失败，仅尽力记录 `review-archive-failed` 日志。

## 0.4.0 (2026-12-30)

相对 `0.3.0`。运行时最低基线放宽为 `>=2.6.7` 的 OpenCode 2.x。

### Added

- 新增 `./rpc` 契约导出与 server 只读 `snapshot` RPC：返回后台子 Agent 卡片 DTO，错误为 `snapshot_failed`，卸载/重载时 dispose。
- 新增 `./gui-experimental` 桌面 GUI 只读「后台 Agent」看板：`plugin.toml` contract `1.22`、仅 `server-rpc` 能力、A 卡片网格样式、`N 运行中 · M 已完成` 分开计数，点卡片通过 `Tabs.Open` 打开子 Agent 会话；无写操作、无停止按钮。

### Changed

- `typecheck` 纳入 `tsc -p gui/tsconfig.json`，npm `files` 包含 `gui`。
- OpenCode 运行时版本基线从仅 `2.6.x` 放宽为 `>=2.6.7` 的 `2.x`；低于基线、跨 major 或无法解析时只告警不阻断。

### Fixed

- 修复 clean 评审提交后 reviewer 会话空闲被误记为 `idle-without-review`、桌面「后台 Agent」看板把已完成评审显示为「已停止」的问题；评审完成时会清理 reviewer 的 lifecycle 状态。

### CI

- 每日 `compat.yml` 在前置基线检查（typecheck/test/两个 smoke）成功后，不受 `outdated` 限制，安装最新 `@opencode/cli` 二进制并运行 `test:mock-e2e` 宿主级自动检查；按标题维护 host compatibility issue，并在本次 host-cli 与 host-e2e 均成功时独立关闭已恢复的 host issue。

## 0.3.0 (2026-12-25)

相对 `0.2.0`。需要 OpenCode 2.6.x 与 `@opencode/plugin` `^2.6.7`（运行时 OpenCode 超出 `2.6.x` 只告警不阻止启动）。

### Added

- `TowerMerge` 新增可选 `dryRun: true`：只读预检 merge 门禁，返回 `{ ready, blocks: [{ reason, message }] }`（按门禁顺序返回首个阻塞项，reason 字符串与真实 merge 一致），不执行 `git merge`、不取 git 写租约、不改 mission/review 状态，门禁未过也不抛工具异常（仅非 owner 或 `mode-off` 仍抛错）；只检查 merge 前门禁，不预测 merge 冲突。非 `dryRun` 调用与 `toResult` 拒绝契约不变。
- `TowerSpawn` 新增可选 `model: { providerID, id, variant? }`：单次指定新建 worker session 模型并持久化到 `mission.model` 供后续 spawn 复用；形状非法返回 `invalid-input`（不建快照/worktree/session），工具层 `ctx.model.list()` 预检明确不存在/停用/variant 缺失返回 `model-unavailable`（查询 RPC 异常打 `[tower]` warning 后 fail-open 放行）。`mission.model` 落盘经 `normalizeSessionModel` 兜底脏数据，无清除 API。
- `TowerSpawn` 在生成 `spawnBase` 快照前拦截敏感/大文件：当前存在的 `.env` / `.env.*`（`.env.example` 除外）、`.pem`/`.key`/`.p12`/`.pfx`、`id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519` 或单文件超过 10 MiB（`MAX_SNAPSHOT_FILE_BYTES`，用 `lstat` 判断，不误拦 symlink 与大目标）时拒绝 spawn 并返回 `base-snapshot-sensitive`。预检与 `snapshotBaseWip` 内部共用同一份 dirty 列表并对暂存路径做纵深复核（`BaseSnapshotSensitiveError` 同样映射为 `base-snapshot-sensitive`），消除二次枚举的 TOCTOU 缝隙；已删除（磁盘不存在）的敏感命名文件不误拦。新增可选 `GitPort.snapshotUnsafePaths`（未实现的 stub 跳过预检）。
- `/tower on <base>` 等价于 `/tower <base>`（`/tower` 仍是唯一开启入口且只能由用户开启）；`/tower status` 与 `TowerStatus` 工具输出首行统一为 `Tower: <mode> | base: <base> | owner: <owner>`（`<owner>` 统一为 session ID 或 `none`，不带 active/idle 后缀）。
- 验证脚本：新增零模型额度的 `bun run test:mock-e2e`（本地 OpenAI 兼容 mock + 隔离真 `opencode serve`，覆盖跨 location、server kill/restart 恢复、frontier/单次 model/dryRun/`model-unavailable`/merge/teardown），以及最小真模型 smoke `bun run test:model-smoke`（默认 `deepseek/deepseek-v4-flash`（DeepSeek 官方 API，`DEEPSEEK_API_KEY`），预算（默认约 2 元）与硬超时封顶、失败一次即停不重试，不进入 CI 矩阵）。

### Changed

- `@opencode/plugin`（`^2.6.7`）与 `@opencode/theme`（`2.6.7`）基线升级到 2.6.7，`TESTED_OPENCODE_VERSION` 升至 `2.6.7`。
- `TowerSpawnFrontier` 解耦 `ticketGraph`：普通模式下也可调用，且在所有模式下始终检查 deps（未满足记 `blocked`/`deps-unmerged`）与 active scope 冲突（记 `skipped`/`scope-busy`）。直接 `TowerSpawn` 行为不变（`scope-busy` 仅 ticket-graph 模式，deps 仅 `spawnRequiresDeps`）；`TowerPlanItems apply` 仍要求 ticket-graph 模式（否则 `ticket-graph-off`）。
- merge 后 `advanceAfterMerge` 在普通模式下也计算并返回 `newlyReady` 并通知 owner（scope-busy 仍记入 `skipped`），但实际自动 spawn 收紧为仅 `ticketGraph && autoSpawn` 同时成立时执行；普通模式通知文案明确说明 autoSpawn 仅适用于 ticket-graph。
- 每日 compat 巡检策略：纯 patch 落后只升级跑测试、不开票不评论；跨 minor/major 落后、版本查询失败或测试失败才开/更新对应 issue（已存在时更新 body 而非追加评论）；无需告警时自动关闭 `[compat] OpenCode dependency baseline is outdated` issue。

### Behavior change / 升级注意

- **`base-snapshot-sensitive` 拒绝条件与恢复**：主 checkout 有未提交改动触发 `spawnBase` 快照时，若 dirty 列表含上述敏感命名文件（当前磁盘存在）或 >10 MiB 单文件，`TowerSpawn` 直接拒绝。恢复方式：先把这些改动 `git commit` 或 `git stash`（或让未跟踪文件落盘位置移出 dirty 列表），未跟踪敏感文件也可加入 `.gitignore` 后再 spawn（示例模板请用 `.env.example`）。
- **`TowerSpawnFrontier` 与 `autoSpawn` 边界**：普通模式现在可以调用 `TowerSpawnFrontier`，但调用方需注意它总会拦截未满足 deps 的 mission；普通模式 merge 返回值的 `newlyReady` 现在会如实包含刚解锁的下游任务（即使配了 `autoSpawn: true` 也不会自动拉 worker，只有 `ticketGraph: true` 且 `autoSpawn: true` 才自动 spawn）。
- **单次 `model` 用法与优先级**：`TowerSpawn { missionID, model: { providerID, id, variant? } }`（不支持 `"provider/id"` 字符串简写）。优先级：`本次显式 model` > `mission.model` > `workerModel` > owner 当前模型（> service 内部 `options.model` 兜底，插件未暴露 `model` option）。只作用于初始新建 session；`resume`、`steer`、review 返工、冲突交还复用原 worker 会话不换模型；`TowerSpawnFrontier` 不加 `model` 入参。
- **OpenCode npm 插件缓存**：OpenCode 对未 pin 的 npm 插件缓存（如 `~/.cache/opencode/npm/opencode-tower@latest/...`）不会自动刷新。升级后建议把 `plugins` 写成 `"opencode-tower@0.3.0"`（或删除对应 `@latest` 缓存目录后重启 OpenCode）以加载新版本。

## 0.2.0 (2026-12-21)

相对 npm 上发布的 `0.1.0`（只有 build mission 类型）。需要 OpenCode 2.6.x 与 `@opencode/plugin` `^2.6.6`。

### Added

- 只读 **survey mission**：要求相对 diffBase 零改动，跳过 review 与 `git merge`，合并为 noop。
- **artifact mission**：`TowerComplete` 校验 `keyArtifacts`（scope 内、已提交 diff 中、tip 上是 blob），`TowerMission action:"accept"` 记录绑定到 `completionTip` 的整 tip 验收；merge 不要求 review。
- **spawnBase**：主 checkout 有已跟踪或未跟踪改动时，快照为临时 index 上的 snapshot commit，作为 mission 分支起点；不修改主 checkout、index 或 HEAD。
- **reconcile 自动唤醒**：canonical location 每 60 秒巡检，连续两 tick 确认 gap 后唤醒 owner；provider overload/quota 失败按指数退避；连续 8 次无进展暂停 5 分钟。
- **死亡诊断**：roster 记录 `diedAt`、`deathStatus`、`deathReason`；Tower 主动 interrupt 写 `expectedInterrupt`，不误记死亡。
- **worker transcript 查询**：`TowerMission action:"transcript"`。
- **精简 inbox 与 structured findings**：`TowerSend`、`TowerFinding`、`TowerMission action:"inbox"/"inbox-ack"`；review findings 支持结构化对象。
- **review 历史**：每轮完成的 review 归档到 `.tower/comms/reviews/history/`，reviewer brief 带最近 5 轮。
- **clean-rebase waiver**：Tower 发起的无冲突 rebase 记录 waiver 链，merge 时豁免重审。
- 并发上限 `maxRunning`（默认 4）、按角色配置模型 `workerModel`/`reviewerModel`（支持 `variant`）、OpenCode 版本警告；final review 与本地关票扩展到默认 build 模式（原先仅 ticket-graph 模式）。

### Changed

- `@opencode/plugin` 与 `@opencode/theme` 基线升级到 2.6.6；运行时 OpenCode 超出 2.6.x 只告警。
- 破坏性命令 guard 扩展：拦截 `.tower` 删除、主 checkout 的 `git reset --hard` 与 `git clean -f -x`，解析 `cd`、`git -C`、`--work-tree`，递归解析 `bash -c`/`sh -c`/`eval`/`cmd /c`/`powershell -Command`，tokenize 失败或目标无法解析时保守拦截。
- 合并前置检查与冲突恢复校验加固；`TowerRebase` 冲突 abort 后校验恢复状态，失败返回 `recovery-required`。
- 写操作（merge/rebase/finalize/final review）串行化；git lease 绑定持有它的 session。
- 损坏的 `state.json`、mission、review 文件改名备份并跳过；锁回收处理死进程与 Windows 瞬态打开失败。
- 非 ASCII 标题生成 ASCII-safe 分支 slug。

### Fixed

- `dirtyFiles` 使用 `--untracked-files=all`，未跟踪目录中的文件不再漏判 `base-dirty`。
- `ownerModel` 保留当前模型的 `variant`。
- `session.execution.succeeded` 清除 owner 的 auto-wake backoff。
- 非法 `reviewerTimeoutMs` 选项被忽略并告警。
- 其他 review 修复：权限拆分、状态损坏恢复、transcript/inbox 输入校验、merge 后 branch tip 前进检测。

### CI

- 新增 `ci.yml`（ubuntu-latest 与 windows-latest：typecheck、bun test、TUI smoke、ticket-graph smoke）。
- 新增 `compat.yml` 每日检查 `@opencode/plugin` / `@opencode/theme` 新版。
- 新增 `publish.yml`，由 GitHub Release 触发，使用 npm Trusted Publishing 与 `--provenance`。

## 0.1.0 (2026-11-30)

首个公开版本。build mission 的 plan/spawn/complete/review/merge/rebase/teardown 状态机，可选 ticket-graph 模式、`TowerPlanItems` 与本地 WorkItem importer、只读 TUI 面板、final review 与关票，以及基础门禁。
