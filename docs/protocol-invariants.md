# Tower 协议与状态机不变量（深层参考）

本文承接 `AGENTS.md` 指向的深层细节：状态机门禁、reason 契约、快照/租约/reconcile/guards 实现边界。改 `src/mission.ts`、`src/store.ts`、`src/git.ts`、`src/tools.ts`、`src/guards.ts` 前先读对应小节；面向使用者的说明以 `README.md` 为准，术语以 `GLOSSARY.md` 为准。

## 1. 宿主 API 与工具隔离

- 只依赖公开插件 API；OpenCode 事实源为官方插件文档与 `@opencode/plugin` 类型（`package.json` `^2.6.7`，当前 lockfile 实装 2.6.7；目标宿主 OpenCode 2.6.x）。升级依赖后必须重跑 typecheck/test/smoke，不靠记忆写新 API。
- 插件工具注册表按 location 隔离：同一 location 内所有 session 可见；worktree 是独立 location、独立插件实例。每个 `Tower*` 工具必须校验 `context.sessionID`（controller 工具经 `requireTowerOwner`）。跨 location 状态只从 `.tower` 磁盘读，`.tower` 必须解析自 `ctx.location.project.canonical`（主 checkout），worktree 里没有 `.tower` 是正常的。
- `ctx` 的 `context` hook 中 `event.tools` 在 2.4.0 实测只含内置工具、看不到插件工具，因此它**不能隐藏 `Tower*` 工具**；角色隔离靠 session 级 permission deny（`action` 用工具名、`resource: "*"`），`context` hook 只做角色提示注入和尽力而为隐藏。V2 禁 subagent 工具用 `event.tools["subagent"]`（不是 `task`）。
- worker/reviewer 复用 `agent: "general"`（入口 `src/index.ts` 硬编码；service 有 `agent` 参数但插件 options 不暴露）。`AgentEditor` 类型上没有 `add`；仓库硬约束是不通过 `update` 改全局内置 agent 来伪造角色（ reviewer 用 session `edit` deny 且一次性）。

## 2. 工具与状态协议通用契约

- 拒绝是契约：`stale-base`、`tip-moved`、`out-of-scope`、`base-dirty`、`deps-unmerged`、`recovery-required` 等结构化 reason 字符串保持稳定，调用方按提示恢复，禁止 fallback 手动 git。`src/tools.ts` 的 `toResult` 对 `ok:false` 抛 `Tower refused (<reason>): ...`，`ok:true` 输出 `message` + JSON 代码块；非 `dryRun` 调用保持此 throw 契约。
- `.tower/comms/` 是唯一协议事实源：状态写入必须加锁 + 临时文件原子 rename；禁止手改协议文件，禁止绕过 `TowerMerge`/`TowerRebase` 手工 git merge/rebase。门禁依赖 mission、review、branch tip 三者绑定。`withGitLease` 在插件实例内串行执行写操作，lease 绑定持有它的 session。
- 状态文件与锁容错：损坏的 `state.json`/mission/review 改名备份为 `*.corrupt-<timestamp>` 并跳过；state 备份失败且原文件仍在时抛 `tower-state-corrupt-unbacked` 而不恢复/覆盖。state 丢失/损坏恢复只回退 `mode:"off"` + mission 索引，`base`/`owner`/`roster` 仍丢失。死/过期锁经 `<lock>.reap` 独占认领后复核再回收；活 pid 不按 mtime 回收；pid 无法解析或陈旧 reap 回退 mtime 30s；pid 复用仍可能误判为活锁。

## 3. Merge / Rebase / 门禁顺序

- 合并前提：base 必须是本地 branch，主 checkout 必须在 base 上；被 merge 覆盖的文件不能有未提交改动（`base-dirty`）。worktree 只隔离写入、不是安全沙箱。内置 `ctx.worktree.create` 只生成 detached HEAD（`branch` 是起始 ref，`from` 是源目录，不是 ref）；mission branch 需自己 `git switch -c feat/<slug>` 后 `worktree.refresh`，`list`/`remove` 前先 `refresh`。
- `deps` 默认只 gate merge；`spawnRequiresDeps` 打开后才 gate 直接 spawn，ticket-graph 模式默认打开。重叠 scope 自动加 merge dep。`TowerSpawn` 仅在 ticket-graph 模式下对 active scope 冲突返回 `scope-busy`；`TowerSpawnFrontier` 已解耦 `ticketGraph`（无 `ticket-graph-off` 拒绝），在任意模式下总是检查 deps（`deps-unmerged` 入 `blocked`）与 active scope 冲突（`scope-busy` 入 `skipped`）。`TowerPlanItems apply` 仍要求 ticket-graph（保留 `ticket-graph-off`）。`TowerMerge` 门禁顺序以 Kimi `protocol/missionGate.ts` 为准（只读参考），不可简化成“review clean 就合并”。宿主若原生 gate spawn，只记录差异不算失败。
- 冲突 rebase 必须 abort 并交还 worker；abort 后校验 rebase 状态、HEAD、branch 与工作区恢复，失败返回 `recovery-required` 且不改 mission。merge 非冲突失败返回 `merge-failed` 且不标 blocked/handoff；冲突 abort 后校验失败返回 `recovery-required`，通过则标 `blocked` 并 `handOffToWorker`。
- `merge --no-ff` 后重读 mission branch tip：若合并期间 branch 前进写 `merge-advanced` 日志并返回 `tip-moved`（提示先 `TowerRebase`，artifact 再 accept / build 再 review），不标 `merged`；postcondition 失败写 `merge-postcondition` 并返回 `recovery-required`。
- build review waiver：`TowerRebase` 成功且无冲突时追加 `rebaseWaivers` `{fromCommit,toCommit}` 链、更新 `completionTip`，不把旧 review 置 hold；`TowerMerge` 用 `reviewBindingFor` 判定 `exact-tip` / `clean-rebase-waived` / `stale-tip`，到不了当前 tip 返回 `tip-moved`（日志 `review_waived:"yes"`）。冲突解决、worker 手工 rebase、rebase 后新提交或手工改 branch tip 都不豁免。artifact 不记录 waiver：rebase 更新 `completionTip` 时清除旧 `acceptance`（日志 `acceptanceCleared`），必须重新 accept。

### survey（`kind:"survey"`）

与 build 共用 plan/spawn/complete 状态机；`TowerComplete` 跳过 `no-commits`，改为校验相对 diffBase（base，或 `spawnBase` 仍是祖先时的 snapshot）零改动（`read-only-survey`）且 worktree HEAD 等于 mission branch tip（不一致 `tip-moved`）。`TowerMerge` 不查 review/stale-base/out-of-scope/base-dirty、不执行 `git merge`，直接标 `merged`、`mergedTip` 记当时 base tip、日志 `noop:true` 并释放 roster worker；`requestReview` 返回 `not-reviewable`，`TowerRebase` 返回 `not-rebasable`。旧 mission 缺 `kind` 按 `"build"` 处理。

### artifact（`kind:"artifact"`）

`TowerComplete` 必须带非空 `keyArtifacts`（缺失 `missing-artifacts`）：每项非空、规范化后为仓库内相对路径（拒绝绝对路径/盘符/`..`，去重）、在 `mission.scope` 内、在 `missionDiffBase..branchTip` 的 `changedFiles` 中、在该 branch tip 上是 blob（`GitPort.isBlob?` 可选，真实实现 `git cat-file -t <rev>:<path> === "blob"`）；任一失败 `invalid-artifacts`；worktree HEAD 必须等于 branch tip（`tip-moved`）。build/survey 传非空 `keyArtifacts` 也返回 `invalid-artifacts`。成功记录 `keyArtifacts`、`completionTip` 和 `completionReport`（含 Key artifacts / `Completion tip` / 整 tip 验收说明 / 额外文件数），日志 `mission-completed` 带 `kind`/`keyArtifacts`。

`TowerMission action:"accept"` 校验 artifact/completed/`acceptanceTip` 等于 branch tip 且等于 `completionTip` 后写 `acceptance:{acceptanceTip,acceptedAt,summary?}`（与 work-item criteria 的 `string[]` 共用字段，用 `Array.isArray` 区分）并写 `artifact-accepted` 日志。tip 移动后 accept/merge 均 `tip-moved`，rebase 清除 acceptance。

artifact merge 门禁顺序：stale-base → 验收（`no-acceptance` → `tip-moved` → `completion-tip-mismatch`）→ out-of-scope → base-mismatch → repo-busy → base-dirty → `merge --no-ff`；不查 review/waiver（独立 review 仅 advisory）。

### TowerMerge `dryRun` 预检

`TowerMerge` 支持可选 `dryRun: true` 只读预检：与真实 merge 共用 `merge()` 内 `evaluateGates`（同一顺序、同一 reason 字符串），返回 `{ ready, blocks: [{ reason, message }] }`（`blocks` 为空或只含首个阻塞项），不执行 `git merge`、不取 git 写租约、不改状态，也不预测 merge 冲突（冲突/`recovery-required` 只在真实 merge 时产生）。dryRun 下门禁未过返回 `ok:true` 不触发 `toResult` throw；工具层 `requireTowerOwner`（非 owner / `mode-off`）照常抛错。非 dryRun 契约不变。`MissionService.merge` 返回类型为 `ServiceResult<MergeResult | MergePrecheckResult>` union，直接读 `data.mission` 的消费方需先窄化字段。

## 4. `spawnBase` WIP 快照与 GitPort 可选方法

- `baseDirtyEntries`：`git status --porcelain -z --no-renames --untracked-files=all`；忽略任一路径段大小写不敏感等于 `.tower` 的条目（`foo.tower` 保留），gitignored 天然排除。有 unmerged 路径（`DD/AU/UD/UA/DU/AA/UU`）返回 `base-unmerged`；有 dirty 且主 checkout 当前分支不是记录的 base（含 detached HEAD）返回 `base-mismatch`。
- 敏感/大文件拦截：dirty 非空且实现了 `snapshotBaseWip` 与可选 `snapshotUnsafePaths` 时先检查，命中返回 `base-snapshot-sensitive`（列出命中路径，不静默漏掉）。规则（`isSensitiveSnapshotPath` + `findSnapshotUnsafePaths`）：先 `lstat`（磁盘上已删除文件跳过不拦，symlink 不按目标大小误拒），再匹配 `.env`/`.env.*`（`.env.example` 除外）、`.pem`/`.key`/`.p12`/`.pfx` 后缀、`id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519` basename，或单文件 `> MAX_SNAPSHOT_FILE_BYTES`（10 MiB）。真实 `snapshotBaseWip` 内部对即将 `git add` 的同一份 `dirty.paths` 再跑一次 `findSnapshotUnsafePaths` 防 TOCTOU，命中抛 `BaseSnapshotSensitiveError`，由 `spawnMission` 捕获映射为 `base-snapshot-sensitive`；其他快照异常返回 `base-snapshot-failed`。
- 快照算法：临时 `mkdtemp` 的 `GIT_INDEX_FILE` → `read-tree baseTip` → 每批 100 个 `git add -A --`（`GIT_LITERAL_PATHSPECS=1`）→ `write-tree` → tree 相同返回 null，否则 `commit-tree -p baseTip`（env 未设兜底 `Tower <tower@localhost>`，finally 清理临时目录），不改主 checkout/index/HEAD。worktree 仍 `create({name, ref: base})`，分支用 `switchNewBranch(cwd, branch, startPoint?)` 从 `spawnBase` 开始；mission JSON 持久化 `spawnBase`（`mission-spawned` 日志带），worker brief 声明它是基础提交、不可 revert/amend/认领。
- 快照残余边界：其他非 gitignored 临时/本地配置仍会被快照，snapshot commit 留在分支历史并随 merge 进入 base。没有独立 `worktree.add` 日志。rebase 后 `spawnBase` 不再是祖先时自动回退 base diff（snapshot 文件重新计入 mission diff/out-of-scope）；reviewer brief 仍按 `mission.base..tip` 展示 diff（含 snapshot commit）。
- `diffBase`：`spawnBase` 仍是 mission tip 祖先时，complete 自身提交检查（仅 snapshot commit 仍 `no-commits`）、survey 零改动、artifact `keyArtifacts` diff、merge `out-of-scope` 用 `spawnBase` 起点；merge 的 `base-dirty` 碰撞仍用 `baseTip..missionTip` 实际触碰文件；`stale-base` 按 `baseTip` 祖先判断。
- 失败清理：spawn 失败（worktree 校验/switch/refresh、session 创建、事务）除清理 worktree/session 外，best-effort 删除本次新建且仍存在的 branch（`GitPort.deleteBranch?`，真实 `git branch -D`），不删已存在的旧 branch。`changedFiles`/`dirtyFiles` 用 `-z` 解析原始路径（不 C-quote 非 ASCII/空格/引号路径），统一 `\`→`/`。
- 可选 `GitPort` 方法 stub 语义：不实现 `baseDirtyEntries`/`snapshotBaseWip` 按无脏改动/无快照；不实现 `snapshotUnsafePaths` 跳过敏感大文件预检；不实现 `isBlob` 跳过 blob 检查；不实现 `deleteBranch` 跳过 branch 清理。

## 5. 判活、reconcile、死亡诊断与事件

- 判活：`session.wait` 只保证 idle 不保证成功；失败/中断不 throw；`busy` 会跨 server 重启保留，不能仅凭 `busy > idle` 判活。判定见 `src/liveness.ts`：`busy > idle` 且 `busy >=` 本插件实例加载时间；查询失败默认 alive，绝不立即判死。server 重启不自动 resume 卡在 shell 的 worker，用 `TowerMission action:"resume"`（接受 active/blocked/paused，worker 仍在跑时拒绝）。
- 自动唤醒状态机：reconcile 只在 canonical location 实例定时跑（默认 60s、`reconcile:false` 关闭、`reconcileIntervalMs` 最小 1000ms），owner 缺失/运行/查询失败时跳过。gap 需连续两 tick 同 key 同 fingerprint 才 confirmed；backoff/paused 跳过时保留 pending，不提升 `alerted`；notify 失败清 pending 并两 tick 后重新确认；`alerted` FIFO 上限 200；gap 消失清 pending/alerted；连续 8 次唤醒无进展写 `pausedAt` 暂停 5min，到期仍以 consecutive=8 放行一次并清 `pausedAt`（同一 gap 再次确认仍会立即重新暂停）；`backoffUntil` 未到跳过唤醒。
- `noteWakeFailure` 按消息文本分类 overload/quota（含 `retry-after` / `retryAfterMs`）写指数退避并记日志。成功状态推进操作（含 requestReview/retryReview）及 owner 的 `session.execution.succeeded` 经 `noteProgress()` 清空 autoWake 计数/暂停/退避（保留 `lastWakeAt`）与 `pendingGaps`/`alertedGaps`；非 owner 成功事件不清。`pendingGaps`/`alertedGaps` 只在进程内存，重启后需重新两 tick 确认、FIFO 重置。
- 死亡诊断：Tower 主动 interrupt（pause/abandon/retryReview/resume）前在 roster 写 `expectedInterrupt`，对应 interrupted 事件只清标记不记死亡；真实 `failed` 或无标记 `interrupted` 写 `diedAt`/`deathStatus`/`deathReason`（含 blocked/paused mission 的 worker）。`deathWarnings` 与 reconcile `died:` gap 以 `diedAt` 存在且 mission 非终态为准（不要求 roster active）；重新激活（spawn/reactivateWorker/resume/steer）清除，spawn 重派发 blocked/paused mission 也清旧 owner 残留。
- 最终 review acceptance：`finalAcceptance` 从 work-item 非空字符串 `acceptance` 合成，mission 无 acceptance 时用 title + 非空 task 文本兜底；final review 与本地关票对 ticket-backed mission 在 clean 后生效。legacy `TowerPlan` title 仍要求 ASCII，`WorkItem`/`TowerPlanItems` 支持非 ASCII 标题生成确定性短后缀 ASCII slug。

## 6. Findings、review 历史与精简 inbox

- 结构化 findings 在 review/final review/`TowerFinding` 接受 `{type,title,severity?,summary?,location?,details?,suggestedFix?}`（旧 string 兼容），未知 type/缺 title/额外字段返回 `invalid-findings`；`TowerFinding` 另要求非空 `details`（否则 `invalid-input`）；各文本字段上限 `MAX_FINDING_TEXT_LENGTH`（4000），超长 `invalid-findings`；`formatFinding` 对非字符串且非合法对象防御性返回纯文本不抛。
- review 历史按 round 写 `reviews/history/<missionID>-r<round>.json`（同 round 覆盖幂等），损坏文件、非法 findings 元素或 round 与文件名不一致均跳过/备份；reviewer brief 只带最近最多 5 轮；`review()` 的 `archiveReview` 为 best-effort，失败写 `review-archive-failed` 日志但不让已提交 review 失败。
- `TowerSend` 仅 active roster 成员可发，subject 上限 `MAX_SUBJECT_LENGTH`（200）、body 上限 `MAX_BODY_LENGTH`（4000），超长 `invalid-input`；消息落 `.tower/comms/inbox/<id>.json`，写 `inbox-sent` 日志并 best-effort 通知 owner（body 截断 500 字符加 `…`）；`TowerMission action:"inbox"`/`"inbox-ack"` 由 owner 读取/确认（`messageID` 需安全文件名格式），列表最多返回最近 `MAX_INBOX_MESSAGES`（50）条（按 `sentAt` 升序），`total`/`unread` 为全量计数；`/tower status` 在 `inboxUnread > 0` 时显示 `inbox: N unread`。`TowerFinding` 落 `.tower/comms/findings/<id>.json` 并写 `finding-recorded` 日志，不写 inbox、不通知。没有跨 workspace/广播/线程。

## 7. `guards.ts` shell 拦截与插件 options 白名单

- `guards.ts` 拦截 `shell` 工具中的 `git merge|rebase` 字符串（Tower 开启且角色/租约不符时，`worker-merge`/`manual-git`）。best-effort 破坏性命令拦截：任意目录 `rm` 删除 `.tower`（大小写不敏感，`tower-rm`）；`git reset --hard`（`git-reset-hard`）与 `git clean -f -x`（`git-clean`）按命令段追踪 `cd`、解析 `git -C`/`--work-tree` 后的有效目标目录，仅当目标在 canonical 主 checkout 且不在 `.tower/worktrees/` 槽时拦截；递归解析 `bash -c`/`sh -c`/`eval`/`cmd /c`/`powershell -Command`（深度上限 8），tokenize 失败或 `git` 目标无法解析时对明显破坏性命令保守拦截；`git clean` 的 `-e`/`--exclude` pattern 不参与 flag 解析；session 目录查询失败按非主 checkout 处理。不防 `git reset --soft`、非 `.tower` 的 `rm`、任意破坏性脚本；worktree 不是安全边界。
- 插件 options 实际只读白名单（`src/index.ts`）：`ticketGraph`、`autoSpawn`、`spawnRequiresDeps`、`reviewerTimeoutMs`、`maxRunning`、`workItemImporter`、`workItemSource`、`workItemPattern`、`workerModel`、`reviewerModel`、`reconcile`、`reconcileIntervalMs`。`maxRunning` 正整数（默认 4，超限返回 `max-running`，frontier/autoSpawn 记 `skipped`），`reviewerTimeoutMs` 有限正数（默认 300000），非法值忽略并打 `[tower]` warning。`workerModel`/`reviewerModel` 接受 `{ providerID, id, variant? }`（trim 后返回，纯空白 `variant` 省略），非法值忽略并打 warning；未配置角色模型时回退 owner 当前 model（`ownerModel` 保留 `variant`）。`agent`/`model` 未作为 options 暴露。
- 发布与 CI：`publish.yml` 只在 GitHub Release（tag 须等于 `v<package.json version>`）或手动（仅允许 `main`）触发：`typecheck` → `bun test` → 两个 TUI smoke → `npm publish --provenance`（Trusted Publishing OIDC，不需 `NPM_TOKEN`）。`compat.yml` 每天及手动检查 npm 最新 `@opencode/plugin`/`@opencode/theme`：`check-compat-latest.mjs` 导出 `classifyVersionGap`（`none`/`patch`/`cross-minor`）并输出 `outdated` 与 `cross_minor`；有新版（含 patch）就用 latest 跑 `typecheck`/`bun test`/两个 smoke。仅 `failure()` 或 `cross_minor == 'true'` 时维护 `compat` label 的 open issue（按标题精确去重，已存在则 `gh issue edit` 更新 body 不评论刷屏）；`success() && cross_minor != 'true'` 时自动 close 标题为 `[compat] OpenCode dependency baseline is outdated` 的 open issue。

## 8. Spawn 模型优先级、单次 model 与 advanceAfterMerge 契约

- `normalizeSessionModel(value)`（`src/mission.ts` 导出）：校验普通对象、`providerID`/`id` 为非空 trim 字符串、`variant` 若存在须为字符串；trim 各字段并省略纯空白 `variant`；非法返回 `undefined`。`parseSessionModelOption`（`src/index.ts`）复用它并对非法值打 `[tower]` warning 返回 `undefined`。
- `TowerSpawn` 工具 schema 加可选 `model: { type:"object", properties:{providerID,id,variant}, required:["providerID","id"], additionalProperties:false }`；`TowerSpawnFrontier`/`autoSpawn` 不加 `model` 入参，也不支持 `"provider/id"` 字符串简写。工具层 `execute` 顺序：先 `requireTowerOwner` → 若显式传 `model` 则 `normalizeSessionModel`（失败经 `toResult` 拒绝 `invalid-input`）→ `precheckSpawnModel` 调 `ctx.model.list()`：匹配 `m.providerID === providerID && (m.id === id || m.modelID === id)`，查不到或 `enabled === false` 或指定 `variant` 不在 `m.variants` 内 → 经 `toResult` 拒绝 `model-unavailable`（不取 owner model、不建快照/worktree/session）；`ctx.model.list()` 抛异常则打 `[tower]` warn 并 fail-open 放行。预检只在工具层显式传 `model` 时执行；复用 `mission.model`/`workerModel` 不做目录 RPC。
- `MissionService.spawn(input)` 签名加可选 `overrideModel`（`input.model` 保持 owner 当前模型兜底语义）；`service` 内对非 `undefined` 的 `overrideModel` 也跑 `normalizeSessionModel`，非法返回 `invalid-input`。新建 `session.create` 模型优先级：`overrideModel > normalizeSessionModel(mission.model) > options.workerModel > input.model > options.model`。仅当显式合法 `overrideModel` 存在时在 spawn 成功事务的 `updated` 写 `model: overrideModel`；未传时保留 `mission` 原 `model`（`Mission` 接口含 `model?: SessionModel`，`isValidMissionShape` 只查 `id`/`status` 不剥离该字段），无清除 API。`mission.model` 落盘后经 `normalizeSessionModel` 兜底脏数据。
- 该模型只作用于初始 `session.create`；`resume`/`steer`/review 返工/冲突交还复用原 `mission.owner` 会话发 `prompt`（OpenCode 会话已选模型优先，Tower 不调 `switchModel`），不写进 worker brief。`requestReview`（`TowerMission action:"review"`）与 finalize 的模型优先级不变。
- `advanceAfterMerge` 去掉 `if (!ticketGraph) return` 早退：`const canAutoSpawn = ticketGraph && autoSpawn`。任何模式下都计算 `newlyReady` 与 `scope-busy` 的 `skipped` 并发 `notifyTower`；只有 `canAutoSpawn` 为 true 才检查 `max-running` 并 `launchMission`。通知 action 文案三分支：`canAutoSpawn` → `autoSpawn spawned=..., skipped=...`；`ticketGraph && !autoSpawn` → `autoSpawn is off; ...`；普通模式 → `autoSpawn only applies in ticket-graph mode; ...`。`merge()` 的 survey noop 与正常 merge 分支都把 `...advance` 展开进 `data`。
- 零模型额度 E2E：`bun run test:mock-e2e`（`scripts/e2e/mock-model-e2e.mjs`）用 `node:http` 在 `127.0.0.1` 随机端口起 OpenAI 兼容 mock（`/v1/chat/completions` SSE/非流式，工具调用走 2.6.7 Code Mode `execute` 的 `tools.<Tool>(input)`；无头 `Tower*` 直接调用会被宿主当 Code Mode 工具改写），配合隔离 profile（临时 `XDG_*`/`OPENCODE_DB`）真 `opencode serve`（默认 `ticketGraph: false` + `autoSpawn: true`）覆盖：`TowerSpawn` 显式 `model` 预检与 worker 实际请求模型、`TowerSpawnFrontier` 普通模式启动/阻 dep、server kill/restart 后 `state.json` 与 `mission.model` 持久化与 `resume` 恢复、跨 location `TowerComplete`/`TowerReview`/`TowerMerge`（含 stale-base `TowerRebase` 重试、`dryRun` 反例、`model-unavailable` 零副作用）、普通模式 `advanceAfterMerge` 报 `newlyReady` 但不自动 spawn、teardown 清零 worktree。脚本 `finally` 清理 server（Windows `taskkill /T /F`）与临时目录，evidence 写 `.spike/mock-e2e/evidence.json`（gitignored）。不加入每次 PR 默认 CI 矩阵。
