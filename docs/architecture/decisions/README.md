# 架构决策记录（ADR）

每个重要架构决策一个文件，命名 `NNNN-短标题.md`（如 `0001-采用文档驱动开发.md`）。

## 模板

```
# NNNN. 标题

- 日期：
- 状态：提议 | 已接受 | 已废弃
- 背景：（为什么需要这个决策）
- 决策：（决定了什么）
- 影响：（带来的后果）
```

## 清单
- [[architecture/decisions/0001-pisquad-cli.md]] — pisquad 升级为 npm 全局 CLI（语言/包名/分发/仓库结构/技术栈/upgrade 安全机制/docs diff/不向后兼容）
- [[architecture/decisions/0002-self-update-version-check.md]] — self-update 前比较版本，避免重跑死循环（hotfix 0.1.0→0.1.1）
- [[architecture/decisions/0003-interactive-upgrade.md]] — upgrade 引入交互式决策层（管理区/交互区拆分 + `$EDITOR` 方案 A 合并 + PkgInclude.interactive 标签）
- [[architecture/decisions/0004-subagent-suspension-arbitration.md]] — subagent 空闲挂起裁决协议（SIGSTOP 冻结整组 + inspect/resume/kill 互斥）+ bash-guard 300s 默认超时（两层结构、明确不做的取舍与开发事故教训）
- [[architecture/decisions/0005-subagent-lifecycle.md]] — 子 agent 生命周期与工具接口（会话自持 + 持久化 + 异步被动唤醒 + 主侧 4 工具 + 子侧 2 工具 + 同伴协议）
