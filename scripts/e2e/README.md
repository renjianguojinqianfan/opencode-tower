# Tower 端到端驱动脚本

这些是手动端到端检查，**不属于** `bun test`；除零模型额度 mock E2E 外，模型驱动检查需要运行中的 OpenCode server 和支持工具的模型。每次改动仍以确定性的单元/集成测试套件为准：

```bash
bun run typecheck
bun test
bun run test:tui-smoke
```

## 前置条件

1. 启动一个隔离 server，其配置加载本 package：

```bash
XDG_CONFIG_HOME=$PWD/.spike/standalone/profile/config \
XDG_DATA_HOME=$PWD/.spike/standalone/profile/data \
OPENCODE_DB=$PWD/.spike/standalone/profile/opencode-e2e.db \
  opencode serve --hostname 127.0.0.1 --port 4099
```

Server 会把 `server password ...` 打印到日志；把它作为 `OPENCODE_PASSWORD` 传入。Server 配置必须启用插件和一个 provider。
2. 使用 `opencode-go/deepseek-v4.1-flash`（项目验证模型），不要用 `deepseek/deepseek-flash`。

通用环境变量：

| 变量 | 含义 | 默认值 |
|---|---|---|
| `OPENCODE_SERVER` | server base URL | `http://127.0.0.1:4099` |
| `OPENCODE_PASSWORD` | server password（必填） | — |
| `TOWER_MODEL` | 传给 driver 的 model id | `opencode-go/deepseek-v4.1-flash` |
| `TOWER_BUDGET_USD` | 每阶段预算保护 | `0.3` |
| `TOWER_PROJECT` | 用于默认路径的 package 根目录 | 本文件上两级 |
| `TOWER_EVIDENCE_DIR` | T1–T4 evidence 目录 | `.spike/e2e` |
| `TOWER_EVIDENCE` | permission/packed evidence 文件 | `.spike/<check>/evidence.json` |
| `TOWER_RESTART_DIR` | restart 状态/结果目录 | `.spike/restart` |
| `BUN_EXE` | sample 测试使用的 Bun 可执行文件 | Windows 上从 APPDATA 解析 |

Evidence 文件保存在 `.spike/` 下，并由 git 忽略。

## Ticket-graph E2E

`ticket-graph.mjs` 会自己创建临时 git 仓库和隔离 OpenCode profile/server，因此绝不使用用户的普通 OpenCode profile 或数据库。临时仓库路径包含空格，从 CRLF fixture 开始，并使用参数数组形式的 git 命令。隔离 server 加载本 workspace 插件，并启用 `ticketGraph`、`autoSpawn` 和 `workItemImporter`。

```bash
OPENCODE_API_KEY=... node scripts/e2e/ticket-graph.mjs
# 或：bun run test:ticket-graph-e2e
```

可选筛选器是 `--primary-only` 和 `--markdown-only`。`OPENCODE_EXE` 可以指向原生 OpenCode 可执行文件；Windows 上默认使用 `APPDATA` 下的全局 npm 安装。`TOWER_E2E_BUDGET_USD` 默认 `2`，`TOWER_E2E_TIMEOUT_MS` 每次等待默认 `900000`。Evidence 写入 `.spike/ticket-graph-e2e/evidence.json` 和 `server.log`。

当前状态（2026-12-21）：**passed**，0.2.0 发布前在 main 上重跑。Primary 四 mission 图和可选 markdown importer 运行都完成了 preview/apply/frontier、独立 review、stale-base rebase/re-review/merge、fixture tests、final review、本地关票和 teardown。脚本为 fixture tests 解析 `BUN_EXE`（或 Windows npm 的 `bun.exe`），用 `GET /api/info` 做隔离 server health check，在临时 fixture 中忽略 `.tower/`，并在 finalize helper 遇到 Tower 拒绝时立即失败。Evidence 为 `status: "passed"`，见 `.spike/ticket-graph-e2e/evidence.json`。临时 server password 会从 evidence 和日志中脱敏。`.spike/` 已列入 `.gitignore`，evidence 不进版本库。

Primary 运行在两波中规划四个中性 WorkItem。Merge 前调用 `TowerSpawnFrontier` 两次，断言只有 alpha/beta spawn，gamma/delta 保持 planned，结果把它们报告为 blocked。随后执行 worker completion、独立 review、alpha merge 并 auto-spawn gamma、beta merge 并 auto-spawn delta、第二波 review/merge、fixture tests、针对工作前 `ticket-base` 分支的 final review、本地关票和 teardown。它断言 worker/reviewer session 唯一、review tip 精确、票以 idempotency key 关闭、branch 符合预期、剩余 worktree 为零。可选的第二次运行通过同一路径导入 CRLF markdown fixture。

## T1–T4

Sample 必须是位于四个 feature 都失败的 base commit 上的 git 仓库。

```bash
OPENCODE_SERVER=http://127.0.0.1:4099 OPENCODE_PASSWORD=... \
  node scripts/e2e/t1-t4.mjs <sample-directory>
```

它规划四个 build mission，运行 worker 和 reviewer，触发 `deps-unmerged`、`stale-base` 和 `rebase-conflict`，合并全部四个，运行 `bun test`，并拆除 worktree。

## 权限负向

省略目录时会自己创建 sample。

```bash
OPENCODE_SERVER=http://127.0.0.1:4099 OPENCODE_PASSWORD=... \
  node scripts/e2e/permission-negative.mjs
```

它检查 worker 和 reviewer 会话不能直接或通过 Code Mode 调用 controller 工具，并检查 mission 状态未改变。

## 打包安装

构建 tarball 并安装到临时项目，然后把隔离 server 的插件配置指向 `node_modules/opencode-tower`（不是 workspace 路径）。针对 sample 仓库运行一个 mission：

```bash
npm pack --pack-destination .spike/pack
# 把 .spike/pack/opencode-tower-<version>.tgz 安装到临时项目，
# 并把隔离 profile 配置为加载该安装路径
OPENCODE_SERVER=http://127.0.0.1:4099 OPENCODE_PASSWORD=... \
  node scripts/e2e/packed-one-mission.mjs <sample-directory>
```

## 重启恢复

Phase 1 启动一个执行长时间 shell sleep 的 worker，并写入 `.spike/restart/state.json`：

```bash
OPENCODE_SERVER=http://127.0.0.1:4099 OPENCODE_PASSWORD=... \
  node scripts/e2e/restart-setup.mjs <sample-directory>
```

在 shell sleep 运行期间杀掉 server，重启它（password 会变），然后运行 phase 2：

```bash
OPENCODE_SERVER=http://127.0.0.1:4099 OPENCODE_PASSWORD=<new> \
  node scripts/e2e/restart-check.mjs
```

Controller 发送 `TowerMission action: "resume"`；driver 记录 worker 是否在没有重复 mission 或 session 的情况下完成。

## 零模型额度 mock E2E（`test:mock-e2e`）

`mock-model-e2e.mjs` 不需要任何模型 API key 或额度，**不属于**默认 PR CI 矩阵，可本地或发布前手动运行：

```bash
bun run test:mock-e2e
```

脚本完全自包含（不依赖外部已运行的 server）：

1. 在 `127.0.0.1` 随机端口用 `node:http` 启动 OpenAI 兼容 mock（`POST /v1/chat/completions`，支持 SSE 流式与非流式）。OpenCode 2.6.7 将插件工具暴露为 Code Mode 工具，因此 Tower 工具调用通过内置 `execute` 工具的 `tools.TowerXxx(input)` 发出；worker 默认剧本写 scope 文件、`git add`/`git commit` 后调 `TowerComplete`，reviewer 默认调 `TowerReview clean`。带 `MOCK_STEPS` 标记的控制台 prompt 按段内已完成 tool 消息数顺序执行指定步骤，无需跨请求内存游标。
2. 自建带空格路径的临时 git 仓库（CRLF fixture）与隔离 profile（独立 `XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`XDG_CACHE_HOME`/`XDG_STATE_HOME`/`OPENCODE_DB`），provider 配置 `package: "@opencode/ai/providers/openai-compatible"`，`settings.baseURL` 指向本地 mock，声明 `mock-model` 与 `mock-model-2`。插件从本仓库根加载，`ticketGraph: false`、`autoSpawn: true`。
3. 用真实 HTTP API 驱动并断言：普通模式 `TowerSpawn` 显式 `model`（worker 实际请求模型为 `mock-model-2`、`mission.model` 落盘）与 `TowerSpawnFrontier`（beta 启动、gamma `deps-unmerged` blocked）→ 中途 `taskkill`/`kill` server 并用同一 profile/DB 重启（校验状态与持久化 model，未完成任务经 `TowerMission action:"resume"` 恢复完成）→ 跨 location worker `TowerComplete` → `TowerMerge dryRun` 门禁未过返回 `ready:false`、显式不存在模型 `model-unavailable` 且零资源副作用 → review/`TowerMerge`（stale-base 时 `TowerRebase` 后重试）→ merge 后 `newlyReady` 含 gamma 但普通模式不自动 spawn → `TowerSpawnFrontier` 启动 gamma 并合并 → base 文件与历史正确、`TowerTeardown` 后 worktree 清零。
4. `finally` 中强制清理 server 进程树、关闭 mock server 并删除临时目录；evidence 写入 `.spike/mock-e2e/evidence.json`（已 gitignore，密码脱敏）。默认总预算 300 秒，可用 `TOWER_MOCK_E2E_TIMEOUT_MS` 调整；`OPENCODE_EXE` 可指定非默认路径的 OpenCode 可执行文件。

## 最小真模型 smoke（`test:model-smoke`）

`model-smoke.mjs` 消耗**真实模型额度**，仅用于发布前闸门，**不进 CI**、失败**一次即停不重试**：

```bash
DEEPSEEK_API_KEY=... bun run test:model-smoke
# 可选覆盖：
# TOWER_MODEL=deepseek/deepseek-v4-flash        （默认模型，DeepSeek 官方 API）
# TOWER_SMOKE_BUDGET_USD=0.28                   （累计 session cost 上限 USD，默认约 2 元，超出立即中止）
# TOWER_SMOKE_TIMEOUT_MS=360000                 （worker 完成硬超时，默认 6 分钟）
```

流程：脚本自建临时 git 仓库与完全隔离的 `XDG_*`/`OPENCODE_DB` profile 启动真 `opencode serve`（插件从本仓库根加载，`ticketGraph: false`）→ 在调模型前先查 `GET /api/model` 确认 provider/model 存在且 `enabled !== false`（零 token 预检，查不到直接非零退出）→ 用自然语言让主控模型调用一次 `TowerPlan` 与带显式 `model` 的 `TowerSpawn`（验证 `mission.model` 持久化）→ worker 只收到 Tower 原生 brief（不喂台词），自行改代码、`commit` 并调 `TowerComplete` → 断言 `status === "completed"` 且 `smoke.txt` 非空 → 让主控调 `TowerMerge dryRun` 并断言返回结构含布尔 `ready` 与数组 `blocks`。`finally` 强制清理 server 进程树并删除临时目录；无论成败都把脱敏 evidence（含失败时的 session `outcome`/末尾消息/工具输出与 server log tail）写入 `.spike/model-smoke/evidence.json`。
