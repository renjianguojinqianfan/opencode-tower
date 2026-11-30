# Tower 端到端驱动脚本

这些是手动、模型驱动的检查。它们需要运行中的 OpenCode server 和支持工具的模型，因此**不属于** `bun test`。每次改动仍以确定性的单元/集成测试套件为准：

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

当前状态（2026-11-30）：**passed**，包括双轴 review 修复后的重跑。Primary 四 mission 图和可选 markdown importer 运行都完成了 preview/apply/frontier、独立 review、stale-base rebase/re-review/merge、fixture tests、final review、本地关票和 teardown。脚本为 fixture tests 解析 `BUN_EXE`（或 Windows npm 的 `bun.exe`），用 `GET /api/info` 做隔离 server health check，在临时 fixture 中忽略 `.tower/`，并在 finalize helper 遇到 Tower 拒绝时立即失败。Evidence 为 `status: "passed"`，见 `.spike/ticket-graph-e2e/evidence.json`。临时 server password 会从 evidence 和日志中脱敏。本 workspace 尚未初始化为 git 仓库；`.spike/` 已列入 `.gitignore`，初始化后会生效。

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
# 把 .spike/pack/opencode-tower-0.1.0.tgz 安装到临时项目，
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
