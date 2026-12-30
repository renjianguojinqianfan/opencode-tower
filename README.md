# opencode-tower

Tower 是 [OpenCode](https://opencode.ai) V2 的多 agent 协作模式：主控 session 把目标拆成多个 mission，worker 在独立 git worktree 中执行，独立 reviewer 审查后，Tower 通过门禁把分支合并回本地 base。

本仓库是 Tower 的独立插件实现。当前支持 **build mission**、只读 **survey mission** 与 **artifact mission**（交付物 + 整 tip 验收）。

## 现在能做什么

- `/tower on` 把当前 session 设为该 workspace 的 Tower 主控。
- `TowerPlan` 把目标拆成 mission：`id`/`title`/`scope` 必填，`kind` 可选 `"build"`（默认）、`"survey"`（只读调研）或 `"artifact"`（交付物 + 整 tip 验收），`deps`/`tasks`/`context` 可选；scope 支持文件、目录和 glob，重叠 scope 自动加 merge dep。
- 可选的 ticket-graph 模式直接接收中性 `WorkItem` 图（`id/title/kind?/deps/acceptance/scope/context`），先全量预览，再原子落成 mission；默认关闭。
- `TowerSpawnFrontier` 在任意模式下都只启动依赖已满足且没有 active scope 冲突的 planned mission（始终检查 deps 与 active scope 冲突）；`TowerStatus` 与 TUI 显示 frontier、blocked reason 和 wave。
- `TowerSpawn` 为每个 mission 创建 worktree + branch，并在其中启动 worker session；可选 `model: { providerID, id, variant? }` 为本次新建 worker session 指定模型（优先级与预检见下文模型说明）；ticket-graph 模式下，scope 与 active mission 重叠时拒绝为 `scope-busy`；并发 active mission 达到 `maxRunning` 上限（默认 4）时拒绝为 `max-running`。
- `TowerSpawn` 在创建 worktree 前检查主 checkout 的未提交改动：有 unmerged 路径返回 `base-unmerged`；有 dirty 条目但主 checkout 不在记录的 base 上（含 detached HEAD）返回 `base-mismatch`；否则把 dirty 改动（忽略路径段含 `.tower` 的条目和 gitignored 文件）用临时 index 快照成 `spawnBase` commit（不改主 checkout/index/HEAD）。快照前会拦截敏感/大文件：文件名命中 `.env` 或 `.env.*`（`.env.example` 除外）、`.pem`/`.key`/`.p12`/`.pfx` 后缀、`id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519`，或单文件大小超过 10 MiB（`MAX_SNAPSHOT_FILE_BYTES`）时拒绝 spawn 并返回 `base-snapshot-sensitive`，既不写进快照也不静默漏掉（提示先 commit/stash 或把未跟踪文件加入 `.gitignore`）。mission 分支以该 snapshot commit 为起点并持久化 `spawnBase`，worker brief 会说明它是基础提交、不可 revert/amend/认领。build mission 必须在该 snapshot 之上再提交（只有 snapshot commit 不算完成）；survey 零改动、artifact complete 的 keyArtifacts diff 校验、merge 的 out-of-scope 都相对 `spawnBase`，`base-dirty` 碰撞仍按 `baseTip..missionTip` 实际会触碰的文件（含 snapshot 带入的改动）判断；rebase 后若 `spawnBase` 不再是祖先则自动回退到 base diff。
- worker 完成后调用 `TowerComplete`；build mission 要求有提交（仅 snapshot commit 不算），survey mission 只读、要求相对 diffBase（base 或 spawnBase snapshot）零改动（跳过 `no-commits`，有改动返回 `read-only-survey`）。artifact mission 必须传非空 `keyArtifacts: string[]`（仓库内相对路径，拒绝绝对路径/盘符/`..`，自动规范化去重；每项必须在 scope 内、出现在 `diffBase..branchTip` 的已提交 diff 中，且在该 branch tip 上是 blob；worktree HEAD 必须等于 branch tip；缺失返回 `missing-artifacts`，任一校验失败返回 `invalid-artifacts`，HEAD 不一致返回 `tip-moved`），`TowerComplete` 记录 `keyArtifacts`、`completionTip`（branch tip）和含 Key artifacts 列表 / `Completion tip` / 整 tip 验收说明的 `completionReport`。build mission 再由 Tower 启动一个只读 reviewer session，审查指定 tip。
- `TowerMerge` 对 build mission 按顺序检查：mission 状态、tasks/blockers、worker 是否仍在跑、依赖、branch 归属、base 是否落后、review（必须 clean 且 merge 已批准、tip 匹配）、scope（相对 `spawnBase`/base 的 mission 自身 diff），以及主 checkout 中会被覆盖的未提交改动（按 `baseTip..missionTip` 实际触碰文件判断，包含 snapshot 带入的改动）；合并前拒绝进行中的 merge（`repo-busy`），按评估时固定的 completion tip 执行 `git merge --no-ff`：非冲突失败返回 `merge-failed` 且不标 blocked/handoff，冲突 abort 后校验 HEAD/merge 状态/dirty 文件（校验失败返回 `recovery-required`），合并后校验失败或分支前进返回 `recovery-required`/`tip-moved` 而不误标 `merged`。artifact mission 在 stale-base 之后不查 review / waiver 链（独立 reviewer 只是 advisory），改为检查 tip 绑定的验收：无 `acceptance` 返回 `no-acceptance`，`missionTip !== completionTip` 返回 `tip-moved`，`acceptance.acceptanceTip !== completionTip` 返回 `completion-tip-mismatch`；通过后同样走 scope / base-dirty / `git merge --no-ff` 门禁。survey mission 不需要 review，不调用 `git merge`、不检查 stale-base/out-of-scope/base-dirty，校验零改动后直接标 `merged`（日志 `noop: true`，`mergedTip` 记当时的 base tip）。给 `TowerMerge` 传 `dryRun: true` 可做只读预检：按同一顺序跑上述 merge 前门禁，返回 `{ ready, blocks: [{ reason, message }] }`（`blocks` 为空表示就绪；未就绪时只含首个阻塞项，`reason` 与真实 merge 完全相同），不执行 merge、不取 git 写租约、不改 mission/review 状态，门禁未过也不会抛工具异常（非 owner 或 Tower 未开启 `mode-off` 时工具层照常抛错）；预检不执行 `git merge`，因此不能预测 merge 冲突。正常 `TowerMerge` 的拒绝与工具异常契约不变。
- `TowerRebase` 处理 build / artifact mission 的 stale base；冲突时 abort 并校验 HEAD、branch、工作区状态与 rebase 状态都已恢复，校验失败返回 `recovery-required` 并写 `rebase-recovery-required` 日志而不改 mission 状态，校验通过则把 mission 标为 `blocked`，交还 worker 解决；survey mission 拒绝（`not-rebasable`）。build 无冲突 rebase 记录 `rebaseWaivers` 链（旧 tip → 新 tip）、更新 `completionTip` 并保留旧 clean review；`TowerMerge` 沿 waiver 链豁免重审（日志 `review_waived:"yes"`），但 worker 在 rebase 后新提交、手工改 branch tip 或冲突解决后仍需重审（`tip-moved`）。artifact 无冲突 rebase 更新 `completionTip` 并清除旧 `acceptance`（不记录 build waiver 语义，需对新 tip 重新 accept）。
- `/tower teardown`（对应 `TowerTeardown`）删除可移除的 worktree；branch 和 `.tower/comms` 保留。
- `TowerMission action:"resume"` 可在 worker 卡住或 server 重启后恢复原 session，不重复派发；`action:"transcript"` 返回 worker 会话的截断 transcript（最多 40 行、每行 500 字符、总长 12000 字符）；`action:"inbox"` 列出 controller inbox 与 unread 数（返回最近最多 50 条消息，`total`/`unread` 仍为全量计数），`action:"inbox-ack"`（带 `messageID`）标记已读；`action:"accept"`（带 `acceptanceTip` 与可选 `summary`）为 artifact mission 记录绑定到 `completionTip` 的整 tip 验收（校验 branch tip 未移动且 `acceptanceTip === completionTip`）。
- `TowerReview` / `TowerFinalReview` 的 findings 支持旧字符串或结构化对象 `{ type: "bug"|"improve"|"vuln"|"idea", title, severity?, summary?, location?, details?, suggestedFix? }`；非法 finding 返回 `invalid-findings`，各文本字段上限 4000 字符（超长 `invalid-findings`）。结构化 finding 在 reviewer brief、worker hold steer 和报告中原样保留/格式化展示；每轮完成的 review 归档到 `.tower/comms/reviews/history/<missionID>-r<round>.json`，下一轮 reviewer brief 带最近最多 5 轮历史；非法 findings 元素或 round 与文件名不一致的历史文件会备份并跳过，归档失败只记 `review-archive-failed` 日志、不让已提交 review 失败。
- active roster 中的 tower/worker/reviewer（含 final reviewer）可通过共享工具 `TowerSend` 发 inbox 消息（`.tower/comms/inbox/*.json`，subject 上限 200 字符、body 上限 4000 字符，超长返回 `invalid-input`；写 `inbox-sent` 日志并 best-effort 通知 owner，通知正文截断到 500 字符并加 `…`），通过 `TowerFinding` 记录结构化 finding（`.tower/comms/findings/*.json`，写 `finding-recorded` 日志，不写 inbox、不通知，文本字段上限 4000 字符）；`/tower status` 在存在未读消息时输出 `inbox: N unread` 与 `inboxUnread`。
- 会话 `failed` / `interrupted` 会在 roster 上记录 `diedAt` / `deathStatus` / `deathReason`（原因截断到 500 字符），包括 blocked/paused mission 的 worker；Tower 主动发起的 interrupt（pause/abandon/retry-review/resume）会先写 `expectedInterrupt` 标记，对应的 interrupted 事件只清标记、不记死亡。`/tower status` 对 roster 中带 `diedAt` 且 mission 仍非终态（merged/abandoned 之外，mission 缺失也计入）的 worker/reviewer 输出 `death warning:` 行。重新 spawn/resume/steer 会清除死亡标记，spawn 重派发 blocked/paused mission 时也会清理旧 owner 的死亡与 lifecycle 残留；review 完成会清除 reviewer 的 lifecycle/死亡标记（保留未消费的 `expectedInterrupt`）。
- canonical location 上的插件实例默认每 60s 运行一次只读 reconcile 巡检：当 owner 空闲且发现 worker 未 complete 就结束、reviewer 未 review 就结束或 roster 中带 `diedAt` 且 mission 仍非终态的条目时，两 tick 确认后自动唤醒 owner（`TowerMission resume/retry-review/steer` 恢复，不代 ack）。连续 8 次无进展自动暂停 5 分钟；provider overload/quota 失败按指数退避（60s→15min / 15min→2h，支持 retry-after）；backoff/暂停跳过不会吞掉仍存在的 gap，到期后仍会唤醒一次。

所有操作都在本地完成：不 push 远程，不依赖托管服务。

## 适合什么任务

适合：

- 能拆成多个相对独立、验证方式明确的代码任务，例如多个 feature、多个独立 bug fix、多个模块重构。
- 每个任务可以写清 scope，并且有对应测试。
- 希望每个分支都经过独立 review 再合并。
- 任务需要并行推进，或需求还会变、需要频繁调整方向。

不适合：

- 一个小文件的小改动；Tower 的规划、review、merge 开销不划算。
- 多个任务必须改同一批文件；scope 重叠会自动加 merge dep，最终接近串行。
- 需要频繁人工审批、密钥、生产操作或安全敏感变更。
- 需要 worker 反复提问；worker/reviewer 被禁止使用 `question`。
- 需要无人值守自动验收；artifact mission 的验收由 controller 显式调用 `TowerMission action:"accept"` 记录，不是模型自动判断。

## 环境要求与兼容性

- 最低支持基线为 OpenCode `>=2.6.7` 的 `2.x`；`@opencode/plugin` 类型与 `@opencode/theme` 仍按 2.6.7。
- `package.json` 的 `@opencode/plugin` 依赖是 `^2.6.7`，允许后续 2.x。低于 2.6.7、非 2.x（如 3.x）或无法解析的运行时版本只告警，不阻止启动；跨 major 升级后需重跑 typecheck / tests / E2E 再声明兼容。
- `bun.lock` 只固定本仓库 `bun install` 的精确解析（当前 2.6.7），用于本地/CI 复现；它不是使用方的版本限制，也不代表插件只能跑 2.6.7。
- 当前已在真实 OpenCode 2.6.7（基线）与 2.7.0 上跑过验证（2.7.0 实跑了 `test:mock-e2e` 与命令/工具冒烟）；`compat.yml` 每日还会在前置基线检查成功后安装 npm latest OpenCode CLI 并自动跑 `test:mock-e2e`。
- 需要 Git 在 `PATH` 上。
- 目标目录必须是 git 仓库，且当前 checkout 在本地 base branch 上。`/tower <base>` 或 `/tower on <base>` 要求 base 已是本地 branch；当前不会自动 `git init` 或创建缺失 branch。
- Windows 路径含空格、反斜杠、CRLF 已覆盖。

## 安装与加载

本包的 npm 包名是 `opencode-tower`。在 OpenCode 的 `opencode.json(c)` 中加入：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-tower"]
}
```

需要固定版本时写成 `"opencode-tower@0.4.0"`（OpenCode 对未 pin 的 npm 插件缓存不自动刷新，升级到新版建议 pin 版本或清理 `~/.cache/opencode/npm/` 下对应缓存目录后重启）。一个 `plugins` 条目会同时加载 server part、TUI part，并向桌面端提供 GUI part：server part 注册 `/tower` 命令和 `Tower*` 工具；TUI part 由终端 UI 从同一个包的 `./tui` 加载；GUI part 提供桌面端只读后台子 Agent 看板。

把配置放在**全局** `opencode.json(c)`，或者把项目级配置提交到仓库：worker 在 worktree 中是独立 location，只在主 checkout 的项目配置里声明插件，worker 可能看不到 `Tower*` 工具。桌面端加载 server part 与 GUI part（只读后台子 Agent 面板），不加载 TUI 面板；`/tower` 命令和工具仍可用。

### 本地开发

从源码开发时，可以直接指向本地目录：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["E:/path/to/opencode-tower"]
}
```

本地路径方式不会安装 npm 包，适合修改源码后立即 `/reload`。

## 使用方式

```text
/tower              查看当前状态（等价于 /tower status）
/tower on           开启 Tower 模式
/tower on <branch>  指定本地 base branch 开启（等价于 /tower <branch>）
/tower status       查看 mode、base、owner、missions
/tower <branch>     指定本地 base branch 开启
/tower teardown     清理可移除的 worktree（branch 和状态保留）
/tower off          退出 Tower 模式
```

`/tower status` 和 `TowerStatus` 工具输出的首行都是 `Tower: <mode> | base: <base> | owner: <owner>`，其中 `<owner>` 统一为 owner session ID 或 `none`（owner 的 `active`/`idle` 状态在 JSON 块的 `ownerActive` 字段），桌面 GUI 里可直接从首行确认 mode 是否已开启；开启入口仍只有 `/tower` 命令且只能由用户执行。

`/tower on` 只开启模式，不会发送任务。开启后像平常一样对主控说要做什么，例如：

```text
把这个目标拆成 2-3 个 build mission 并跑完：
目标：...
验收：...
范围：只允许改 src/ 和对应的 test/。

每个 mission 完成后请求独立 review；
review clean 才 merge；遇到 stale-base 先 rebase。
```

主控会调用 `TowerPlan` 和 `TowerSpawn`。worker 只负责在 scope 内实现、测试、提交并调用 `TowerComplete`；build mission 的 reviewer 只读，通过 `TowerReview` 返回 `clean`、`hold` 或 `fix-then-merge`；只有 clean、`merge` 已批准且 tip 匹配时才允许合并。survey mission 的 worker 只读调研并在零改动分支上调用 `TowerComplete`，`TowerMerge` 直接 noop 标记 merged，不需要 review。artifact mission 的 worker 提交交付物并在 `TowerComplete` 带 `keyArtifacts`，主控通过 `TowerMission action:"accept"` 将 `acceptanceTip` 绑定到 `completionTip` 验收整个 tip；`TowerMerge` 不要求 review（独立 review 仅 advisory），但无验收、tip 移动或验收 tip 不匹配都会被拒绝。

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
  "items": [
    {
      "id": "alpha",
      "title": "Alpha feature",
      "deps": [],
      "acceptance": ["alpha works"],
      "scope": ["src/alpha.ts"],
      "context": "optional context"
    }
  ]
}
```

先用 `TowerPlanItems { items }` 做全量校验和纯预览（不写状态，也不枚举 mission 或检查 git branch），再用 `{ items, apply: true }` 原子落成 mission，随后调用 `TowerSpawnFrontier`。缺 scope、未知依赖、重复 ID 或环都会整体拒绝；Tower 不推断 scope。可选本地 JSON/markdown importer 支持目录加 `pattern` 导入、跨文件 deps 和逐项来源映射；`to-tickets` 的 `#`/`##`、`**Blocked by:**`、`**Status:**` 与 `- [ ]` 格式可直接读取，但票文件没有 scope，必须在 `TowerPlanItems` 输入中显式传 `scopeMap`。它不依赖 skill 或 tracker 配置，配置与格式见 [docs/work-item-importer.md](docs/work-item-importer.md)。

兼容性上，原有 build 模式的 deps 默认只 gate `TowerMerge`；`spawnRequiresDeps: true` 才让 deps gate 直接 `TowerSpawn`，ticket-graph 模式默认打开它；`TowerSpawnFrontier` 不受 `spawnRequiresDeps` 或 `ticketGraph` 开关限制，始终要求 deps 满足（merged 或 abandoned）且 scope 不与 active mission 冲突。`autoSpawn` 默认 false，且只在 `ticketGraph: true` 时生效：merge 后 `advanceAfterMerge` 在所有模式下都会计算并返回 `newlyReady`、记录 scope-busy 跳过项并通知 owner，但实际自动 spawn 只在 `ticketGraph && autoSpawn` 同时成立时发生（普通模式通知文案会明确说明 autoSpawn 仅适用于 ticket-graph）。`TowerPlanItems { apply: true }` 仍要求 ticket-graph 模式（否则返回 `ticket-graph-off`）。`workItemPattern` 可作为目录导入的默认 pattern；`reviewerTimeoutMs` 控制 review retry 超时，默认 `300000`ms，必须是有限正数，非法值忽略并打印 `[tower]` warning。`reconcile` 默认 true（设为 false 关闭自动唤醒巡检）；`reconcileIntervalMs` 默认 `60000`，最小按 `1000`ms 保护。`maxRunning` 限制同时处于 `active` 的 mission 数量（默认 `4`，必须是正整数；非法值忽略并打印 `[tower]` warning）：`TowerSpawn` 超限返回 `max-running`，`TowerSpawnFrontier` 和 `autoSpawn` 把剩余 ready mission 记入 `skipped`（reason `max-running`）；spawn 决策按 service 串行化并在写 active 的事务内复核上限，失败时清理已创建的 worktree/session；`paused`/`blocked`/`completed`/`merged`/`abandoned` 不占名额。

插件 options 还支持按角色指定模型（`variant` 可选）：

```jsonc
{
  "plugins": [
    {
      "package": "opencode-tower",
      "options": {
        "workerModel": { "providerID": "opencode-go", "id": "deepseek-v4.1-flash", "variant": "high" },
        "reviewerModel": { "providerID": "opencode-go", "id": "deepseek-v4.1-flash" }
      }
    }
  ]
}
```

`workerModel` 用于 worker spawn；`reviewerModel` 同时用于普通 reviewer 与 final reviewer。配置后分别优先于 owner 传入的模型；省略 `workerModel` 时 worker 继承 Tower 当前模型，省略 `reviewerModel` 时 reviewer 继承 Tower 当前模型。对象形状非法、`providerID`/`id` 为空字符串或 `variant` 非字符串时该选项会被忽略并打印 `[tower]` warning；`providerID`/`id`/`variant` 都会 trim，纯空白 `variant` 视为未提供；`agent` 仍固定为 `general`。

单次 spawn 模型覆盖用 `TowerSpawn { missionID, model }`（只支持对象 `{ providerID, id, variant? }`，不支持 `"provider/id"` 字符串简写）：

- 新建 worker session 的模型优先级：`本次显式 model` > `mission.model`（上次显式 model 持久化值）> `workerModel` > owner 当前模型 > service 层内部 `options.model` 兜底（插件配置未暴露 `model` 选项）。显式传入的合法 `model` 会在 spawn 成功事务里写入 `mission.model`；未传时保留原值，不提供清除 API。脏数据 `mission.model` 会被忽略并回退到后续优先级。
- 校验两层：形状非法在 service 入口返回 `invalid-input`（工具层 `toResult` 抛错，不建快照/worktree/session）；形状合法且由 `TowerSpawn` 显式传入时，工具层在确认 `requireTowerOwner` 之后调用 `ctx.model.list()` 预检 provider/model 存在、`enabled !== false` 且指定 `variant` 在模型 `variants` 内（同时匹配 `m.id` 或 `m.modelID`），明确不存在/停用/variant 缺失返回 `model-unavailable`（同样经 `toResult` 抛错），零资源副作用；`ctx.model.list()` 查询本身抛异常时 fail-open 放行并打 `[tower]` warning。复用 `mission.model`/`workerModel` 不重复做目录预检。
- 该模型只作用于 `session.create` 新建会话；`resume`、`steer`、review 返工与冲突交还都复用原 worker 会话发 prompt，不换模型。模型参数不写进 worker brief 正文；`TowerSpawnFrontier` 与 `autoSpawn` 不加 `model` 工具入参。

最终集成审查在所有模式下可用，不依赖 `ticketGraph` 开关：所有 mission 进入 `merged` / `abandoned` 终态后，调用 `TowerFinalize { target: "目标分支" }`。这里的 base 是集成分支；Tower 会要求集成 checkout 干净、在记录的 base 上且 HEAD 与 base tip 一致，target 分支存在且其 tip 是 base tip 的祖先。fresh 只读 reviewer 通过专用 `TowerFinalReview` 工具提交 `clean` / `hold`，`TowerStatus` 持久化并显示 `finalReview`、findings 与关票状态。

`clean` 只会关闭来自 ticket 的已 merge mission（带 `ticketID`/`source`/`ticketSource` 的 mission，例如 ticket-graph/WorkItem 或 importer 来源）；普通 build mission 不会被伪造为 `closed` 或假 `ticketID`，在报告 `tickets` 中以 `{ missionID, status: "retained" }` 列出。Abandoned 票保留为 `retained`，并返回含 merged/abandoned、findings、各 ticket 结果和最终审查结果的报告。默认在 ticket-backed mission 文件写 `ticketStatus:"closed"`；若票来自项目内 markdown 文件，还会按 id 原子写回 `#`/`##` 票 section 的 `Status:` 或 `**Status:**`，保留原标题级别、字段格式和 CRLF/LF。JSON 来源在 V1 只关闭 mission 元数据。需要接本地 ticket 系统时，向 `createMissionService` 注入 `TicketCloseAdapter`，并遵守确定性 `idempotencyKey`。重复 finalize 不重复 reviewer，并容忍上一次关票写入的 ticket 文件改动；`hold` 不关票；adapter 中途失败时保留 clean verdict，重试只补关未关闭的 ticket。完整语义见 [docs/ticket-graph.md](docs/ticket-graph.md)。

worker 卡住时：

```text
TowerMission { missionID: "t1", action: "resume" }
```

`resume` 接受 `active` / `blocked` / `paused` mission，worker 仍在运行时会被拒绝。worker 会话失败或中断后，可以用 `TowerMission { missionID: "t1", action: "transcript" }` 查看截断后的 transcript，再决定 `resume` 或 `steer`；`/tower status` 的 `death warning:` 行会提示带死亡记录且 mission 仍非终态的 worker/reviewer（含 blocked/paused mission 的 worker）。

## TUI 面板

TUI part 提供状态面板：

- 打开方式：`Ctrl+P` 打开命令面板，搜索 **Toggle Tower status**。面板命令也在 keymap 里绑定了 `Ctrl+Shift+T`，但 Windows Terminal 默认用这个快捷键新建标签，按键可能到不了 OpenCode；优先用 `Ctrl+P`。
- 面板显示 mode、base、owner、roster 统计、mission 状态、frontier、ticket deps、ready/blocked reason、wave、review 轮次和 blockers。
- `state.json` 缺失或损坏但 `missions/` 有文件时，面板显示 `state recovered (missing|corrupt)` 的只读恢复快照（mode off、base 未知）；形状不合法的 mission/review 条目会被跳过，不会让面板崩溃。
- prompt footer 显示 `merged / ready / active / blocked / next wave` 摘要。
- 面板只读，不会停止或接管 agent；数据从项目 canonical 目录的 `.tower/comms` 读取，每 1.5 秒刷新。

这个面板只属于终端 UI；桌面端使用下方独立的只读 GUI 看板，两者都可通过 `/tower` 命令和工具使用 Tower。

## Desktop 后台子 Agent 看板（只读）

桌面端 GUI part 显示「后台 Agent」面板：

- 标题栏分开计数：`N 运行中 · M 已完成`；卡片网格按面板宽度自适应为 1/2/3 列。
- 每张卡片显示稳定序号 `01`、紧凑标题（worker `M1 · 任务标题`、reviewer `M1 review r1: 分支`、终审 `final review: 目标`，缺字段时合理回退）、`模型显示名 · 档位`（显示名来自宿主模型目录 `Models.Get`，查不到回退 model id；`default` 或空档位不显示）、状态图标与文案（运行中/完成/失败/已停止）及耗时。
- 数据来自 canonical `.tower/comms` 的 `roster`（只取 `worker`/`reviewer`，不含 owner）并结合 `ctx.session.get`。`roster` 的 `released` 不等于完成：idle 未交付、pause、abandon、中断归为「已停止」并在 tooltip 写明原因；意外死亡/执行失败为「失败」。会话已删除或查询失败时保守显示为未在运行。
- 卡片 `run` 状态按 `roster active` 且 `time.busy > idle` 展示，只用于 GUI，不参与 Tower 的 `loadedAt` 判活与救援规则。运行中耗时按最近一次执行开始时间计算，文字本地每秒刷新，不额外打 RPC。
- 面板纯只读：server 只注册 `snapshot` 一个只读方法，异常返回声明的 `snapshot_failed`，没有写 RPC 或停止按钮。点卡片通过宿主 `Tabs.Open` 打开/聚焦该子 Agent 会话标签页查看完整对话。
- 右上角「刷新」可手动重拉；监听 `session.` 事件后防抖自动刷新，并有 15 秒低频兜底轮询和断线重连拉取。首次请求只在面板提供非空 `props.directory` 后发起；拿到快照后固定使用快照中的 `canonical` 目录请求，确保 `.tower` 数据始终读 canonical。active 面板切换到另一个项目时会清空旧快照与 canonical，并用新目录重新拉取。

双端一次安装时，把插件写进 `opencode.json(c)` 的 `plugins`（全局或项目配置），不要写进 `cli.json`：`cli.json` 的 `plugins` 只给纯 TUI/CLI-only 插件；混合包里的 `./tui` 由 CLI 自动跟随 server 加载。本地目录示例：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./"]
}
```

相对路径 `./` 相对声明它的配置文件所在目录解析；路径必须指向含 `package.json` 的目录，而不是单文件。

`gui/plugin.toml` 使用 `contract = "1.22"`，`capabilities` 仅为 `["server-rpc"]`。桌面首次加载会弹出启用确认并列出申请的 `server-rpc` 权限，按文件 SHA-256 记忆授权；修改文件后或关闭开关再打开会重新询问。`Settings > Extensions > Plugins` 的开关只关闭桌面 UI，后台 server 与 mission 继续运行；只有在 `opencode.json(c)` 的 `plugins` 中写 `"-tower"` 才按插件 id 关闭整个插件。修改本地文件后，普通桌面版需在 `Settings > Extensions > Plugins` 点 `Reload` 重新加载；开发可用 `opencode-desktop` 的 `--plugin-dir`/`--plugin-hot`，它们是 `opencode-desktop` 参数而非 `opencode` CLI 参数，且桌面已运行时第二个带 `--plugin-dir` 的启动会受单实例转发而不生效。

GUI 从 app 自己 server 的全局或 active 本地项目配置拉取。远程 server，或未选择 app 自己 server 时，`Settings > Extensions > Plugins` 可能不列出或加载本地包 GUI。

## 状态与安全边界

Tower 的协议状态在项目根目录的 `.tower/comms/`：

- `state.json`：mode、base、owner、roster。
- `missions/*.json`：mission 状态机。
- `reviews/*.json`：当前 review 状态和 findings（字符串或结构化对象）。
- `reviews/history/<missionID>-r<round>.json`：每轮已完成 review 的历史归档。
- `inbox/*.json`：`TowerSend` 写入的 inbox 消息（含 `read` 标记）。
- `findings/*.json`：`TowerFinding` 写入的结构化 finding 记录。

把 `.tower/` 加入 `.gitignore`。不要手改这些文件：写入有锁和原子 rename，merge 门禁把 mission、review tip、branch tip 绑定在一起。

额外边界：

- 一个 workspace 只能有一个 Tower owner；只能由用户通过 `/tower on` 开启，agent 不能自行进入。
- worker/reviewer session 通过 session 级 `deny` 限制 controller 工具；工具内部还会再次校验 owner。`TowerSend` / `TowerFinding` 是共享工具，active roster 的 tower/worker/reviewer（含 final reviewer）都可用，service 层再次校验 roster。
- mission reviewer 只能使用 `TowerReview`（deny `TowerFinalReview`）；final reviewer 只能使用 `TowerFinalReview`（deny `TowerReview`）；两者都 deny `edit`（edit 工具不可用）和 controller/worker 工具，但保留 `TowerSend` / `TowerFinding`；shell 仍可执行命令（guards 拦截 merge/rebase，并在 Tower 开启时 best-effort 拦截删除 `.tower`、按 `cd`/`git -C`/`--work-tree` 解析后的主 checkout `git reset --hard` 与 `git clean -f -x`；`bash -c`/`sh -c`/`eval`/`cmd /c`/`powershell -Command` 会递归解析，解析失败的明显破坏性命令保守拦截），worktree 不是安全边界。
- worktree 只隔离写入，不是安全沙箱。
- `spawnBase` 快照会把主 checkout 的未提交改动（修改和未跟踪文件，排除 `.tower` 与 gitignored 文件）提交进 mission 分支历史；只要 dirty 列表中存在敏感命名文件或 >10 MiB 的大文件，spawn 就直接拒绝（`base-snapshot-sensitive`），既不写入也不静默漏掉（`snapshotBaseWip` 在暂存同一份 dirty 列表前会再校验一次；磁盘上已删除的文件只记录删除，不视为敏感/大文件；symlink 按链接自身大小判断，不取目标文件大小）。未命中这些规则的普通临时文件、非标准命名的配置仍可能进入快照并随分支合并回 base；快照 commit 会留在分支历史里。快照不改动主 checkout 的 index、工作区或 HEAD；unmerged 路径、dirty 且 detached HEAD、dirty 且不在 base 上都会被拒绝（`base-unmerged` / `base-mismatch`）。rebase 后若 `spawnBase` 不再是祖先，后续 diff 回退到 base，snapshot 文件会重新出现在 base→tip 的 diff 中。
- `TowerMerge` 要求主 checkout 在记录的 base 上，并拒绝覆盖未提交的 base 文件。
- reviewer 的 `edit` 工具被禁用；worker 不能 merge/rebase，除非正在处理 Tower 交还的冲突。
- merge、rebase、finalize 与 final review 写操作在插件实例内串行执行；git lease 绑定持有它的 session，其他 session 不会因 lease 生效而放行手工 `git merge/rebase`。
- 只做本地合并，不 push 远程，不提供远端 PR 流程。

## 开发与验证（源码仓库）

```bash
bun install
bun run typecheck
bun test
bun run test:tui-smoke
bun run test:ticket-graph-smoke
bun run test:mock-e2e            # 零模型额度：本地 mock 模型 + 隔离真 opencode serve E2E
# bun run test:model-smoke       # 真模型最小 smoke（消耗模型额度，发布闸门用，默认需 DEEPSEEK_API_KEY）
```

`bun run typecheck` 会依次运行根 `tsc --noEmit`、`tsc -p gui/tsconfig.json` 和 `scripts/check-agents.mjs`，检查 server/GUI 类型以及 `AGENTS.md` 行数、字节预算与易变计数。测试数量以实际 `bun test` 输出为准。`test:ticket-graph-smoke` 使用真实 OpenTUI renderer 验证 frontier/reason/wave/review、canonical checkout 与 missing-state；`test:mock-e2e` 用本地 OpenAI 兼容假模型接真实隔离 `opencode serve`，零模型额度覆盖跨 location、`TowerSpawn model`/`TowerSpawnFrontier`、server kill/restart 恢复、`TowerMerge dryRun` 与 merge/teardown。模型驱动的 T1–T4、权限负向、packed 安装、restart 恢复、ticket-graph E2E 和最小真模型 smoke（`test:model-smoke`）脚本在源码仓库的 `scripts/e2e/`，使用说明见该目录的 `README.md`。ticket-graph E2E 于 2026-12-21 在 0.2.0 发布前重跑通过：primary 4 个 mission（含 stale-base rebase/re-review/merge）和 markdown importer 场景均完成 final review、关票与 teardown，evidence 在 `.spike/ticket-graph-e2e/evidence.json`。

## 发布（维护者）

发布由 GitHub Release 触发 `.github/workflows/publish.yml`：

1. 更新 `package.json` 的 `version`，提交并推送 `main`。
2. 创建并推送 tag：`git tag -a v0.3.0 -m "v0.3.0" && git push origin v0.3.0`。
3. 在 GitHub 用该 tag 创建并发布 Release。
4. Actions 会安装依赖、跑 `typecheck` / `bun test` / `test:tui-smoke` / `test:ticket-graph-smoke`、校验 tag 与 `package.json` 版本一致（手动 `workflow_dispatch` 只允许从 `main` 发布），然后执行 `npm publish --provenance`。

npm 侧使用 GitHub Actions Trusted Publishing（OIDC），不需要在仓库保存 `NPM_TOKEN`。工作流文件名是 `publish.yml`；一次性配置在 npm 包的 Settings → Trusted publishing，填入仓库 `renjianguojinqianfan/opencode-tower`。

发布后核验注意：npm 接受上传并输出 `+ opencode-tower@<version>` 后，registry 索引与 CDN 仍有 1 到 2 分钟的异步处理期（日志提示 `may take a few minutes to become available`），这期间查询版本可能仍返回旧版。确认 workflow 全绿且 publish 日志有该版本行后，用 `npm view opencode-tower version --prefer-online` 或直接轮询 `https://registry.npmjs.org/opencode-tower` 的 `dist-tags.latest` 等它变为目标版本；不要因暂未查到就重跑发布（npm 同版本号不可覆盖）。确认版本后可再用 `npm pack opencode-tower@<version>` 下载线上包核对文件清单。

`.github/workflows/compat.yml` 每天定时（也可手动触发）检查 npm 上 `@opencode/plugin` 与 `@opencode/theme` 的最新版：有新版（含纯 patch 落后）时在 CI 工作区升级到 latest 并跑 `typecheck`、`bun test` 和两个 smoke；前置基线检查成功后，不受 `outdated` 限制，安装最新 `@opencode/cli` 到 runner 临时目录，设置 `OPENCODE_EXE` 跑 `test:mock-e2e`。纯 patch 落后只测试不开票，只有版本查询失败、测试失败、最新 host 检查失败或跨 minor/major 落后才创建/更新带 `compat` label 的对应标题 issue（已存在时更新 body 而非每天追加评论）；检查通过且无跨 minor/major 落后时自动关闭 baseline 旧 issue；两个 host issue 由独立 step 在本次 host-cli 与 host-e2e 均成功时关闭，不受 `cross_minor` 或 `Report compat issue` 步骤成败影响；前置基线检查失败时 host 步骤不会运行，host issue 保持 open。运行时若 OpenCode 低于 `>=2.6.7` 的 2.x 基线、跨 major 或版本无法识别，插件启动只打一条 `[tower]` 警告（不阻止启动），`/tower status` 也会显示 `warning:` 行。

## 已知边界

- artifact mission：`kind: "artifact"`，`TowerComplete` 必须带非空 `keyArtifacts`（仓库内相对路径，拒绝绝对路径/盘符/`..`，规范化去重；每项需在 scope 内、在 `diffBase..branchTip` diff 中且 tip 上是 blob；缺 `GitPort.isBlob` 的 stub 跳过 blob 检查），且 worktree HEAD 必须等于 branch tip；`TowerMission action:"accept"` 将 `acceptance.acceptanceTip` 绑定到 `completionTip`，验收覆盖整个 tip。branch tip 移动或 `TowerRebase`（清除旧 acceptance）后必须重新 accept；merge 不查 review / waiver 链，独立 review 仅 advisory。
- `spawnBase` WIP 快照的 snapshot commit 会留在 mission 分支历史并随 merge 进入 base；`.tower`、gitignored 文件、敏感命名文件（`.env` / 非 example 的 `.env.*`、`.pem`/`.key`/`.p12`/`.pfx`、`id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519`）与 >10 MiB 文件不会进入快照（存在这类 dirty 文件时拒绝 spawn，返回 `base-snapshot-sensitive`）；unmerged、dirty + detached HEAD、dirty + 非 base 会被拒绝；rebase 后 `spawnBase` 不再是祖先时自动回退 base diff（snapshot 文件会重新计入 mission diff）；reviewer brief 仍按 `mission.base..tip` 展示 diff（包含 snapshot commit）。
- survey mission 只读、要求相对 diffBase（base 或 spawnBase snapshot）零改动且 worktree HEAD 与 branch tip 一致，`TowerMerge` 为 noop（`mergedTip` 记 base tip）且无需 review；有改动会被 `read-only-survey` 拒绝，tip 不一致返回 `tip-moved`。
- build mission 只有 Tower 发起的无冲突 rebase 才记录 review waiver（可链式 A→B→C 豁免重审）；冲突、worker 手工 rebase、rebase 后新提交或手工改 branch tip 都不会豁免，仍需重新 review。
- worker/reviewer 默认继承 Tower 当前模型；可用插件 options `workerModel`/`reviewerModel` 按角色指定模型（含可选 `variant`），没有 model pool。
- inbox 是精简本地版：`.tower/comms/inbox/*.json` 只支持 active roster 成员（tower/worker/reviewer/final reviewer）经 `TowerSend` 发给 controller，subject/body 分别限制 200/4000 字符，controller 用 `TowerMission action:"inbox"/"inbox-ack"` 读取与确认（inbox 列表最多返回最近 50 条，total/unread 为全量计数）；没有跨 workspace、广播、消息线程或自动唤醒（仅 best-effort `notifyTower`，通知正文截断到 500 字符）。`TowerFinding` 只把结构化 finding 写到 `.tower/comms/findings/*.json` 并写日志（文本字段上限 4000 字符），不写 inbox、不通知、不自动建 mission。review 历史只保留每轮完成的 review，reviewer brief 最多带最近 5 轮。`TowerMission action:"steer"` 仍通过 `delivery:"steer"` 注入当前 worker/reviewer 的下一步执行。
- TUI 面板与 Desktop 后台子 Agent 看板均只读；桌面 GUI 没有写操作或停止按钮。
- 并发上限按 active mission 数计算，默认 `maxRunning: 4`，可按插件 options 调整；没有 worker model pool 或跨 workspace 限流。
- 重启后不会自动恢复 worker，需要显式 `resume`；reconcile 巡检只会在 owner 空闲时两 tick 确认 gap 后唤醒 owner，不直接恢复 worker。
- 自动唤醒失败退避只按消息文本分类 provider overload/quota（含 `retry-after` / `retryAfterMs`）；owner 的 `session.execution.succeeded`、下一次成功唤醒或状态推进操作会清除 backoff。
- `/tower <base>` 与 `/tower on <base>` 不会自动创建 base branch。
- `TowerMerge dryRun` 只跑 merge 前门禁，不做 `git merge-tree` 之类的合并冲突预测；最终仍要以真实 `TowerMerge` 的冲突处理/abort 恢复结果为准。
- legacy `TowerPlan` 的 title 仍要求 ASCII；`WorkItem` / `TowerPlanItems` 支持非 ASCII 标题，分支名为 ASCII-safe slug（含确定性短后缀，上限 40 字符）。

## License

本项目使用 MIT。Tower 的设计参考 Kimi Code 的 Tower 模式；Kimi Code 的 MIT 版权与许可全文见 `NOTICE`。Kimi Code 是 Moonshot AI 的产品，OpenCode 是其各自权利人的产品；本项目与 Moonshot AI、OpenCode 项目均无隶属或背书关系。
