---
prd: prds/subagent-lifecycle.md
status: done
---
# 任务：02 · 生命周期、归属与持久化

## 目标

让子 agent 归属于创建它的父会话，独立持久化，父会话重载后恢复 idle 子 agent，父会话关闭时终止子 agent。契约见 PRD [[prds/subagent-lifecycle.md]] 与 ADR [[architecture/decisions/0005-subagent-lifecycle.md]]。

## 完成标准

- [x] 子 agent 状态落在项目根 `.pisquad/subagents/`，按子 agent 分目录存放历史与会话元数据
- [x] 该目录写入 git 忽略规则，不纳入版本管理
- [x] 别的父会话看不到这些子 agent
- [x] 新建的子 agent 历史为空
- [x] 重载原父会话后全部 idle 子 agent 恢复可用的持久化恢复路径已由自动化验证；真实宿主 Pi 中手动重载验证见任务 06
- [x] 父会话关闭时终止其子 agent，不写中断标记
- [x] 没有独立于会话生命周期的常驻进程
- [x] `kill` 终止进程并保留历史，`delete` 物理删除子 agent 及其落盘数据

## 依赖

- 01 · 主侧工具接口与参数契约
