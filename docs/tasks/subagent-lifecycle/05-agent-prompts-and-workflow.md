---
prd: prds/subagent-lifecycle.md
status: done
---
# 任务：05 · 角色提示词与工作流约定

## 目标

让角色差异只体现在提示词，工具集对所有角色一致。更新根 `.pi/agents/*.md` 与根 `.pi/skills/workflow/`，指向新的 4 + 2 工具接口。契约见 PRD [[prds/subagent-lifecycle.md]] 与 ADR [[architecture/decisions/0005-subagent-lifecycle.md]]。

## 完成标准

- [x] `.pi/agents/*.md` 的 frontmatter 去掉 `tools` 与 `tools_deny`，保留 `name`、`description`、`skills`、`model`
- [x] 各 agent 的职责与限制改写进提示词正文
- [x] `.pi/agents/*.md` 引用新的工具名，不出现旧 `subagent` 工具
- [x] `.pi/skills/workflow/` 引用主侧 4 个工具与子侧 2 个工具，不出现旧 `subagent` 工具
- [x] workflow 文档不承诺尚未验证的行为

## 依赖

- 01 · 主侧工具接口与参数契约
