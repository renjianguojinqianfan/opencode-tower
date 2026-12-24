# AGENTS.md - Tower

> 本文件是 Tower（OpenCode V2 多 agent 协作插件）的 Agent 操作手册。深层状态机与门禁契约见 `docs/protocol-invariants.md`，不重复全局 `~/.agents/AGENTS.md` 的工作循环纪律。

## 1. 快照

- **是什么**：把 Kimi Code Tower 模式独立移植成 OpenCode V2 插件（TypeScript ESM，`package.json` exports 直接发布 `src/index.ts` 与 `src/tui.tsx`）。main session 作主控，worker 在独立 git worktree + branch 执行，独立 review 后由 Tower 门禁合并回本地 base。
- **已实现**：build / 只读 survey / artifact 三类 mission，review 绑定 tip 与 clean-rebase waiver，reconcile 自动唤醒与退避、死亡诊断、`spawnBase` WIP 快照、精简 inbox / 结构化 findings、可选 ticket-graph / WorkItem 导入与本地关票、只读 TUI 面板。
- **环境与事实源**：Windows + bash；`@opencode/plugin` 基线 `^2.6.7`（lockfile 实装 2.6.7），`TESTED_OPENCODE_VERSION` 当前 `2.6.7`（仅按 `2.6.x` minor 区间告警）。Kimi 行为只读参考 `E:\code\kimi-code\packages\agent-core-v2\src\features\tower\`；改代码前先读 `GLOSSARY.md` 与 `docs/protocol-invariants.md`。

## 2. 硬规则（踩过的坑，改前必读）

以下编号沿用历史规则，完整门禁顺序、算法与 reason 细节见 `docs/protocol-invariants.md`。

1. **只用公开 API**：禁止 import 或照搬 `E:\code\kimi-code` 内部模块（仅只读参考），否则宿主一升级内部实现就整体失效。
2. **固定 `general` agent**：`AgentEditor` 无 `add`，也不允许用 `update` 改全局 agent 伪造角色；worker/reviewer 入口硬编码 `agent: "general"`，角色提示靠 brief + `context` hook，隔离靠 session 权限。
3. **角色隔离靠 session permission deny，不靠 `context` hook 藏工具**：工具注册表按 location 隔离，且 `event.tools` 只有内置工具看不到插件工具；每个 `Tower*` 工具必须校验 `context.sessionID`，跨 location 状态只从主 checkout 的 `.tower` 磁盘读。
4. **`.tower/comms` 是唯一协议事实源**：写入必须加锁 + 临时文件原子 rename，从 `ctx.location.project.canonical` 解析；禁止手改协议文件或绕过门禁手工 merge/rebase，否则 mission/review/tip 绑定脱节。
5. **merge 的 base/branch 规矩**：base 须为本地 branch、主 checkout 在其上、被覆盖文件无未提交改动；内置 `ctx.worktree.create` 只建 detached HEAD（`branch` 是起始 ref，`from` 是源目录），mission branch 要自己 switch 并 refresh。merge 门禁顺序以 Kimi `protocol/missionGate.ts` 为准；`TowerMerge dryRun` 只读复用同一 `evaluateGates`（不取写租约、不 merge、不预测冲突），非 dryRun 的 `toResult` throw 契约不变。
6. **拒绝是契约，失败恢复优先**：`stale-base`/`tip-moved`/`out-of-scope`/`base-dirty`/`deps-unmerged`/`recovery-required`/`model-unavailable` 等结构化 reason 不可泛化；冲突 rebase/merge abort 后必须验证现场恢复，失败返回 `recovery-required` 且不改 mission。
7. **一个 workspace 一个 owner，只能用户开启**：`/tower`（`/tower on [base]` 或 `/tower <base>`）是唯一开启入口；owner session ID 持久化到磁盘 + 锁，跨会话接管释放 roster，agent 绝不能自行开启。
8. **worktree worker 必须用 top-level session**：OpenCode 规定 `session.create({ parentID })` 强制 child 在 parent location（忽略 `location`），因此 worker 在 worktree 建 top-level session；插件必须在 worktree location 也可见（全局配置或提交到样例仓库），否则 worker 拿不到 `Tower*` 工具。
9. **`session.wait` 只保证 idle 不保证成功**：判活按 `src/liveness.ts`（`busy > idle` 且 `busy >=` 本实例加载时间，查询失败默认 alive）；server 重启不会自动 resume 卡死的 worker，用 `TowerMission action:"resume"` 恢复。
10. **版本对齐**：`@opencode/plugin` 与目标 `opencode` 基线同步升级；新 API 先查官方文档与类型，升级后重跑 typecheck/test/smoke。
11. **survey 零改动、noop merge**：`kind:"survey"` complete 要求相对 diffBase（base 或 spawnBase）零改动且 HEAD==branch tip；merge 不查 review/stale/out-of-scope、不跑 `git merge`，直接 noop 标 `merged`。旧 mission 缺 `kind` 按 `build`。
12. **只有 Tower 发起的无冲突 rebase 豁免 build 重审**：冲突手解、手工 rebase、rebase 后新提交或改 tip 都须重审；artifact 不走 waiver，rebase 直接清 `acceptance`。
13. **reconcile / 唤醒 / 死亡诊断有状态机约束**：两 tick 确认 gap、owner 缺失/忙碌/查询失败跳过、退避/暂停跳过保留 pending、成功状态推进或 owner `execution.succeeded` 经 `noteProgress()` 清退避；Tower 主动 interrupt 前先写 `expectedInterrupt` 避免误记死亡，死亡标记在重新激活时清除。
14. **`spawnBase` 快照契约**：排除 `.tower`（任一路径段）与 gitignored 项；unmerged、dirty+非 base/detached 分别拒 `base-unmerged`/`base-mismatch`；当前存在的敏感命名或 >10 MiB 文件在预检和快照暂存前（同一份 dirty 列表）拒 `base-snapshot-sensitive`，绝不静默漏掉；快照不改主 checkout/index/HEAD。新增 `GitPort` 方法一律做成可选方法并保持 stub 回退语义。
15. **artifact 整 tip 验收**：`TowerComplete` 带 `keyArtifacts`（仓库内相对路径、scope 内、diff 内、tip 上是 blob）并记 `completionTip`；`TowerMission action:"accept"` 绑定 `acceptanceTip` 验收，tip 移动或 rebase 后失效；artifact merge 不查 review 而查验收。

## 3. 目录结构

| 路径 | 内容 / 用途 |
| --- | --- |
| `src/index.ts`、`src/tools.ts`、`src/roles.ts` | 插件入口（15 个 `Tower*` 工具、`/tower` 命令、hook）、schema/owner 校验、角色白名单 |
| `src/mission.ts`、`src/store.ts` | 状态机与门禁（约 3.4k 行）；`.tower/comms` 锁、原子写、事务与损坏恢复 |
| `src/git.ts`、`src/lease.ts`、`src/guards.ts` | Git 端口与 `spawnBase` 快照；git 写租约；shell merge/reset/clean 拦截 |
| `src/mode.ts`、`src/command.ts`、`src/tui.tsx` | `/tower` 模式与命令解析（状态首行摘要）；只读 TUI 面板/footer/快捷键 |
| `src/graph.ts`、`src/work-item.ts`、`src/importer.ts`、`src/closeout.ts`、`src/ticket-close.ts` | 可选 ticket-graph、frontier/wave、WorkItem 导入与本地关票/收尾 |
| `test/`、`docs/`、`.scratch/tower-ticket-graph/` | 测试（426 个 / 28 文件）；文档（含 `docs/protocol-invariants.md`）；冻结测试夹具（**测试直读，勿改勿删**） |

## 4. 常用命令

```bash
bun install
bun run typecheck                  # tsc --noEmit
bun test                           # 426 pass / 28 files，约 90–120s
bun test test/mission.test.ts      # 或 bun test -t "<用例名>"
bun run test:tui-smoke && bun run test:ticket-graph-smoke
bun run test:local-load            # 需先起隔离 profile 的 opencode serve
bun run test:mock-e2e              # 零模型额度：本地 mock 模型 + 隔离真 server E2E（自启停）
bun run test:model-smoke           # 真模型最小 smoke（默认 deepseek/deepseek-v4-flash，预算封顶失败一次即停）
bun run test:ticket-graph-e2e      # 模型驱动 E2E，需隔离 server 与可用模型额度
```

- 本地加载：在**测试项目** `opencode.json` 写 `{ "plugins": ["E:/code/oc-plugin/Tower"] }` 后 `/reload`（或 `opencode service restart`）。OpenCode 对未 pin 的 npm 插件缓存不自动刷新，验证新版用本地源码路径或 pin 版本。隔离 profile 用独立 `XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`OPENCODE_DB` 起 `opencode serve --hostname 127.0.0.1 --port 4099`，再带 `OPENCODE_SERVER` 和 server password 跑 `test:local-load`。
- 发布走 `chore/release-x.y.z` PR 改 `package.json` version 后打 tag `v<x.y.z>` + GitHub Release 触发 `publish.yml`（校验 tag==version → typecheck/test/两个 smoke → `npm publish --provenance` OIDC）。`compat.yml` 每日对最新 `@opencode/plugin`/`@opencode/theme` 做兼容巡检。

## 5. 完成定义

- **机械门禁**：`bun run typecheck` 与 `bun test` 全绿（新增行为/校验先写失败测试）；改 TUI/frontier 时两个 smoke 全绿。改了契约、reason 或配置同步 `README.md`、`CHANGELOG.md`、`GLOSSARY.md` 与本文 / `docs/protocol-invariants.md`。
- **真实端到端与跨 location**：临时 git 仓库跑 `/tower on` → 2–4 个并行 mission → review → merge（断言 base 历史、mission 状态、无残留 worktree）；主 checkout 与 worktree 两插件实例共享 `.tower`、worker 跨 location 调 `TowerComplete`、server 重启后恢复/判死符合预期；门禁反例（未 review 拒 merge、out-of-scope、stale-base、base-dirty 碰撞）、`state.json` 丢失/损坏恢复、脏 worktree teardown 保留与 `force` 限制、Windows 空格/反斜杠/CRLF 路径矩阵一并覆盖（细节见 `docs/protocol-invariants.md`）。
- **模型额度闸门**：`scripts/e2e/` 真模型 E2E（含 `test:model-smoke`）需隔离 profile 与模型额度，跑前先说明成本并确认模型可用（此前发生过月度额度耗尽）；`test:model-smoke` 预算/硬超时封顶且失败一次即停不重试；未跑或未过须在 PR 与最终汇报中如实标注。

## 6. 行为边界

- ✅ 允许：只读 Kimi 源码/文档；改本目录插件代码、测试与文档；在临时测试仓库运行 git；本地隔离加载插件调试；按用户授权走分支 + PR 流程。
- ⚠️ 需确认：在用户真实仓库初始化/合并/改 base；删除 `.tower/` 或 worktree；`force` 清理；改插件 id / 公开工具契约；推 tag / 发布 npm；PR 合并（除非用户已明确预先授权合并）；一次 spawn 超过 4 个 agent；删除非本次创建的遗留分支；直接复制 Kimi 代码（MIT，保留归属声明）。
- ⛔ 禁止：修改 `E:\code\kimi-code`；import Kimi 内部模块；手改 `.tower/comms/`；绕过 merge/rebase 门禁手动合并；agent 自行开启 Tower；在非测试仓库执行破坏性 git；把 worktree 当安全边界或提交密钥；未经用户要求 commit 根目录 `HANDOFF-*.md`。

## Agent skills
### Issue tracker
Issues and specs are tracked in GitHub Issues on `renjianguojinqianfan/opencode-tower` via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels
Five default triage label strings (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs
Single-context layout (`GLOSSARY.md` at repo root, ADRs in `docs/adr/`). See `docs/agents/domain.md`.
