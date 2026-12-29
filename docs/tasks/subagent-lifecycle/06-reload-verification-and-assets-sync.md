---
prd: prds/subagent-lifecycle.md
status: todo
---
# 任务：06 · 重载验证与 assets 同步

## 目标

由用户在当前真实宿主 Pi 中重载扩展，并使用正常用户选择的 provider 重载原父会话，手动验证 idle 子 agent 恢复及相关行为。宿主验证通过后再执行后续复制与打包步骤，把模板与扩展同步到 `assets/`。当前尚未发布，`@nicklin/pisquad@0.3.2` 仍是最新发布版本，当前阶段不修改 `assets/`。

## 完成标准

- [ ] 重载原父会话后，全部 idle 子 agent 恢复可用
- [ ] 重载后 running 与 suspended 子 agent 的处置有明确结论
- [ ] `.pi/.pisquad/subagents/` 的 git 忽略规则在安装与升级两条路径都生效
- [ ] 宿主手动验证通过后，`assets/` 侧的 agent 模板与 skill 同步到与根目录一致
- [ ] 宿主手动验证通过后，`assets/` 侧的扩展实现包含 4 + 2 工具接口
- [ ] 验证记录写入本任务文件

## 宿主手动验证

在用户重载后的当前真实宿主 Pi 中，使用正常用户选择的 provider 逐项执行并记录结果。

- [ ] 重载后检查项目本地 `/subagents`：按需打开与实时刷新、统计及 ID / 角色 / 状态 / Turns / Context 显示、上下选择、Tab 筛选、Esc 退出和确认默认取消；验证 Shift+K 与 Shift+D 的目标行为且不向主 Agent 发消息
- [x] 用户已实机验证面板列表的 delete 行为
- [x] 已观察到 md-reporter 重载后用 `agent_list` 找到 md-counter，双方通过 `agent_send` 双向通信，并自动唤醒后回传统计结果；非空文字会通知主 Agent，模型自称静默但产生文字时仍会通知主 Agent
- [ ] 创建多个子 agent，其中一个省略 `id`，使用自动分配的隐式 id。确认列表、状态与上下文占用显示正常
- [ ] 确认子 agent 异步执行，主会话自动唤醒，最终文本为空时保持静默
- [ ] 在自动生成的 id 下验证同伴通信。一个子 agent 用 `agent_list` 发现同伴，用 `agent_send` 向该自动 id 发消息，同伴显式回复。确认主会话不会被 `agent_send` 联系
- [ ] 重载原父会话，确认全部 idle 子 agent 恢复可用，历史未丢失，记录 running 与 suspended 子 agent 的处置
- [ ] 确认 `kill` 保留历史、`delete` 清除落盘数据，安装与升级两条路径都忽略 `.pi/.pisquad/subagents/`
- [ ] 确认 `subagents/.gitignore` 为单行 `*` 且不覆盖已有文件，`state.json`、`backups/` 与 `.pi/.pisquad/.gitignore` 内容未被改动
- [ ] 确认旧的项目根 `.pisquad/` 未被探测、读取、写入或删除，旧数据原样保留

## 后续复制与打包步骤

仅在上述宿主手动验证通过并记录结果后执行以下步骤。

- [ ] 同步 `.pi/agents/`、`.pi/skills/` 和 `.pi/extensions/subagent/` 到 `assets/`。保留根目录与 `assets/` 的项目专属模型差异，根目录模板使用 `group/SubagentModel`，`assets/` 模板使用 `minimax-cn/MiniMax-M3`
- [ ] 核对 `assets/` 侧的模板内容与 4 + 2 工具扩展实现，保留上述模型配置差异
- [ ] 完成复制后的构建与打包检查，确认 `assets/` 随包发布

## 验证记录

### 自动化验证

- 完整测试套件 `pnpm test` 通过 247 项测试，共 48 个套件。
- 扩展严格类型检查与根生产类型检查均无错误。
- 宽测试配置 `tsconfig.test-runtime.json` 另有 17 个类型错误，位于 `.pi/extensions/entire/index.ts` 1 处、`assets/.pi/extensions/subagent/index.ts` 4 处、`test/upgrade/decision-defaults.test.ts` 11 处和 `test/upgrade/diff-display.test.ts` 1 处。

### 宿主验证

已实机观察到重载后 md-reporter 使用 `agent_list` 找到 md-counter，双方通过 `agent_send` 双向通信，并自动唤醒后回传统计结果。非空文字会通知主 Agent。模型自称静默但产生文字时仍会通知主 Agent，不算静默。

idle 子 agent 跨重载恢复，以及 running 与 suspended 子 agent 的重载处置仍待用户实机确认。

面板 Tokens 列与全屏详情见 [[tasks/subagent-lifecycle/07-panel-tokens-and-detail-view.md]]。`assets/` 同步排在全部验证通过之后。

## 依赖

- 02 · 生命周期、归属与持久化
- 03 · 异步执行与被动唤醒
- 04 · 同伴协议
- 05 · 角色提示词与工作流约定
