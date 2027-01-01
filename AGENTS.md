# AGENTS.md - Tower

> OpenCode V2 多 agent Tower 插件操作手册。工作循环、安全与最小改动纪律见全局规则，本文件不重复。

## 改动前按主题读对应文档

- 术语查 `GLOSSARY.md`，命名用表中词条、不用其 `_避免_` 别名；插件 API 只认 `package.json` 依赖与 `node_modules/@opencode/plugin` 公开类型。
- 按改动主题读 `docs/protocol-invariants.md` 对应小节，读相关小节即可，不必通读全文。
  - 工具隔离、session 权限、`general` agent、worktree session 创建：§1
  - `.tower/comms` 写入与锁、owner 与接管、通用拒绝契约：§2
  - merge、rebase、review 门禁顺序、`dryRun`、survey、artifact：§3
  - `spawnBase` 快照、敏感大文件拦截、`GitPort` 可选方法：§4
  - 判活、reconcile 退避、死亡诊断、生命周期事件：§5
  - findings、review 历史、inbox：§6
  - `guards.ts` shell 拦截、options 白名单、CI、发布与 compat：§7
  - spawn 模型优先级、单次 `model`、frontier 与 merge 后推进：§8

## 不可碰的红线

- 只用公开插件 API。`E:\code\kimi-code` 只读，不 import、不修改。
- `.tower/comms` 是唯一协议事实源，写入走 `TowerStore` 事务与原子写。禁手改协议文件，禁手动 git merge 或 rebase 绕过 Tower 工具。
- Tower 只能由用户 `/tower` 开启。worker 与 reviewer 固定 `agent: "general"`，角色隔离只用 session permission deny。
- worktree worker 建 top-level session，不传 `parentID`，且插件在 worktree location 必须可见。
- 结构化拒绝 `reason` 不泛化。冲突 abort 后验证现场恢复，失败返回 `recovery-required`。
- `.scratch/tower-ticket-graph/` 是测试直读的冻结夹具，不改、不删。

## 验证与边界

- `bun run typecheck`（含本文件预算检查）与 `bun test` 必须全绿；其余命令查 `package.json`。改 TUI 或 frontier 另跑 `bun run test:tui-smoke && bun run test:ticket-graph-smoke`。
- 改 spawn、merge、frontier、模型或跨 location 行为跑 `bun run test:mock-e2e`（零模型额度）。花模型额度的测试先确认模型与额度并说明成本；未跑或未过在汇报中写明。
- 运行中的 OpenCode 直接热加载本仓库源码；改动放独立 worktree，门禁通过后 ff 合并，live 目录保持干净。隔离 CUA 验收用 skill `tower-cua-verify`。
- 删 `.tower` 或 worktree、`force` 清理、推 tag、发 npm、合并 PR 前须有用户明确授权。改契约或 reason 同步 `README.md`、`CHANGELOG.md` 和 `docs/protocol-invariants.md`。
- 需要操作 issue 或打 triage 标签时读 `docs/agents/issue-tracker.md` 和 `docs/agents/triage-labels.md`。
