---
prd: prds/subagent-lifecycle.md
status: done
---
# 任务：04 · 同伴协议

## 目标

实现子侧 2 个工具 `agent_list` / `agent_send`，让同一父会话下的子 agent 可以互相发现与通信。契约见 PRD [[prds/subagent-lifecycle.md]] 与 ADR [[architecture/decisions/0005-subagent-lifecycle.md]]。

## 完成标准

- [x] `agent_list` 返回同父会话下的其他子 agent，每项含 id、agent、description
- [x] `agent_list` 不含自身，不含状态字段
- [x] `agent_send` 随消息附带发送方身份
- [x] `agent_send` 语义等同 steer
- [x] `agent_send` 可唤醒处于 idle 的同伴
- [x] 同伴回复需要显式发消息触发
- [x] 主会话通过 Pi 以 `User` 身份向子 agent 发消息，且无法通过 `agent_send` 联系主会话；主会话不出现在同伴列表里
- [x] `agent_send` 对消息往返不设限制，没有额外的循环或回路控制机制
- [x] 子侧工具只注册给子 agent，不注册给主会话

## 依赖

- 02 · 生命周期、归属与持久化
