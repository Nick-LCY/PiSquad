---
prd: prds/subagent-lifecycle.md
status: done
---
# 任务：02 · 生命周期、归属与持久化

## 目标

让子 agent 归属于创建它的父会话，独立持久化，父会话重载后恢复 idle 子 agent，父会话关闭时终止子 agent。契约见 PRD [[prds/subagent-lifecycle.md]] 与 ADR [[architecture/decisions/0005-subagent-lifecycle.md]]。

## 完成标准

- [x] 子 agent 状态落在安装目录 `.pi/.pisquad/subagents/<父会话编码>/`，父会话目录下再按子 agent 分目录存放 `session.jsonl` 与 `meta.json`，同层放 `registry.json`
- [x] 目录权限 0700，文件权限 0600，`registry.json` 原子写
- [x] 该目录写入独立的 `.gitignore` 保护副本，不纳入版本管理，不干扰 `state.json`、`backups/` 与现有嵌套规则
- [x] 不做向后兼容。旧的项目根 `.pisquad/` 不探测、不迁移、不回退，该目录不读不写不删，旧数据原样保留
- [x] 别的父会话看不到这些子 agent
- [x] 新建的子 agent 历史为空
- [x] 重载原父会话后全部 idle 子 agent 恢复可用的持久化恢复路径已由自动化验证；真实宿主 Pi 中手动重载验证见任务 06
- [x] 父会话关闭时终止其子 agent，不写中断标记
- [x] 没有独立于会话生命周期的常驻进程
- [x] `kill` 终止进程并保留历史，`delete` 物理删除子 agent 及其落盘数据

## 依赖

- 01 · 主侧工具接口与参数契约
