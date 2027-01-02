# Ticket-graph 模式

Ticket-graph 模式是 Tower 现有 build runtime 的可选扩展。它直接接收中性的依赖图；不需要 skill、issue tracker 配置、GitHub 或 Linear 集成。默认关闭，因此手动 `TowerPlan` / `TowerSpawn` 行为不变。

## WorkItem 契约

```ts
type MissionKind = "build" | "survey" | "artifact";

interface WorkItem {
  id: string;
  title: string;
  kind?: MissionKind;
  deps?: string[];
  acceptance: string[];
  scope: string[];
  context?: string;
}
```

`id`、`title`、`acceptance` 和非空 `scope` 必填；`kind` 可选（`"build"` / `"survey"` / `"artifact"`），默认 `"build"`。Tower 在预览或应用前校验整张图：ID 必须唯一，依赖必须存在，拒绝自依赖和环，acceptance 不能为空，scope 不能缺失或为空。Tower 从不推断 scope。

Survey mission（`kind: "survey"`）只读：`TowerComplete` 跳过 `no-commits`，要求相对 diffBase（base 或 spawnBase snapshot）零改动且 worktree HEAD 与 mission branch tip 一致（有改动返回 `read-only-survey`，tip 不一致返回 `tip-moved`）；`TowerMerge` 不查 review/stale-base/out-of-scope/base-dirty、不执行 `git merge`，统一把 `mergedTip` 记为当时的 base tip 并写日志 `noop:true`。Survey 不参与 review（`requestReview` 返回 `not-reviewable`）和 rebase（`TowerRebase` 返回 `not-rebasable`）。

Artifact mission（`kind: "artifact"`）要求 `TowerComplete` 带非空 `keyArtifacts`（仓库内相对路径，在 scope 内、在 diff 中、tip 上是 blob），由 controller 通过 `TowerMission action:"accept"` 将 `acceptanceTip` 绑定到 `completionTip` 验收整个 tip；merge 不要求 review（独立 review 仅 advisory），新提交或 rebase 后需重新 accept。

控制端先不带 `apply` 调用 `TowerPlanItems`，得到完整 mission 预览且不写状态。预览只做中性的 WorkItem 图校验：不枚举现有 mission，也不检查 git branch。Mission-ID 和 branch 归属检查只在 `apply: true` 时进行。`apply: true` 在一个加锁事务里把每个 WorkItem 写成 mission。Acceptance 条目变成 mission tasks；deps、scope、context 和原始 `ticketID` 保留。任何校验或持久化失败都不会留下部分 plan。

## 本地输入

V1 支持内联 items，以及可选的本地 JSON/markdown 导入。Importer 默认关闭，插件 setup 期间不读取文件系统。配置与格式见 [work-item-importer.md](work-item-importer.md)。`to-tickets` 只是中性契约的一个示例 producer，不是必需工具或目录约定。

## Frontier 与兼容性

`TowerSpawnFrontier` 只启动依赖为 `merged` 或 `abandoned`、且 scope 与 active mission 不冲突的 planned mission。它返回 `ready`、`spawned`、`skipped`、`blocked` 列表。ticket-graph 模式下直接调用 `TowerSpawn` 时，scope 与 active mission 重叠也会返回 `scope-busy`。同时处于 `active` 的 mission 达到 `maxRunning`（默认 4）时，`TowerSpawn` 返回 `max-running`，`TowerSpawnFrontier` 与 `autoSpawn` 把剩余 ready mission 记入 `skipped`（reason `max-running`）。Scope 冲突和未满足依赖会在 `TowerStatus` 和 TUI 中显示为 blocked reason；依赖深度显示为 `wave`。

`TowerMerge` 的依赖门禁是原有 Tower 兼容行为。直接 `TowerSpawn` 只在打开 `spawnRequiresDeps` 时检查依赖；ticket-graph 模式默认打开。`TowerSpawnFrontier` 在 ticket-graph 与普通模式下均可用，并且总是检查依赖和 active scope 冲突。默认 build 模式仍可经直接 `TowerSpawn` 提前 spawn 依赖未满足的 mission，但不能在依赖满足前 merge。merge 后 `advanceAfterMerge` 在所有模式下都返回 `newlyReady` 并通知 owner，但自动 spawn 仅在 `ticketGraph && autoSpawn` 同时成立时执行。`TowerPlanItems { apply: true }` 仍仅限 ticket-graph 模式。

每个 worker 仍在自己的 git worktree 和 branch 中运行。完成绑定到精确 tip，独立只读 reviewer 必须返回 `clean`，`TowerMerge` 在执行 `git merge --no-ff` 前应用现有 review、scope、dependency、stale-base 和 dirty-base 门禁。Review waiver 只覆盖 build mission 且仅限 Tower 发起的无冲突 `TowerRebase`（记录 `rebaseWaivers` 链，merge 日志 `review_waived:"yes"`）；冲突解决、worker 手工 rebase、rebase 后新提交或手工改 branch tip 都不会豁免重审（`tip-moved`）。Survey mission 不走 review/waiver 流程，直接按零改动 noop 合并。

## 事件驱动生命周期

Tower 注册 `session.hook("experimental.idle")` 接收 idle 通知，也监听 `session.idle`、`session.execution.failed` 和 `session.execution.interrupted` 事件。这些信号更新现有 roster 和 mission 状态；Tower 不新增轮询循环。Steering、resume 和 review retry 使用 `delivery:"steer"`，让运行中的会话在下一个 step 边界收到指令。

如果无法注册 experimental idle hook，Tower 会记录 warning 并回退到 execution events。如果 event streaming 也不可用，现有 liveness inspection 仍是回退：查询失败和未知状态视为 alive，绝不判死；控制端可以检查或显式 resume 会话。

## 最终集成审查

最终集成审查不依赖 ticket-graph 模式，默认 build 模式与 ticket-graph 模式使用同一套流程。每个 mission 都进入 `merged` 或 `abandoned` 后，调用 `TowerFinalize { target: "<branch>" }`。Tower 检查 canonical integration checkout 干净、在记录的 base 上且正好处于其 tip；还要求 target 分支存在，且其 tip 是 integration base 的祖先。存在 open mission、checkout 脏或分支不对、target 不是祖先时，都会拒绝且不创建 reviewer。

最终 reviewer 是 canonical integration checkout 上的全新只读会话。它用 `git diff <target>..<base>` 对照所有 mission acceptance criteria 审查，并通过仅限 pending reviewer 的 `TowerFinalReview` 工具提交 `clean` 或 `hold`。Tower 不从 prompt 文本推断成功。`TowerStatus` 暴露持久化的 `finalReview`，包括 target/tips、verdict、findings、reviewer 和关票状态。

`clean` verdict 只会关闭来自 ticket（带 `ticketID`/`source`/`ticketSource`）的已 merge mission 的本地票，并返回包含 merged/abandoned mission、findings 和 ticket 结果的报告。Abandoned mission 的票保留，不记为 closed。普通 build mission 不会走 ticket closeout，也不会被标记 `ticketStatus:"closed"`，在报告 `tickets` 中输出为 `{ missionID, status: "retained" }`（不伪造 `ticketID`）。默认 Tower 在每个 ticket-backed merged mission 上记录 `ticketStatus:"closed"`；如果 mission 来自 canonical 项目 checkout 内的 markdown 文件，还会原子地把该文件匹配的 `# id:` 或 `## id:` section 改为 `Status: closed`，并保留标题级别、字段格式和换行风格。JSON 导入和非 markdown 来源在 V1 只关闭 mission 元数据。本地集成可以向 `createMissionService` 注入 `TicketCloseAdapter`；它接收 `ticketID`、`missionID`、`target`、`integrationTip`、`source` 和确定性的 `idempotencyKey`，并且必须遵守该 key。每个票在自己的事务中关闭。如果 adapter 失败，clean verdict 仍持久化，重试 finalize 只补关未关闭的票。

重复 finalize 是幂等的：pending review 复用其 reviewer，已完成的 clean review 只补关未关闭的票，`ticketsClosed` 已为 true 时直接返回（不重写 state、不追加 `final-tickets-closed` 日志），hold review 保持 hold 且不关票。Clean review 容忍它自己的 closeout 写出的 ticket 文件改动；无关的 dirty 文件仍会拒绝 finalize。target 或 integration tip 改变会开始新的 final review，同时保留已关闭的 mission ID。

## Standalone 回归守卫

`test/ticket-graph-standalone.test.ts` 用没有 `skill` API 的 context 加载真实 server 插件，执行 `/tower on`，验证手动 `TowerPlan` 可用、普通模式下 `TowerPlanItems` 应用（`apply`）拒绝 `ticket-graph-off`，以及 ticket-graph 模式下不依赖票模板的中性 `items` 可通过 `TowerPlanItems` 预览（不写状态）和应用（写入 mission 及 deps/context），以运行时行为验证核心路径不依赖 skill 或 `.scratch` 约定。票模板词汇（如 `Blocked by`）的解析与格式校验由 `test/ticket-graph-to-tickets.test.ts` 覆盖，核心规划不依赖可选 to-tickets producer fixture 由 `test/ticket-graph-importer.test.ts` 覆盖。

运行机械检查：

```bash
bun run typecheck
bun test
bun run test:tui-smoke
bun run test:ticket-graph-smoke
```
