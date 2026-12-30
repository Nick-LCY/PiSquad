---
prd: prds/subagent-lifecycle.md
status: done
---
# 任务：06 · 重载验证与 assets 同步

## 目标

由用户在当前真实宿主 Pi 中重载扩展，并使用正常用户选择的 provider 重载原父会话，手动验证 idle 子 agent 恢复及相关行为。宿主验证通过后再执行后续复制与打包步骤，把模板与扩展同步到 `assets/`。分发同步与核对已完成，CLI 与 payload 版本为 0.4.0，并已随 `@nicklin/pisquad@0.4.0` 发布（commit `002aa99`，标签 `v0.4.0`）。

## 完成标准

- [x] 重载原父会话后，全部 idle 子 agent 恢复可用
- [x] 重载后 running 与 suspended 子 agent 的处置有明确结论
- [x] `.pi/.pisquad/subagents/` 的 git 忽略规则在安装与升级两条路径都生效
- [x] 宿主手动验证通过后，`assets/` 侧的 agent 模板与 skill 同步到与根目录一致
- [x] 宿主手动验证通过后，`assets/` 侧的扩展实现包含 4 + 2 工具接口
- [x] 验证记录写入本任务文件

## 宿主手动验证

在用户重载后的当前真实宿主 Pi 中，使用正常用户选择的 provider 逐项执行并记录结果。

- [x] 重载后检查项目本地 `/subagents`：按需打开与实时刷新、统计及 ID / 角色 / 状态 / Turns / Context 显示、上下选择、Tab 筛选、Esc 退出和确认默认取消；验证 Shift+K 与 Shift+D 的目标行为且不向主 Agent 发消息（隔离真实宿主操作验证通过；用户已回复确认接受面板验收结果并授权进入发布准备阶段，未逐项复述具体按键）
- [x] 用户本人在当前会话确认 `/subagents` 面板（与隔离宿主操作验证分开记录；用户确认接受面板验收结果并授权进入发布准备阶段）
- [x] 用户已实机验证面板列表的 delete 行为
- [x] 已观察到 md-reporter 重载后用 `agent_list` 找到 md-counter，双方通过 `agent_send` 双向通信，并自动唤醒后回传统计结果；非空文字会通知主 Agent，模型自称静默但产生文字时仍会通知主 Agent
- [x] 创建多个子 agent，其中一个省略 `id`，使用自动分配的隐式 id。确认列表、状态与上下文占用显示正常
- [x] 确认子 agent 异步执行，主会话自动唤醒，最终文本为空时保持静默（静默的判定方式为 endTurn：交接完成后不向主会话追加报告）
- [x] 在自动生成的 id 下验证同伴通信。一个子 agent 用 `agent_list` 发现同伴，用 `agent_send` 向该自动 id 发消息，同伴显式回复。确认主会话不会被 `agent_send` 联系
- [x] 重载原父会话，确认全部 idle 子 agent 恢复可用，历史未丢失，记录 running 与 suspended 子 agent 的处置（idle 恢复与历史保留在用户会话确认；running 与 suspended 在隔离真实宿主确认）
- [x] 确认 `kill` 保留历史、`delete` 清除落盘数据，安装与升级两条路径都忽略 `.pi/.pisquad/subagents/`（kill/delete 语义来自隔离测试；忽略规则来自临时目录预演）
- [x] 确认 `subagents/.gitignore` 为单行 `*` 且不覆盖已有文件，`state.json`、`backups/` 与 `.pi/.pisquad/.gitignore` 内容未被改动（扩展侧未动 CLI 状态与上级 ignore；state 更新与备份来自 CLI 自身升级路径）
- [x] 确认旧的项目根 `.pisquad/` 未被探测、读取、写入或删除，旧数据原样保留（隔离测试：带阳性对照的 fs 探针在覆盖路径上检测到 0 次旧路径访问，内容与 mtime 未变；未覆盖原生绕行与可选安装通道）

## 后续复制与打包步骤

仅在上述宿主手动验证通过并记录结果后执行以下步骤。

- [x] 同步 `.pi/agents/`、`.pi/skills/` 和 `.pi/extensions/subagent/` 到 `assets/`。agent 模板的默认模型统一为 `group/SubagentModel`，根目录与 `assets/` 不再保留模型差异
- [x] 核对 `assets/` 侧的模板内容与 4 + 2 工具扩展实现，模板默认模型为 `group/SubagentModel`（安装时指定的模型写入全部内置 agent 模板，upgrade 时各 agent 保留本地 model，见 [[prds/pisquad-cli.md]]）
- [x] 完成复制后的构建与打包检查，确认 `assets/` 随包发布（候选包已构建、解包核对并通过端到端验收 92/92，最终隔离串行 377/377）

## 验证记录

### 自动化验证

最终验证结果：

- `pnpm install --frozen-lockfile` 与 `tsup` 构建通过。
- 三套配置 `tsconfig.json`、`tsconfig.test.json`、`tsconfig.test-runtime.json` 全部零类型错误。
- 最终隔离串行测试 377/377 通过，66 个套件，0 跳过；覆盖再次挂起测试与 Entire 合成钩子。
- 较早的一次并发运行出现过一例 endTurn 回唤超时；定向测试与随后的串行运行均通过。

### 候选包核对与端到端验收

正式候选包 `@nicklin/pisquad@0.4.0`：

- 大小 202059 字节；SHA256 `0112d70398d3fa4adbe3a605c9737317d12d98812fc7d55f3c0385afa212ee7b`；解包后 45 个文件，版本 0.4.0。
- 候选 tgz 的 45 个文件与独立构建产物逐项一致。
- npm 包不含的两个 `.gitignore`（`.pi/.gitignore` 与 `.pi/.pisquad/.gitignore`）由正常 CLI install 补齐。
- 模板、技能与扩展已同步。

端到端验收路径：用 pnpm 安装真实 tgz，由 CLI 建立临时项目，在真实 Pi 1.5.0 首次运行时只对该临时项目选择 Trust。结果：

- mock 模型收到主侧 4 个工具与子侧 2 个工具；`/subagents` 已注册。
- `project-docs` skill 与新的公共指引在各自身路径正确生效。
- 真实子进程成功调用 `agent_list` 并把结果回传父会话。
- 限制：仅当前进程信任不能保证子进程拥有同伴工具。
- 从 HEAD 的 0.3.2 干净项目到最终候选包，验收 92/92 通过。
- 升级行为：模型与自建角色默认保留；带 `--prune` 时自建角色可删，但有备份且保留历史；二次执行无 diff。

以上均为已验证状态，发布已确认（UTC 2026-12-30T02:12:38.408Z，`latest` 指向 0.4.0）。真实宿主验收与 92 项升级数据已记于本文件；发布后全新安装的验证结果记在 [[release-history.md]] 的 0.4.0 条目。

### 宿主验证

#### 重载回合（用户已确认原宿主执行 `/reload`）

主会话在重载后实际观察到：

- 原 45 个实例（自动 ID 1-41 与四个自定义 ID）均可列出，全部 idle，轮次与上下文仍在。
- 抽查旧 sender-end-turn 实例 transcript 末条为 `RESUMED_44`；重载后下发不含数字、禁止调用工具的指令，实例仍准确回报 `RESUMED_44`，历史上下文跨重载保留。
- 重载后自动创建的 42 / 43 / 44 均为 idle，turns = 2 / 6 / 3，context = 0%/1M、1%/1M、0%/1M，列表显示正常。
- 44 通过 `agent_list` 发现 42（起初 idle），完成 44 → 42 → 44 双向交接：双方自行使用 `agent_send(endTurn:true)`，两侧成功返回后无额外报告，42 回传 `RELOAD_PONG_817`，44 收到后给父会话 `RELOAD_ROUND_TRIP_817`，该非空回复自动唤醒主会话。
- 静默的判定方式为 endTurn 交接：交接完成后不向主会话追加任何报告。

未覆盖与注意事项：

- 未逐个启动全部旧实例，仅做列表、状态、轮次/上下文保留的观察与单实例抽查。
- 用户当前会话重载时所有实例均为 idle；running / suspended 的处置在隔离真实宿主（Pi 1.5.0 + PTY）中已实测，见下文。
- 新实例 scout 给出的命令正确，但未严格遵循“两行简答”要求；提示词层面仍无硬性格式保障。
- 面板按键与统计刷新已在隔离真实宿主验证；用户本人在当前会话的面板仍未确认。

#### 既有观察

md-reporter 重载后用 `agent_list` 找到 md-counter，双方通过 `agent_send` 双向通信并自动唤醒后回传统计结果。非空文字会通知主 Agent。模型自称静默但产生文字时仍会通知主 Agent，不算静默。

#### 临时目录安装与升级预演

在独立临时目录做的预演（临时替换新版扩展/工作流，非实际发布，也非仓库同步；预演使用的模拟版本号无需记录）：

- `CLI install --yes` 与 `CLI upgrade --no-self --yes`（含 `--prune`）后，会话的 registry / history / meta 三个文件字节不变。
- 扩展首次 create 时写出 `subagents/.gitignore`，内容为单行 `*`；已有文件不覆盖。
- 扩展未改动 CLI 状态与上级 ignore；CLI 自身升级正常更新 state 并生成备份。

该预演不替代真实宿主的面板操控。

### 隔离测试（非真实宿主）

以下结果来自真实扩展 / manager / store / runner 加临时 fixture 的隔离测试，不能等同于真实宿主的面板手操。

#### kill / delete 语义

- kill 运行中的实例：回到 idle，历史仍可查，无额外完成通知，迟到的 settle 被忽略。
- delete：registry 中的实例记录与对应目录被移除，历史不可查，不发通知，该 ID 后续不复用。

#### 旧 `.pisquad` 访问探针

- 覆盖路径：core install、upgrade（含 dry-run 与 prune）、扩展 load/create/transcript/list/kill/delete。
- 手段：带阳性对照的 Node fs 探针，阳性对照确认探针本身能捕获访问；旧路径访问计数为 0。
- 旧目录内容与 mtime 未变。
- 未覆盖：原生绕行、可选安装通道。

#### 父扩展重建下的 running / suspended

- 观察到进程树终止、回到 idle、历史保留、队列丢弃、不发通知。
- 该结论来自 fixture 级隔离实验；真实 Pi 进程下的处置见「隔离真实宿主 /reload」。

### 隔离真实宿主 /reload（Pi 1.5.0 + PTY）

与用户当前会话区分：这里用本地 mock provider 加真实父、子 Pi 进程。

- running：默认 600s 超时下，reload 前确认为 running。
- suspended：超时缩短到 3s 的实验中确认为 SIGSTOP。
- 两者均观察到父 `session_shutdown` reason=reload；真实子进程消失、无残留；回到 idle；transcript 可读；新 prompt 可复用。
- 挂起期间排队的消息未送达。
- 真实面板：重载后 Tab 显示 idle、Enter 打开历史、两次 Esc 返回。

#### 隔离宿主面板操作验证

只用临时实例，测试挂起阈值为 8s：

- 无按键时自动显示 Running → Suspended，统计随之刷新。
- ↑↓ 选择、Tab 过滤、Enter 详情、Esc 返回均通过。
- Shift+K 与 Shift+D 均默认 Cancel，直接回车即取消；显式确认 kill 后回 idle 且保留历史；delete 移除实例及对应目录。
- 两种操作都未新增模型调用，也未产生完成或错误通知。

用户已回复确认接受面板验收结果，授权进入发布准备阶段。

### 分发同步核对

已核实：

- `assets/.pi/extensions/subagent/` 的 12 个文件与本地逐字节一致；`assets/.pi/skills/` 与本地一致。
- 五个角色的 `model` 与 `skills` 一致，模板权限字段已去除，角色差异只留在 prompt 正文；只有 archivist 保留通用的 docs-only 规则与「不发本仓库资产例外」的说明。
- 主侧四工具、子侧两工具、`/subagents` 面板、共用指引与 endTurn 语义均齐备。
- 版本为 0.4.0（CLI 与 payload 一致），并已随 `@nicklin/pisquad@0.4.0` 发布（commit `002aa99`，标签 `v0.4.0`）。

分发同步已完成，候选包已构建并通过端到端验收（见「候选包核对与端到端验收」）。

面板 Tokens 列与全屏详情见 [[tasks/subagent-lifecycle/07-panel-tokens-and-detail-view.md]]。

## 依赖

- 02 · 生命周期、归属与持久化
- 03 · 异步执行与被动唤醒
- 04 · 同伴协议
- 05 · 角色提示词与工作流约定
