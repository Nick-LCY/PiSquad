# 当前状态

| 项目 | 进度 |
|------|------|
| 最新发布 | `@nicklin/pisquad@0.4.0`，异步子 agent（主侧 4 + 子侧 2 工具）、`/subagents` 面板、安装时选择模型、角色权限改为提示词约束。commit `002aa99`，标签 `v0.4.0`，UTC 2026-12-30T02:12:38.408Z 发布，`latest` 指向 0.4.0 |
| CLI 开发 | 4 个阶段，15/15 项已完成。详见 [[prds/pisquad-cli.md]] |
| 活跃本地实现 | 子 agent 生命周期与 4 + 2 工具本地完成，`/subagents` 面板与详情本地完成，数据落在 `.pi/.pisquad/subagents/`，详见 [[prds/subagent-lifecycle.md]] |
| 重载验证 | 已完成：idle 子 agent 跨重载恢复、running 与 suspended 的重载处置、面板按键与 kill / delete 行为均已确认，记录见 [[tasks/subagent-lifecycle/06-reload-verification-and-assets-sync.md]] |
| 发布后核验 | 0.4.0 已发布；发布前的候选包验收 92/92 与隔离串行测试 377/377 均已通过。正式 tarball 与验收件逐字节相同；发布后全新安装（空临时 HOME、独立 store、全新项目、pnpm 显式 registry.npmjs.org）验证通过，`pisquad version` 为 0.4.0、core 安装落盘 5 个角色与默认模型 `group/SubagentModel`、12 个扩展文件与 workflow 齐备；发布后仅验证了 core 安装 |
| 下一步 | 0.4.0 发布收尾完成；后续按需规划下一个版本，详见 [[release-history.md]] |

## 可选待办

- [ ] 为 `pisquad upgrade` 补充端到端回归测试。在交互式终端中，若交互区有文件变更且未指定交互参数，应先显示策略菜单，选择逐个决定后再逐文件询问。决策层已有单测。

[[architecture/overview.md]] · [[release-history.md]]
