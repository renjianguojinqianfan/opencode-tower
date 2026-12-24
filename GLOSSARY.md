# Tower

Tower 是 OpenCode V2 插件：主会话作控制塔，把目标拆成 mission；worker 在独立 git worktree 执行，reviewer 审查，Tower 通过门禁后合并回本地 base。

## 术语

### 角色与会话

**Tower 模式（Tower mode）**：
仅由用户通过 `/tower` 开启的 per-workspace 状态；它给主会话增加 Tower 指令和工具，但不改变主会话的 agent。
_避免_：Tower agent、全局模式

**Tower 会话（Tower session）**：
拥有 Tower 模式、充当控制塔的用户主会话。
_避免_：orchestrator、main agent

**Worker 会话（Worker session）**：
mission worktree 中的 top-level 会话，只执行一个 mission。
_避免_：subagent、child session

**Reviewer 会话（Reviewer session）**：
detached review worktree 中的 top-level 会话，针对一个 review round 审查一个 mission tip。
_避免_：review agent、worker

**Top-level 会话**：
没有 parent 的会话；它的 location 可以是任意 workspace 目录。
_避免_：primary session

**Child 会话**：
用 `parentID` 创建的会话；它的 location 强制等于 parent 的 location。
_避免_：subagent session

**Primary agent**：
用于运行主会话、可被选为默认 agent 的 agent 模式。
_避免_：main agent

**Subagent 模式的 agent**：
文档中用于通过 `subagent` 工具启动 child 会话的 agent 模式。该模式本身不决定会话拓扑。
_避免_：worker

### Mission 与门禁

**Mission**：
一个工作单元，包含 kind、scope、deps、tasks、status、branch、worktree、owner 和 context。
_避免_：task、job

**Mission kind**：
`build`（代码 diff + 独立 review）、`survey`（只读、零改动、merge noop）或 `artifact`（提交交付物 + 整 tip 验收）。
_避免_：type

**Artifact mission**：
`kind: "artifact"` 的 mission：worker 提交交付物并在 `TowerComplete` 带非空 `keyArtifacts`（仓库内相对路径、在 scope 内、在 branch diff 中、tip 上是 blob）；controller 用 `TowerMission action:"accept"` 把 `acceptance.acceptanceTip` 绑定到 `completionTip` 验收整个 tip。新提交移动 branch tip 或 `TowerRebase` 更新 `completionTip` 后旧验收失效（rebase 清除 `acceptance`，需重新 accept）；merge 门禁不要求 review，独立 review 仅 advisory。
_避免_：asset mission、artifact approval

**Base**：
Tower 把 mission 合并回去的本地分支。
_避免_：main、target branch

**Tip**：
mission 分支末端的 commit SHA。
_避免_：head

**Review**：
绑定到具体 tip 的结论；对 build mission，只有 `clean` 且 `merge` 才批准；对 artifact mission，独立 review 只是 advisory，merge 门禁要求的是 tip 绑定的 artifact acceptance。
_避免_：approval

**Merge gate**：
合并 mission 分支前按顺序检查的前置条件集合；artifact mission 用 tip 绑定的 acceptance 替代 build 的 clean review / waiver 检查。
_避免_：review gate

**Merge 预检（merge dryRun / precheck）**：
`TowerMerge` 带 `dryRun: true` 的只读门禁检查：按 merge gate 同一顺序返回 `{ ready, blocks: [{ reason, message }] }`（首个阻塞项，reason 字符串不变），不执行 merge、不取写租约、不改状态，也不预测 merge 冲突。
_避免_：试合并、自动 merge

**Deps**：
mission 依赖，始终阻止 merge，也始终阻止 `TowerSpawnFrontier` 启动。只有打开 `spawnRequiresDeps`（ticket-graph 模式默认打开）时才阻止直接 spawn。
_避免_：blockers

**Blocker**：
阻止 merge 的未解决 mission note；它不是依赖。
_避免_：deps

**Spawn**：
创建 mission worktree/branch 及其 worker 会话。
_避免_：launch

**单次模型覆盖（overrideModel）**：
`TowerSpawn` 单次传入的显式 `model`（`{ providerID, id, variant? }`），只作用于本次新建的 worker 会话，并在 spawn 成功后持久化为 `mission.model` 供后续 spawn 复用；不影响 `resume`、review 返工或冲突交还复用的原会话。优先级为「单次模型覆盖 > `mission.model` > `workerModel` > owner 当前模型 > 默认模型」。形状非法或目录预检明确不可用时分别以 `invalid-input` / `model-unavailable` 拒绝且不产生 spawn 资源。
_避免_：全局切模型、provider/id 字符串简写

**Spawn base（spawnBase）**：
spawn 时主 checkout 有未提交改动（排除 `.tower` 与 gitignored 文件）而生成的 WIP snapshot commit；mission 分支以它为第一个 commit，它只是基础提交，不算 mission 自身提交，主 checkout/index/HEAD 保持不变。若 dirty 路径含敏感命名文件（`.env`/非 example `.env.*`、私钥/证书扩展名等）或超过 10 MiB 的单文件，spawn 在快照前以 `base-snapshot-sensitive` 拒绝，绝不静默漏掉文件。
_避免_：base snapshot、WIP branch

**Worktree**：
专属于一个 mission 的 Git worktree，或一个 detached review worktree。
_避免_：sandbox

**Workspace**：
拥有一个 `.tower` 状态、最多一个 Tower owner 的 canonical 项目根目录。
_避免_：project

**Owner**：
记录为某个 workspace 唯一控制者的 Tower 会话 ID。
_避免_：lock

**Roster**：
从会话 ID 到 role、mission、status 的持久化映射。
_避免_：session list

**State**：
作为协议事实源的 `.tower/comms` 文件。
_避免_：storage

**死亡诊断（Death diagnostics）**：
会话 `failed` / `interrupted` 时写在 roster 上的 `diedAt` / `deathStatus` / `deathReason`；重新激活时清除。
_避免_：crash log

**Reconcile 巡检**：
canonical location 插件实例按间隔扫描 mission/review/roster，找出 worker/reviewer 已结束但未完成或已死亡的 gap；两 tick 确认后才唤醒 owner。
_避免_：watchdog、health check

**Auto-wake**：
reconcile 确认 gap 后通过 synthetic 消息唤醒空闲 owner；不代替 ack，也不直接恢复 worker。
_避免_：auto-resume

**Wake backoff**：
owner 自动唤醒后的执行因 provider overload 或 quota 失败时，按指数退避推迟下一次自动唤醒。
_避免_：retry delay

### Findings、历史与 Inbox

**Finding（结构化 finding）**：
review、final review 或 `TowerFinding` 记录的结构化问题，字段为 `type`（`bug` / `improve` / `vuln` / `idea`）、`title` 及可选 `severity` / `summary` / `location` / `details` / `suggestedFix`；旧字符串 finding 仍兼容，展示时用 `formatFinding`。
_避免_：note、comment

**Review history（review 历史）**：
每轮完成 review 的归档文件 `.tower/comms/reviews/history/<missionID>-r<round>.json`；下一轮 reviewer brief 带最近最多 5 轮。
_避免_：review log、audit trail

**Inbox**：
`.tower/comms/inbox/*.json` 中由 active roster 成员通过 `TowerSend` 发给 Tower controller 的消息；controller 用 `TowerMission action:"inbox"` 读取、`action:"inbox-ack"` 确认。
_避免_：chat、mailbox

**Recorded finding**：
`TowerFinding` 写入 `.tower/comms/findings/*.json` 的结构化 finding 记录；不写 inbox、不通知 controller。
_避免_：inbox message、review finding

