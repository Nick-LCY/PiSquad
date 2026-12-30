# 当前状态

| 项目 | 进度 |
|------|------|
| 最新发布 | `@nicklin/pisquad@0.3.2`，支持查看子智能体用量、费用和中断前的执行记录。0.4.0 准备中，尚未发布 |
| CLI 开发 | 4 个阶段，15/15 项已完成。详见 [[prds/pisquad-cli.md]] |
| 活跃本地实现 | 子 agent 生命周期与 4 + 2 工具本地完成，`/subagents` 面板与详情本地完成，数据落在 `.pi/.pisquad/subagents/`，详见 [[prds/subagent-lifecycle.md]] |
| 重载验证 | 已完成：idle 子 agent 跨重载恢复、running 与 suspended 的重载处置、面板按键与 kill / delete 行为均已确认，记录见 [[tasks/subagent-lifecycle/06-reload-verification-and-assets-sync.md]] |
| 本地待发布 | 0.4.0 准备中：CLI 与 assets payload 版本已改为 0.4.0，扩展、skills 与五个角色模板已同步到 `assets/` 并核对一致；候选包已构建并通过端到端验收（92/92），最终隔离串行测试 377/377 通过。agent 模板默认模型统一为 `group/SubagentModel`；`pisquad install` 新增 `--model` 与一次模型输入（应用到全部内置 agent），`pisquad upgrade` 不问模型并保留各 agent 本地 model。尚未发布，详见 [[prds/pisquad-cli.md]] |
| 下一步 | 发布 0.4.0（尚未发布、未推送），详见 [[tasks/subagent-lifecycle/06-reload-verification-and-assets-sync.md]] |

## 可选待办

- [ ] 为 `pisquad upgrade` 补充端到端回归测试。在交互式终端中，若交互区有文件变更且未指定交互参数，应先显示策略菜单，选择逐个决定后再逐文件询问。决策层已有单测。

[[architecture/overview.md]] · [[release-history.md]]
