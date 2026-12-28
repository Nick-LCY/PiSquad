---
prd: prds/subagent-lifecycle.md
status: done
---
# 任务：01 · 主侧工具接口与参数契约

## 目标

实现主侧 4 个工具 `subagent_create` / `subagent_prompt` / `subagent_query` / `subagent_manage`，并下线旧 `subagent` 工具与 single / parallel / chain 形态。契约见 PRD [[prds/subagent-lifecycle.md]] 与 ADR [[architecture/decisions/0005-subagent-lifecycle.md]]。

## 完成标准

- [x] 注册 4 个主侧工具，工具名与参数名与 PRD 一致
- [x] `subagent_create` 校验 `id` 匹配 `^[a-zA-Z0-9-]+$`
- [x] 自动分配的 id 为十进制单调递增序号，从 1 起，跳过已占用序号，不复用
- [x] `subagent_create` 不接受 `name` 与 `cwd`，工作目录继承父会话
- [x] `model` 取显式值或模板值，模板缺省时沿用父会话默认模型，创建后固定
- [x] `skills` 取模板值或参数覆盖，覆盖为 `[]` 时不使用任何 skill，参数值需校验
- [x] `subagent_prompt` 的 `mode` 默认 `steer`，忙碌 / 挂起 / 空闲三种场景的投递语义符合 PRD
- [x] `subagent_query` 的 `list` 返回 id、agent、status、turns、context、description，不返回费用与 token 总量
- [x] `subagent_query` 的 `transcript` 的 `lines` 默认 10，上限 50
- [x] `subagent_manage` 仅允许改 description 与 skills，新的 skills 在该子 agent 下次子进程启动时生效
- [x] 旧 `subagent` 工具与 single / parallel / chain 形态不再出现在注册面

## 依赖

- 无
