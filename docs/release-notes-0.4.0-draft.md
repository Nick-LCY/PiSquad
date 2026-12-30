# 0.4.0 发布说明（草稿）

> 状态：**待发布**。本文是发布前的说明草稿；`0.4.0` 尚未发布到 npm，当前最新已发布版本仍是 `@nicklin/pisquad@0.3.2`。发布确认后，本节并入 [[release-history.md]]。

- 起草日期：2026-12-29
- 目标版本：`@nicklin/pisquad@0.4.0`（CLI 与 assets 同号）
- 内容：subagent 4 + 2 工具接口、`/subagents` 面板、安装器模型选择、角色提示词改写为英文

## 作用范围

- 独立 Pi 1.5.0 项目首次加载需你确认可信；随后选仅该项目生效的持久信任（Trust），不要选全局 always
- session only 的子进程可能不加载 peer 工具

## 变更概要

- 旧的单 `subagent` 工具（single / parallel / chain）下线，改为主侧 4 个工具 `subagent_create` / `subagent_prompt` / `subagent_query` / `subagent_manage`，子侧 2 个工具 `agent_list` / `agent_send`
- 委派异步化：调用立即返回，不占主会话轮次；子 agent 的结果以消息回传主会话
- 子 agent 归属创建它的主会话（别的会话看不到），历史与会话元数据落盘在 `.pi/.pisquad/subagents/`；idle 时零进程，原会话重载后可恢复
- 新增 `/subagents` 面板（Pi 内斜杠命令，不是 shell 命令）：列出当前会话的子 agent（状态、Turns、Tokens、Context），可进入全屏只读详情
- `pisquad install` 追加一次模型输入并新增 `--model`，写入全部内置 agent 模板；默认 `group/SubagentModel`。`pisquad upgrade` 不问模型，逐个保留各 agent 的本地模型
- 五个角色模板的提示词改写为英文，权限约束写进提示词正文
- 不变：bash 默认 300s 超时、idle 600s 冻结判定、upgrade 的交互区 / 管理区拆分与备份语义

## 升级与迁移

1. 发布后：`npm i -g @nicklin/pisquad@0.4.0`，再 `pisquad upgrade`
2. `.pi/extensions/**` 自动覆盖（覆盖前备份到 `.pi/.pisquad/backups/`）；`.pi/agents/**`、`.pi/skills/**` 与 docs 走交互决策——**新版 workflow 与角色模板请选 Adopt 或合并后保存**，保留旧模板会留下已下线的旧工具名
3. 各 agent 的 `model` 逐个保留：比较、diff、Adopt 都不改写；新版本新增的 agent 取默认值
4. 改写调用面：`subagent` 单工具 → 4 个主侧工具；原先的 inspect / resume / kill 改用 `subagent_query` 与 `subagent_manage`（`resume` / `kill` / `delete` / `update`）；chain 的串行投递改为用 `subagent_prompt` 逐个转发
5. 子 agent 之间的消息用 `agent_send`；`endTurn: true` 表示仅交接给同伴，只有同批发送成功且没有待处理消息时才静默结束本轮，否则留给模型处理

## 风险与注意事项

- **usage 与费用汇总取消**：0.3.2 提供的工具结果 usage 摘要与成本汇总不再出现；面板有 Tokens，没有费用
- **权限从硬变软**：新模板不解析 `tools` / `tools_deny`，只读角色不再有工具级硬阻断，约束靠提示词；需要硬性隔离时，请另行设置宿主权限或使用独立环境
- **重载语义**：`/reload` 会终止 running 与 suspended 实例（回到 idle），历史保留，内存里排队未投递的消息丢弃——重要任务先跑完再重载
- **模型不校验**：`--model` 不检查格式与可用性，可用性取决于你自己的 Pi provider 配置
- **历史本地目录**：项目根下的 `.pisquad/` 不被读取、写入或删除，原样保留，需要清理由你自行处理

## 相关

- 需求：[[prds/subagent-lifecycle.md]]、[[prds/pisquad-cli.md]]
- 决策：[[architecture/decisions/0005-subagent-lifecycle.md]]
- 架构：[[architecture/overview.md]]
- 已发布版本：[[release-history.md]]
- 验证记录：[[tasks/subagent-lifecycle/06-reload-verification-and-assets-sync.md]]
