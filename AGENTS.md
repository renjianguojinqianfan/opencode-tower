# AGENTS.md - Tower

> 本文件是 `Tower` 目录的 Agent 操作手册：把 Kimi Code 的 Tower 多 Agent 协作模式移植成 OpenCode V2 独立插件。只写本目录特有的事实与约束，不重复全局 `~/.agents/AGENTS.md` 的工作循环纪律。

## 1. 快照

- **是什么**：OpenCode V2 插件（TypeScript ESM 包），不是 Kimi 内部 feature，也不是 opencode 源码子包。
- **目标与现状**：main session 作控制塔，worker 在独立 git worktree + branch 执行，独立 reviewer 审查后由 Tower 通过门禁合并回本地 base。**当前实现 build、只读 survey 与 artifact mission**；final review + 关票对所有模式可用（只对 ticket-backed mission 关票），另有可选 ticket-graph 模式（WorkItem → mission、frontier/wave）、结构化 findings（review/final review/`TowerFinding`）、review 历史归档（每轮完成 review 存 `reviews/history/`，reviewer brief 带最近 5 轮）、精简 inbox（`TowerSend` + `TowerMission action:"inbox"/"inbox-ack"`）、死亡诊断、worker transcript 查询、reconcile 自动唤醒 + wake backoff、`spawnBase` 主 checkout 未提交改动快照（对齐 Kimi spawnBase）和只读 TUI 面板。
- **事实源**：OpenCode 文档 <https://opencode.ai/docs/build/plugins> 与 `@opencode/plugin@2.6.6` 类型；Kimi 行为参考 `E:\code\kimi-code\docs\zh\guides\tower.md` 和 `packages/agent-core-v2/src/features/tower/`（只读）。
- **环境**：Windows + bash；本机 `opencode --version` 为 v2.6.3（2026-12-18 查）；依赖/类型按 `@opencode/plugin@2.6.6`（`package.json` `^2.6.6`，node_modules 实装 2.6.6）；Bun / Node 可用。

## 2. 硬规则（踩过的坑，改前必读）

1. **只依赖公开插件 API。** 禁止 import `E:\code\kimi-code` 的内部模块或照搬其 DI / 类型；Kimi 源码只读参考。内部实现搬过来，OpenCode 一升级就整体失效。
2. **插件不能注册新 agent。** `AgentEditor` 只有 list/get/default/update/remove，没有 `add`。worker/reviewer 复用现有 agent：入口硬编码 `agent: "general"`（`src/index.ts:96`；service 有 `agent` 参数，但插件 options 未暴露）；`general` 是 subagent 模式但已实测可作 top-level session（ticket-graph E2E 验证）。角色提示靠初始 brief prompt + `session.hook("context")` 注入 `event.system`；reviewer 加 `edit` deny 且一次性。不要用 `update` 改全局 agent 来伪造 worker，也不要直译 Kimi 的 `workerProfile.ts`——Kimi 的 worker 是专用 profile，不是 `build` agent。
3. **角色隔离不能靠提示词，也不能假设工具全局。** 工具注册表按 location 隔离：同一 location 内所有 session 可见，worktree 是独立 location、独立插件实例。每个 `Tower*` 工具必须用 `context.sessionID` 校验调用者。**2.4.0 实测：`context` hook 的 `event.tools` 只含内置工具，看不到插件工具，因此它不能隐藏 `Tower*` 工具。** 真正有效的可见性控制是 session 级 permission deny（`action` 用工具名、`resource:"*"`）；`context` hook 只做角色提示注入和尽力而为的隐藏。跨 location 的 roster/state 必须从 `.tower` 磁盘读。V2 删 subagent 工具用 `event.tools["subagent"]`，不是 `task`。
4. **`.tower/comms/` 是唯一协议事实源。** 状态写入必须加锁 + 临时文件原子 rename；禁止手写/半写协议文件，禁止绕过 `TowerMerge` / `TowerRebase` 直接 `git merge/rebase`。门禁依赖 mission、review、branch tip 三者绑定，手改会让状态和真实分支脱节。`.tower` 必须从 `ctx.location.project.canonical`（主 checkout）解析，不能相对 worktree；worktree 里没有 `.tower` 是正常的。
5. **合并时 base 必须是本地 branch，主 checkout 必须在 base 上；spawn 只在 dirty 时要求 base。** 合并前还要保证被覆盖文件没有未提交改动；worktree 只隔离写入，不是安全沙箱。内置 `ctx.worktree.create` 只生成 detached HEAD，不建 branch；**`branch` 是起始 ref，`from` 是源目录，不是 ref**。mission branch 要自己建：`ctx.worktree.create({ branch: base })` 后 `git switch -c feat/<slug>`，再 `worktree.refresh`；`list`/`remove` 前先 `refresh`。`deps` 默认只 gate merge；`spawnRequiresDeps` 打开后才 gate spawn，ticket-graph 模式默认打开它。宿主若原生 gate spawn，只记录差异，不算失败。重叠 scope 自动加 merge dep，或确定性串行化（二选一，记录选择）；ticket-graph 模式下 `TowerSpawn` 对 active scope 冲突返回 `scope-busy`。spawn 顺序是提示约定。`TowerMerge` 的门禁顺序以 Kimi `protocol/missionGate.ts` 为准，不要简化成“review clean 就合并”。`TowerMerge` 支持可选 `dryRun: true` 只读预检：与真实 merge 共用 `merge()` 内的 `evaluateGates`（同一顺序、同一 reason 字符串），返回 `{ ready, blocks: [{ reason, message }] }`（`blocks` 为空或只含首个阻塞项），不执行 `git merge`、不取 git 写租约、不改状态、预检本身不预测 merge 冲突；dryRun 下门禁未过也返回 `ok: true` 不触发 `toResult` throw，工具层 `requireTowerOwner`（非 owner / mode-off）照常抛错；非 dryRun 调用和 `toResult` 拒绝契约保持不变。
6. **拒绝是契约。** `stale-base`、`tip-moved`、`out-of-scope`、`base-dirty`、`recovery-required` 等结构化 reason 必须按提示恢复，不要 fallback 到手动 git；冲突 rebase 必须 abort 并交还 worker，abort 后校验 rebase 状态、HEAD、branch 与工作区恢复，失败返回 `recovery-required` 且不改 mission，不能留下半合并工作区。
7. **一个 workspace 一个 Tower 主控；只能用户开启。** `/tower` 命令是唯一入口，agent 不得自行进入；主控 session ID 要持久化到磁盘 + 锁，不能只放内存（worktree 实例不共享），换会话时接管/释放 roster。
8. **worker 拓扑有硬限制。** `session.create({ parentID })` 的 child location 强制等于 parent；worker 在 worktree 里使用 top-level session（E2E 已验证）；child 后 `session.move` 仍未验证。插件必须在 worktree location 也可见（隔离全局配置或提交到样例仓库，不能只放主 checkout 的 `opencode.jsonc`），否则 worker 拿不到 `Tower*` 工具。
9. **`session.wait` 只保证 idle，不保证成功。** 失败/中断不 throw；不要仅凭 `busy > idle` 判活，`busy` 会跨 server 重启保留。判定见 `src/liveness.ts`：`busy > idle` 且 `busy >=` 本插件实例加载时间；查询失败默认 alive，绝不立即判死。实测 server 重启不会自动 resume 卡在 shell 的 worker，用 `TowerMission action: "resume"`（接受 active/blocked/paused；worker 仍在跑时拒绝）。
10. **版本对齐。** `@opencode/plugin` 与目标 `opencode` 同步升级；新 API 先查 V2 文档和类型，不靠记忆。
11. **survey 只读、零改动、merge noop。** `kind:"survey"` 与 build 共用 plan/spawn/complete 状态机，但 `TowerComplete` 跳过 `no-commits` 改为校验相对 diffBase（base，或 `spawnBase` 仍是祖先时的 snapshot）零改动（`read-only-survey`）且 worktree HEAD 等于 mission branch tip（不一致返回 `tip-moved`），`TowerMerge` 不查 review/stale-base/out-of-scope/base-dirty、不执行 `git merge`，直接标 `merged`、`mergedTip` 记当时 base tip 并写 `noop:true`；`requestReview` 返回 `not-reviewable`，`TowerRebase` 返回 `not-rebasable`。旧 mission 缺 `kind` 按 `"build"` 处理。
12. **只有无冲突 rebase 才豁免 build 重审。** `TowerRebase` 成功时对 build 追加 `rebaseWaivers` `{fromCommit,toCommit}` 链、更新 `completionTip`，不再把旧 review 置 hold；`TowerMerge` 用 `reviewBindingFor` 判定 `exact-tip` / `clean-rebase-waived` / `stale-tip`，到不了当前 tip 返回 `tip-moved`（日志记 `review_waived:"yes"`）。冲突、worker 手工 rebase、rebase 后新提交或手工改 branch tip 都不记 waiver，仍需重新 review。artifact 不记录/不使用 waiver 链：rebase 更新 `completionTip` 时清除旧 `acceptance`（日志 `acceptanceCleared`），必须重新 accept。
13. **自动唤醒有状态机约束。** reconcile 只在 canonical location 实例定时跑（默认 60s、`reconcile:false` 关闭），owner 缺失/运行/查询失败时跳过；gap 需连续两 tick 同 key 同 fingerprint 才 confirmed；backoff/paused 跳过时保留 pending，不提升 `alerted`；notify 失败清 pending 并两 tick 后重新确认；`alerted` FIFO 上限 200，gap 消失清 pending/alerted；连续 8 次唤醒无进展写 `pausedAt` 暂停 5min，到期后仍以 consecutive=8 放行一次唤醒并清除 `pausedAt`（同一 gap 再次确认仍会立即重新暂停）；`backoffUntil` 未到跳过唤醒；`noteWakeFailure` 按消息文本分类 overload/quota 写指数退避与日志。成功的状态推进操作（含 requestReview/retryReview）以及 owner 的 `session.execution.succeeded` 经 `noteProgress()` 清空 autoWake 计数/暂停/退避（保留 `lastWakeAt`）；非 owner 的成功事件不清除。死亡诊断：Tower 主动 interrupt（pause/abandon/retryReview/resume）前在 roster 写 `expectedInterrupt`，对应 interrupted 事件只清标记、不记死亡；真实 failed 或无标记 interrupted 一律写 roster 的 `diedAt/deathStatus/deathReason`（含 blocked/paused mission 的 worker）；deathWarnings 与 reconcile `died:` gap 以 `diedAt` 存在且 mission 非终态为准，不要求 roster active；重新激活（spawn/reactivateWorker/resume/steer）必须清掉，spawn 重派发 blocked/paused mission 也清旧 owner 残留。
14. **spawnBase 快照对齐 Kimi spawnBase。** spawn 前用 `baseDirtyEntries`（`git status --porcelain -z --no-renames --untracked-files=all`，忽略任一路径段大小写不敏感等于 `.tower` 的条目（`foo.tower` 保留），gitignored 天然排除）检查主 checkout：有 unmerged 路径（`DD/AU/UD/UA/DU/AA/UU`）返回 `base-unmerged`；有 dirty 且当前分支不是记录的 base（含 detached HEAD）返回 `base-mismatch`；`baseDirty` 且实现了 `snapshotBaseWip` 与可选 `snapshotUnsafePaths` 时先调 `snapshotUnsafePaths` 检查敏感/大文件，命中返回 `base-snapshot-sensitive`（列出命中路径，不静默漏掉；规则：`.env`/`.env.*` 但 `.env.example` 除外、`.pem`/`.key`/`.p12`/`.pfx` 后缀、`id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519` basename，或单文件 `> MAX_SNAPSHOT_FILE_BYTES`（10 MiB）；先 `lstat` 再判名称/大小，磁盘上已删除的文件跳过不拦，symlink 不按目标大小误拒）；真实 `snapshotBaseWip`（`mkdtemp` 临时 `GIT_INDEX_FILE` 前先对同一份 `dirty.paths` 跑 `findSnapshotUnsafePaths` 做纵深校验，命中抛 `BaseSnapshotSensitiveError` 由 `spawnMission` catch 映射为 `base-snapshot-sensitive`，其余异常才返回 `base-snapshot-failed`；然后 `read-tree baseTip` → 每批 100 个 `git add -A --`（`GIT_LITERAL_PATHSPECS=1`）→ `write-tree` → tree 相同返回 null，否则 `commit-tree -p baseTip`，env 未设时兜底 `Tower <tower@localhost>`，finally 清理）生成 `spawnBase` commit，不改主 checkout/index/HEAD。worktree 仍 `create({name, ref: base})`，分支通过 `switchNewBranch(cwd, branch, startPoint?)` 从 `spawnBase` 开始；mission JSON 持久化 `spawnBase`（`mission-spawned` 日志也带），worker brief 声明 snapshot 是基础提交、不可 revert/amend/认领。spawn 失败（worktree 校验/switch/refresh、session 创建、事务）除清理 worktree/session 外，best-effort 删除本次新建且仍存在的 branch（`GitPort.deleteBranch?`，真实 `git branch -D`），不删已存在的旧 branch。`changedFiles`/`dirtyFiles` 用 `-z` 解析原始路径（不 C-quote 非 ASCII/空格/引号路径），统一 `\`→`/`。`diffBase`：`spawnBase` 仍是 mission tip 祖先时，complete 的自身提交检查（仅 snapshot commit 仍 `no-commits`）、survey 零改动、artifact keyArtifacts diff 校验、merge 的 out-of-scope 都用 `spawnBase` 起点；merge 的 `base-dirty` 碰撞仍用 `baseTip..missionTip` 实际触碰文件（含 snapshot 文件）；`stale-base` 仍按 `baseTip` 祖先判断；rebase 后 `spawnBase` 不再是祖先时自动回退 base diff。新 `GitPort` 方法都是可选方法，stub 不实现 `baseDirtyEntries`/`snapshotBaseWip` 时按无脏改动/无快照处理，不实现 `snapshotUnsafePaths` 时跳过敏感/大文件预检。
15. **artifact 交付物 + 整 tip 验收。** `kind:"artifact"` 与 build/survey 共用 plan/spawn 状态机：`TowerComplete` 必须带非空 `keyArtifacts`（缺失 `missing-artifacts`），每项非空、规范化后为仓库内相对路径（拒绝绝对路径/盘符/`..`，去重）、在 `mission.scope` 内、在 `missionDiffBase..branchTip` 的 `changedFiles` 中、且在该 branch tip 上是 blob（`GitPort.isBlob?` 可选，真实 `createGitPort` 用 `git cat-file -t <rev>:<path> === "blob"`；stub 未实现时跳过），任一失败 `invalid-artifacts`；还校验 worktree HEAD 等于 branch tip（不一致 `tip-moved`）；build/survey 传非空 `keyArtifacts` 也返回 `invalid-artifacts`。成功时记录 `keyArtifacts`、`completionTip`（branch tip）和含 Key artifacts / `Completion tip` / 整 tip 验收说明 / 额外文件数的 `completionReport`，日志 `mission-completed` 带 `kind`/`keyArtifacts`。`TowerMission action:"accept"` 校验 artifact/completed/`acceptanceTip`/branch tip 未移动且等于 `completionTip` 后写 `acceptance:{acceptanceTip,acceptedAt,summary?}`（mission 的 `acceptance` 字段与 work-item criteria 的 string[] 共用，用 union 区分）并写 `artifact-accepted` 日志；新提交移动 tip 后 accept/merge 均 `tip-moved`，rebase 清除 acceptance。artifact merge 不查 review/waiver（独立 review 仅 advisory），门禁顺序：stale-base → 验收（`no-acceptance` → `tip-moved` → `completion-tip-mismatch`）→ out-of-scope → base-mismatch → repo-busy → base-dirty → `merge --no-ff`；旧 mission 缺 `kind` 仍按 `"build"`。

## 3. 目录与文件

- 入口：`src/index.ts`（`Plugin.define`，装配 15 个 `Tower*` 工具、`/tower` 命令、context hook、shell guard、lifecycle 事件）；`src/tools.ts` + `src/roles.ts`（工具 schema、owner/roster 校验、角色白名单；`TowerSend`/`TowerFinding` 为 tower/worker/reviewer/final reviewer 共享工具；`TowerMission` action 含 `accept`）。
- 核心：`src/mission.ts`（最大文件 ~3k 行，状态机与门禁：plan/spawn/complete/review/merge/rebase/teardown/status/finalize/reconcile/noteWakeFailure/sendMessage/recordFinding/inbox/accept 动作）；`src/store.ts`（`.tower/comms` 锁、原子写、事务回滚、state 恢复、review 历史 `reviews/history/`、`inbox/`、`findings/`）；`src/findings.ts`（结构化 `Finding` 类型、`validateFinding`、`validateFindings`、`formatFinding`）；`src/git.ts`（git 端口、`baseDirtyEntries`/`snapshotBaseWip`/`snapshotUnsafePaths`/`isSensitiveSnapshotPath`/`BaseSnapshotSensitiveError`/`isBlob`）+ `src/lease.ts` + `src/guards.ts`（merge/rebase 租约、手工 git 拦截）；`src/backoff.ts`（wake failure 分类与退避纯函数）、`src/transcript.ts`（transcript 格式化纯函数）。
- 命令：`src/mode.ts` + `src/command.ts`（`/tower on [base]|off|status|teardown|<base>`，`/tower on <base>` 等价 `/tower <base>`；`/tower status` 首行与 `TowerStatus` 工具 message 首行均为 `Tower: <mode> | base: <base> | owner: <owner>`（`<owner>` 纯 session ID 或 `none`，不带 active/idle 后缀），status 在 `inboxUnread > 0` 时显示 `inbox: N unread`）。
- 扩展：`src/work-item.ts` + `src/graph.ts`（WorkItem 校验、frontier/blocked/wave）；`src/importer.ts` + `src/ticket-close.ts` + `src/closeout.ts`（本地 JSON/markdown 导入、关票、final 报告）；`src/scope.ts`、`src/liveness.ts`（纯函数）。
- UI：`src/tui.tsx`（`session.panel` slot、prompt footer、`Ctrl+Shift+T`；只读）。
- 文档：`GLOSSARY.md`（术语，命名/写文档前先读）、`docs/ticket-graph.md`、`docs/work-item-importer.md` + `docs/examples/`、`README.md`。
- 测试/夹具：`test/`（`bun test`，420 个 / 28 文件）；`.scratch/tower-ticket-graph/`（冻结 spec + 票，**测试直接读取，勿删改**）；`.spike/`（隔离 profile 与 E2E 证据，gitignored）；`scripts/e2e/`（手工模型驱动 E2E，见该目录 README）；`scripts/local-load.mjs`、`scripts/*-smoke.mjs`。

## 4. 常用命令

```bash
bun install
bun run typecheck                  # tsc --noEmit
bun test                           # 420 pass / 28 files，约 120s
bun test test/mission.test.ts      # 单文件
bun test -t "merge refuses"        # 单用例
bun run test:tui-smoke             # 假 context 加载 TUI part，检查 slot/keymap
bun run test:ticket-graph-smoke    # 真实 renderer 验证 frontier/wave/review
bun run test:local-load            # 需先起隔离 server，见下
bun run test:ticket-graph-e2e      # 需隔离 server/model；用 opencode-go/deepseek-v4.1-flash
```

- 验证顺序：`bun run typecheck` → `bun test`（改 TUI 时加跑两个 smoke）。CI `publish.yml` 只在 GitHub Release 触发：校验 tag == `v<package.json version>` → `typecheck` → `bun test` → `npm publish --provenance`。`compat.yml` 每天（及手动）检查 npm 最新 `@opencode/plugin`/`@opencode/theme`，有新版则在 CI 用 latest 跑 `typecheck`/`bun test`/两个 smoke，失败或基线落后时自动维护 `compat` issue；运行时 OpenCode 版本超出 2.6.x 只告警（`[tower]` 日志与 `/tower status` 的 `warning:` 行）。
- 本地加载（在**测试项目**的 `opencode.jsonc`，不是 opencode 源码仓库）：

```jsonc
{ "plugins": ["E:/code/oc-plugin/Tower"] }
```

```bash
# TUI 内 /reload；未被监听的本地依赖改动后
opencode service restart
tail -f ~/.local/share/opencode/log/opencode.log   # 筛 role=server
```

- 隔离 profile 的本地加载 smoke：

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
- **门禁反例**：未 review 就 merge 被拒；out-of-scope 文件被拒；base 落后先 rebase；主 checkout 中被 merge 覆盖的文件有未提交改动时拒合并。
- **恢复**：运行中删 `state.json`，`TowerStatus` 报 state-lost/recovered；脏 worktree 在 teardown 时保留，`force` 才删；live agent 不可 force。
- **Windows**：路径含空格、反斜杠、CRLF 的仓库跑通同一套集成测试。

## 6. 已知缺口 / 陷阱（别当成已支持）

- artifact mission 已实现（`kind:"artifact"`、`keyArtifacts`、`TowerMission action:"accept"`、整 tip 验收、merge 无 review 门禁）；`Mission.acceptance` 同时承载 work-item acceptance criteria（`string[]`）和 artifact 验收记录（`{acceptanceTip,acceptedAt,summary?}`），以 `Array.isArray` 区分；`isBlob`、`deleteBranch` 是 `GitPort` 可选方法，未实现时分别跳过 blob 检查 / 跳过 branch 清理。
- `spawnBase` WIP 快照对当前存在的敏感命名文件和 >10 MiB 文件在 spawn 前及快照暂存前拒绝（`base-snapshot-sensitive`），但其他非 gitignored 的临时/本地配置仍会被快照，snapshot commit 会留在 mission 分支历史并随 merge 进入 base；`.tower`（任一路径段，大小写不敏感）与 gitignored 文件被排除；unmerged/dirty+detached/dirty+非 base 分别返回 `base-unmerged`/`base-mismatch`；snapshot 失败返回 `base-snapshot-failed`。没有独立 `worktree.add` 日志，`spawnBase` 记在 `mission-spawned` 日志；rebase 后 `spawnBase` 不再是祖先时自动回退 base diff（snapshot 文件会重新计入 mission diff/out-of-scope）；reviewer brief 仍以 `mission.base..tip` 展示 diff（包含 snapshot commit）；不带可选 `baseDirtyEntries`/`snapshotBaseWip`/`snapshotUnsafePaths`/`isBlob`/`deleteBranch` 的 stub 按无脏改动/无快照/跳过敏感大文件检查/跳过 blob 检查/跳过 branch 清理处理。
- `TowerMerge dryRun` 只覆盖 merge 前静态门禁，不预测 merge 冲突（冲突/`recovery-required` 仍只在真实 merge 时产生）；`mission.merge` 返回类型因此为 `ServiceResult<MergeResult | MergePrecheckResult>` union，直接读 `data.mission` 的消费方需先区分 `ready`/`mission` 字段。
- build review waiver 只覆盖 Tower 发起的无冲突 rebase；冲突解决、worker 手工 rebase、rebase 后新提交或手工改 branch tip 都不会豁免重审；artifact 不走 waiver 链，rebase 直接清除 acceptance。
- 结构化 findings 只在 review/final review/`TowerFinding` 接受 `{type,title,severity?,summary?,location?,details?,suggestedFix?}`（旧 string 仍兼容），未知 type/缺 title/额外字段返回 `invalid-findings`；`TowerFinding` 另要求非空 `details`（否则 `invalid-input`）；各文本字段上限 `MAX_FINDING_TEXT_LENGTH`（4000 字符），超长返回 `invalid-findings`；`formatFinding` 对非字符串且非合法对象防御性返回纯文本不抛。
- review 历史按 round 写 `reviews/history/<missionID>-r<round>.json`（同 round 覆盖幂等），损坏文件、非法 findings 元素或 round 与文件名不一致均跳过/备份；reviewer brief 只带最近最多 5 轮，`retryReview` 保持旧调用兼容；`review()` 的 `archiveReview` 为 best-effort，失败写 `review-archive-failed` 日志但不让已提交 review 失败。
- 精简 inbox：`TowerSend` 仅 active roster 成员可发，subject 上限 `MAX_SUBJECT_LENGTH`（200 字符）、body 上限 `MAX_BODY_LENGTH`（4000 字符），超长返回 `invalid-input`；消息落 `.tower/comms/inbox/<id>.json`，写 `inbox-sent` 日志并 best-effort 通知 owner（通知里的 body 截断到 500 字符并加 `…`）；`TowerMission action:"inbox"`/`"inbox-ack"` 由 owner 读取/确认（`messageID` 需安全文件名格式），inbox 列表最多返回最近 `MAX_INBOX_MESSAGES`（50）条（按 sentAt 升序），`total`/`unread` 仍为全量计数；`TowerFinding` 落 `.tower/comms/findings/<id>.json` 并写 `finding-recorded` 日志，不写 inbox、不通知。没有跨 workspace/广播/线程/自动唤醒。
- 损坏的 `state.json` / mission / review 文件会改名备份为 `*.corrupt-<timestamp>` 并跳过；state 备份失败且原文件仍在会抛 `tower-state-corrupt-unbacked` 而不恢复/覆盖；state 丢失/损坏恢复只回退 `mode:"off"` + mission 索引，base/owner/roster 仍丢失；死/过期锁通过 `<lock>.reap` 独占认领后复核再回收，活 pid 不按 mtime 回收，无法解析 pid/陈旧 reap 回退 mtime 30s；pid 复用仍可能误判为活锁。
- 插件 options 实际只读：`ticketGraph`、`autoSpawn`、`spawnRequiresDeps`、`reviewerTimeoutMs`、`maxRunning`、`workItemImporter`、`workItemSource`、`workItemPattern`、`workerModel`、`reviewerModel`、`reconcile`、`reconcileIntervalMs`（`src/index.ts`）；`maxRunning` 必须是正整数（默认 4），`reviewerTimeoutMs` 必须是有限正数（默认 300000），非法值忽略并打 `[tower]` warning；`workerModel`/`reviewerModel` 接受 `{ providerID, id, variant? }`（trim 后返回，纯空白 `variant` 视为未提供），非法值忽略并打 `[tower]` warning；`agent`/`model` 未暴露（`agent` 固定 `general`；未配置角色模型时回退 owner 当前 model）。
- `guards.ts` 拦截 `shell` 工具里的 `git merge|rebase` 字符串（Tower 开启且角色/租约不符时），并 best-effort 拦截破坏性命令：任意目录 `rm` 删除 `.tower`（大小写不敏感，`tower-rm`）；`git reset --hard`（`git-reset-hard`）与 `git clean -f -x`（`git-clean`）按命令段追踪 `cd`、解析 `git -C`/`--work-tree` 后的有效目标目录，仅当目标在 canonical 主 checkout 且不在 `.tower/worktrees/` 槽时拦截；递归解析 `bash -c`/`sh -c`/`eval`/`cmd /c`/`powershell -Command` 的嵌套命令（深度上限 8），tokenize 失败或 `git` 目标无法解析时对明显破坏性命令保守拦截；`git clean` 的 `-e`/`--exclude` pattern 不参与 flag 解析。session 目录查询失败时按非主 checkout 处理。不防 `git reset --soft`、删除非 `.tower` 路径的 `rm`，也不解析任意破坏性 shell 脚本；worktree 不是安全边界。`withGitLease` 在插件实例内串行执行写操作，lease 绑定持有它的 session。
- 与 Kimi Tower 的差距（完整 inbox/findings 路由、并发/限流、bashGuard 等）尚无落盘文档；对齐前先读 `E:\code\kimi-code\packages\agent-core-v2\src\features\tower\`。
- 最终 review 的 acceptance 列表由 `finalAcceptance` 从 work-item 的 `acceptance`（非空字符串）合成，mission 无 acceptance 时用 title + 非空 task 文本兜底。reconcile 的 `pendingGaps`/`alertedGaps` 只在进程内存：重启后同一 gap 需重新连续两 tick 确认、`alertedGaps` FIFO 上限也重置；成功的状态推进经 `noteProgress()` 同时清空它们与 autoWake 退避状态。merge 在 `git merge --no-ff` 之后重读 mission branch tip，若合并期间 branch 前进则写 `merge-advanced` 日志并返回 `tip-moved`（提示先 `TowerRebase`，artifact 再 accept / build 再 review），不标 `merged`。

## 7. 行为边界

- ✅ 允许：读 Kimi 源码/文档；改本目录插件代码与测试；在临时仓库运行 git；本地加载插件调试。
- ⚠️ 需确认：在用户真实仓库初始化/合并/改 base；删除 `.tower/` 或 worktree；`force` 清理；改插件 id / 公开 API；发布 npm；一次 spawn 超过 4 个 agent；直接复制 Kimi 代码（MIT，保留声明）。
- ⛔ 禁止：修改 `E:\code\kimi-code`；import Kimi 内部模块；手改 `.tower/comms/`；绕过 merge/rebase 门禁；agent 自行开启 Tower；在非测试仓库执行破坏性 git；把 worktree 当安全边界或提交密钥。
