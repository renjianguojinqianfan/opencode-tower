# 领域文档规则

本仓为单上下文项目，只用根目录一份 `GLOSSARY.md`，不使用 `GLOSSARY-MAP.md`。

## 词汇表用法

- 在代码、issue、重构方案、测试名中命名领域概念时，用 `GLOSSARY.md` 里的词条，不用其 `_避免_` 列的别名。
- 需要的概念不在表里时，先核对是不是在自造项目里没有的词；确认是真缺口再按现有格式补单个词条，不批量重写词汇表。

## 决策记录位置

- 协议、门禁、状态机和设计决策写进 `docs/protocol-invariants.md` 对应小节；改契约或 `reason` 时按 `AGENTS.md` 规则同步 `README.md`、`CHANGELOG.md` 和该文件。
- 不新建 `docs/adr/` 或编号 ADR 文件。若目录因外部原因存在，只在不与 `protocol-invariants.md` 冲突时参考；有冲突须显式指出，不静默推翻。
