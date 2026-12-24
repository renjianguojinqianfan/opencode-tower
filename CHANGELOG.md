# Changelog

本文件记录 `opencode-tower` 的版本变化。日期使用 UTC。

## Unreleased

### Added

- `TowerSpawn` 新增可选 `model: { providerID, id, variant? }`：单次指定新建 worker session 模型并持久化到 `mission.model` 供后续 spawn 复用；形状非法返回 `invalid-input`，工具层 `ctx.model.list()` 预检明确不可用返回 `model-unavailable`（RPC 异常 fail-open）。优先级：显式 `model` > `mission.model` > `workerModel` > owner 当前模型 > `options.model`；`resume`/`steer`/review 返工不换模型。
- `TowerSpawnFrontier` 解耦 `ticketGraph`：普通模式下也可调用，且在所有模式下始终检查 deps 与 active scope 冲突（直接 `TowerSpawn` 的 `scope-busy`/`spawnRequiresDeps` 行为不变）；`TowerPlanItems apply` 仍要求 ticket-graph 模式。
- 新增 `bun run test:mock-e2e`：本地 OpenAI 兼容 mock server + 隔离真 `opencode serve` 的零模型额度 E2E（覆盖跨 location、server kill/restart 恢复、frontier/model/dryRun 与 merge 流程）。
- `TowerMerge` 新增可选 `dryRun: true`：只读预检 merge 门禁，返回 `{ ready, blocks: [{ reason, message }] }`（按门禁顺序返回首个阻塞项，reason 字符串与真实 merge 一致），不执行 `git merge`、不取 git 写租约、不改 mission/review 状态，门禁未过也不抛工具异常；只检查 merge 前门禁，不预测 merge 冲突。非 `dryRun` 调用与 `toResult` 拒绝契约不变。
- `TowerSpawn` 在生成 `spawnBase` 快照前拦截敏感/大文件：命中 `.env` / `.env.*`（`.env.example` 除外）、`.pem`/`.key`/`.p12`/`.pfx`、`id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519` 或单文件超过 10 MiB（`MAX_SNAPSHOT_FILE_BYTES`）时拒绝 spawn 并返回 `base-snapshot-sensitive`，不静默漏掉文件也不写入快照历史；需先 commit/stash 或把未跟踪文件加入 `.gitignore`。新增可选 `GitPort.snapshotUnsafePaths`（未实现的 stub 跳过该检查）。
- `/tower on <base>` 等价于 `/tower <base>`（`/tower` 仍是唯一开启入口且只能由用户开启）；`/tower status` 与 `TowerStatus` 工具输出首行改为 `Tower: <mode> | base: <base> | owner: <owner>`（`<owner>` 统一为 session ID 或 `none`）。

### Changed

- `@opencode/plugin`（`^2.6.7`）与 `@opencode/theme`（`2.6.7`）基线升级到 2.6.7，`TESTED_OPENCODE_VERSION` 升至 `2.6.7`（仍在 `2.6.x` 区间内）。
- merge 后 `advanceAfterMerge` 在普通模式下也计算并返回 `newlyReady` 并通知 owner（scope-busy 仍记入 `skipped`），但实际自动 spawn 收紧为仅 `ticketGraph && autoSpawn` 同时成立时执行；普通模式通知文案明确说明 autoSpawn 仅适用于 ticket-graph。
- 每日 compat 巡检策略：纯 patch 落后只升级跑测试、不开票不评论；跨 minor/major 落后、版本查询失败或测试失败才开/更新对应 issue；无需告警时自动关闭已恢复的 `[compat] OpenCode dependency baseline is outdated` issue。

### Fixed

- 快照前检查与快照执行共用同一份 dirty 列表并做纵深校验：`snapshotBaseWip` 内部对即将暂存的 `dirty.paths` 再跑 `findSnapshotUnsafePaths`，命中抛 `BaseSnapshotSensitiveError`（`spawnMission` 捕获后同样映射为 `base-snapshot-sensitive`），消除预检与 `git add` 之间二次枚举 dirty 列表的 TOCTOU 缝隙。
- 已删除（磁盘上不存在）的敏感命名文件不再误拦 spawn；大小检查改用 `lstat`，避免 symlink 指向大文件时被误拒。
- `README.md` 补全 `TowerMerge dryRun` 在 `mode-off` 下仍抛错的例外说明；`/tower status` 首行 `<owner>` 去掉 active/idle 后缀，与 `TowerStatus` 完全一致。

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
