---
prd: prds/subagent-lifecycle.md
status: done
---
# 任务：03 · 异步执行与被动唤醒

## 目标

让全部子 agent 任务异步执行，主侧工具调用立即返回，结果经 `pi.sendMessage` 被动唤醒主会话。契约见 PRD [[prds/subagent-lifecycle.md]] 与 ADR [[architecture/decisions/0005-subagent-lifecycle.md]]。

## 完成标准

- [x] 主侧创建与投递调用立即返回，不等待子 agent 完成
- [x] 唤醒通道是 `pi.sendMessage`
- [x] 最终 assistant 文本非空即触发唤醒，提问同样触发
- [x] 挂起事件与失败报告触发唤醒
- [x] 最终文本为空时保持静默
- [x] idle 状态零进程，running 状态只有一个 Pi RPC 子进程
- [x] suspended 状态沿用 600s 无事件判定，resume 与 kill 覆盖整棵进程树
- [x] bash 调用沿用 300s 默认超时

## 依赖

- 02 · 生命周期、归属与持久化
