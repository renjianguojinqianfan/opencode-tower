# 可选的本地 WorkItem importer

Ticket-graph importer 是一个可选、可替换的 adapter：核心 planning、graph 和 mission 代码不含票模板词汇，禁用 importer 不会影响 `TowerPlan` 和 `TowerPlanItems`。它默认关闭，插件 setup 期间不读取文件系统。显式启用：

```jsonc
{
  "plugins": [
    {
      "package": "opencode-tower",
      "options": {
        "ticketGraph": true,
        "workItemImporter": true,
        "workItemSource": "docs/examples/work-items.md"
      }
    }
  ]
}
```

相对 source 路径从 canonical 项目 checkout 解析。Importer 可以通过不带 `items` 的 `TowerPlanItems` 调用，也可以显式传 `source` 和可选的 `format`（`json` 或 `markdown`）。目录 source 需要 `pattern`，且其 `format` 只能是 `markdown`；单文件 source 支持 `json` 或 `markdown`（省略时按 `.json`/`.md` 扩展名推断）。插件选项 `workItemPattern` 可以作为目录导入的默认 pattern。匹配文件会递归读取，并作为一张合并后的图校验，因此依赖可以跨文件。`apply` 默认 false，且只在 ticket-graph 模式下允许。

```jsonc
{
  "source": "docs/tickets",
  "format": "markdown",
  "pattern": "**/*.md",
  "apply": true
}
```

导入结果在 `sources[id]` 中记录每个 item 的来源文件。该来源会作为 `ticketSource` 保留在 mission 上；当文件位于 canonical 项目 checkout 内时，clean `TowerFinalize` 用它原地关闭对应的 markdown 票。Close adapter 接受 `#` 和 `##` 票标题，以及普通或加粗的 `Status:` 字段，并保留原 heading 级别、字段格式和 CRLF/LF 换行。

## JSON

可以使用根数组或 `{ "items": [...] }`：

```json
{
  "items": [
    {
      "id": "alpha",
      "title": "Alpha feature",
      "deps": [],
      "acceptance": ["implement alpha"],
      "scope": ["src/alpha.ts"],
      "context": "optional implementation context"
    }
  ]
}
```

## Markdown

中性 markdown 格式用 `#` 或 `## id: Title` 开始每个 item（示例使用 `##`）。支持 `Deps`、`Scope`、`Acceptance` 和 `Context`；可选 `Status` 字段会被接受，但不影响图就绪状态。`Deps` 和 `Scope` 用逗号分隔（`none` 表示无依赖或空列表）。`Acceptance` 后跟 `-` bullet，也接受 `- [ ]` checkbox。最小示例见 [work-items.md](examples/work-items.md)，它是可选的，不是必需的目录约定。

本地 `to-tickets` 格式也会被接受，示例见 [to-tickets-work-items.md](examples/to-tickets-work-items.md)：

- 票标题可以使用 `#` 或 `##`，后跟 `id: Title`。
- `**Blocked by:**` 接受数字票 ID，可带 `— Title` 后缀，用逗号或分号分隔。`None` 表示无依赖；无法解析或未知 blocker 返回 `unknown-dep`。
- `**Status:**` 会被接受，但不影响图就绪状态。
- `- [ ]` 行变成 acceptance criteria。
- `**What to build:**` 变成 WorkItem context。

Producer 票不含文件路径，因此要显式传 `scopeMap`，把票 ID 映射到 scope 路径/glob。Tower 从不推断 scope；缺失或空 scope 仍会被拒绝。中性格式仍支持内联 `Scope:` 字段。

```jsonc
{
  "source": "docs/tickets",
  "format": "markdown",
  "pattern": "*.md",
  "scopeMap": {
    "01": ["src/alpha.ts", "test/alpha.test.ts"],
    "02": ["src/beta.ts"]
  },
  "apply": true
}
```

两种格式都经过与直接 planning 相同的完整 WorkItem 校验。文件缺失、内容格式错误、重复 ID、未知依赖、环，以及缺失或空 scope，都会以结构化 reason 失败，且不产生部分 plan。

注意：`docs/examples/` 下的两个文件是解析 fixture，测试会断言其中的英文原文，因此示例内容保持英文；字段名和格式才是契约。
