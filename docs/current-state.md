# 当前状态

| 项目 | 进度 |
|------|------|
| 最新发布 | `@nicklin/pisquad@0.3.2`，支持查看子智能体用量、费用和中断前的执行记录 |
| CLI 开发 | 4 个阶段，15/15 项已完成。详见 [[prds/pisquad-cli.md]] |
| 活跃本地实现 | 子 agent 生命周期与 4 + 2 工具本地完成，`/subagents` 面板与详情本地完成，数据落在 `.pi/.pisquad/subagents/`，详见 [[prds/subagent-lifecycle.md]] |
| 下一步 | 用户在原会话 `/reload` 后打开 `/subagents` 手动体验，通过后再同步 assets，详见 [[tasks/subagent-lifecycle/06-reload-verification-and-assets-sync.md]] |

## 可选待办

- [ ] 为 `pisquad upgrade` 补充端到端回归测试。在交互式终端中，若交互区有文件变更且未指定交互参数，应先显示策略菜单，选择逐个决定后再逐文件询问。决策层已有单测。

[[architecture/overview.md]] · [[release-history.md]]
