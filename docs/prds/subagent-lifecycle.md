# 子 agent 生命周期与工具接口升级

## 背景

现有 `subagent` 扩展对外只有一个 `subagent` 工具，用 single / parallel / chain 三种形态驱动子 pi 进程。委派是同步等待式调用，主 agent 在结果返回前占住自己的轮次。子进程随父会话一起消失，父会话结束即失去全部工作成果。子 agent 之间没有互相发现与通信的通道。被中断的子 agent 只留一行摘要。

本地实现已采用会话自持的子 agent 模型，并把工具接口拆成主侧 4 个工具与子侧 2 个工具。这里的“会话自持”指子 agent 历史与元数据独立持久化、可在原父会话重载后恢复；它不让进程脱离会话生命周期继续运行。旧 `subagent` 工具与 single / parallel / chain 形态退出。该实现已随 `@nicklin/pisquad@0.4.0` 发布（commit `002aa99`，标签 `v0.4.0`）；升级迁移与风险见 [[release-history.md]] 的 0.4.0 条目。

## 目标

- 会话自持。子 agent 归属于创建它的父会话，独立持久化，父会话重载后仍可恢复
- 工具接口收敛。主侧 4 个工具负责创建、投递、查询、管理，子侧 2 个工具负责同伴发现与发消息
- 异步委派。主侧调用立即返回，子 agent 结果以被动唤醒方式回传主会话；主会话通过 Pi 以 `User` 身份向子 agent 发送消息
- 同伴通信。同一父会话下的子 agent 可互相发现、可互相发消息
- 角色约束落在提示词。工具集对所有角色一致，职责边界由各 agent 提示词描述

## 非目标

- 不做跨父会话共享。子 agent 只在创建它的父会话内可见
- 不做 daemon 常驻。没有独立于会话生命周期的后台进程
- 不做 wait / inspect / single / parallel / chain 形态
- 不做按角色过滤工具。角色差异只体现在提示词
- 不做递归管理。子 agent 不持有管理子 agent 的能力
- 不做费用与 token 汇总。模型端查询只给状态、轮次、上下文占用。本地面板可展示累计 token 数，但不进入工具返回

## 方案

### 1. 归属与持久化

| 议题 | 决策 |
|---|---|
| 归属 | 子 agent 属于创建它的父会话，父会话是唯一持有者 |
| 持久化位置 | 安装目录 `.pi/.pisquad/subagents/`，按父会话分目录存放该会话下各子 agent 的历史与会话元数据 |
| 目录布局 | `.pi/.pisquad/subagents/<父会话编码>/` 下放 `registry.json` 与 `<子 agent 编码>/session.jsonl`、`<子 agent 编码>/meta.json`。父会话与子 agent 目录名沿用可读 slug 加 id 的 sha256 前 10 位 |
| 权限与写入 | 目录 0700，文件 0600。`registry.json` 仍为临时文件加 rename 的原子写 |
| 版本管理 | 该目录不纳入 git 跟踪，由独立的 `.pi/.pisquad/subagents/.gitignore` 保护，内容为单行 `*`，只在文件不存在时创建 |
| 向后兼容 | 无。不探测、不迁移、不回退旧的项目根 `.pisquad/`，该目录不读不写不删。旧数据原样保留，需用户自行处理 |
| 跨会话共享 | 无。别的父会话看不到这些子 agent |
| 新建内容 | 新建的子 agent 历史为空，fork 语义同样从空历史起步 |
| 重载恢复 | 重载原父会话后，全部处于 idle 的子 agent 恢复可用 |
| 关闭清理 | 父会话关闭时终止其子 agent，不做中断标记 |
| 常驻进程 | 无 daemon |

### 2. 进程模型

| 状态 | 进程占用 |
|---|---|
| idle | 零进程。只有历史与会话元数据落盘 |
| running | 一个 Pi RPC 子进程 |
| suspended | 进程被冻结，沿用现有 600s 无事件判定，裁决动作是 resume 与 kill 整树 |

bash 调用沿用 300s 默认超时。

### 3. 异步与被动唤醒

- 全部任务异步执行，主侧工具调用立即返回
- 唤醒通道是 `pi.sendMessage`
- 触发唤醒的情形是子 agent 的最终 assistant 文本非空，提问也算非空
- 挂起事件与失败报告同样触发唤醒
- 最终文本为空时保持静默

### 4. 主侧工具（4 个）

`subagent_create({ agent, id?, description, prompt?, model?, skills? })`

- 一次只创建一个子 agent
- `id` 需匹配 `^[a-zA-Z0-9-]+$`
- 省略 `id` 时自动分配，取十进制单调递增序号，从 1 起，跳过已占用序号，序号不复用
- 无 `name` 参数，无 `cwd` 参数，工作目录继承父会话
- `model` 取显式传入值，或取模板值。模板缺省时沿用父会话默认模型，创建后固定
- `skills` 取模板值，或由参数覆盖。覆盖为 `[]` 表示不使用任何 skill，参数值需校验

`subagent_prompt({ id, prompt, mode? })`

- `mode` 取 `steer` 或 `follow_up`，默认 `steer`
- 忙碌时 `steer` 转向当前轮次，`follow_up` 排到下一轮次
- 挂起时两种模式都入队
- 空闲时两种模式都带历史启动新一轮

`subagent_query({ action, id?, lines? })`

- `action` 取 `list` 或 `transcript`
- `list` 返回每个子 agent 的 id、agent、status、turns、context、description
- `context` 形如 `20%` 与 `1M`，表示上下文占用比例与窗口上限
- 不返回费用与 token 总量
- `transcript` 按 id 读取，`lines` 默认 10，上限 50

`subagent_manage({ action, id, description?, skills? })`

- `action` 取 `resume`、`kill`、`delete`、`update`
- 只有 description 与 skills 可改
- 新的 skills 在该子 agent 下次子进程启动时生效
- `kill` 终止进程并保留历史
- `delete` 物理删除子 agent 及其落盘数据

### 5. 子侧工具（2 个）

`agent_list({})`

- 返回同父会话下的其他子 agent
- 每项含 id、agent、description
- 不含自身，不含状态字段

`agent_send({ id, message, endTurn? })`

- 发送方身份随消息附带
- `endTurn` 可选，默认 `false`。省略或为 `false` 时发送方继续当前轮次；为 `true` 时，仅当发送成功且同批没有工具失败，发送方当前轮次才结束
- 发送成功且 `endTurn` 为 `true`、同批没有工具失败时，结果保留在历史中，可由后续消息重新唤醒该发送方；不额外向主会话发送完成报告
- 发送失败或同批出现工具失败时留给模型处理；外部停止行为不变
- 语义等同 steer
- 可唤醒处于 idle 的同伴
- 主会话通过 Pi 以 `User` 身份向子 agent 发送消息；主会话不是 `agent_send` 的可联系目标，无法通过 `agent_send` 联系主会话
- 同伴回复需要显式发消息触发
- 消息往返不设限制；没有额外的循环或回路控制机制

### 6. 身份与角色

- 主会话在同伴协议中的身份是 User，不出现在同伴列表里
- 所有角色拿到同一套工具，职责与限制写在各自提示词
- skills 由模板决定，可按需覆盖
- 注册面为主侧 4 个工具加子侧 2 个工具，不做递归注册

### 7. 项目本地 `/subagents` 面板

- 命令仅用于正在开发的项目本地实现，按需打开并实时刷新子 agent 列表
- 列表显示统计、ID、角色、状态、Turns、Context 与 Tokens，不显示详情
- Tokens 是该子 agent 累计所有实际 assistant 消息 usage 的 input、output、cacheRead、cacheWrite 之和
- Tokens 从持久化历史回补，重载后不丢
- 模型端 `subagent_query` 返回不变，面板 Tokens 不进入工具结果
- `↑` / `↓` 选择条目，`Tab` 切换全部与活跃，`Esc` 退出
- `Shift+K` 终止 Running 或 Suspended 子 agent 并保留历史，`Shift+D` 永久删除
- 操作均需确认，确认默认取消。命令操作不向主 Agent 发消息
- 不改变模型工具列表

### 8. 全屏只读详情

- `Enter` 进入全屏只读详情，复用 Pi 公开原生组件渲染
- 默认显示 Pi 可展示的 Thinking 块，不显示内部隐私字段
- 工具块用 `Ctrl+O` 展开
- 自动跟随最新输出
- `↑` / `↓`、`PgUp`、`PgDn`、`Home`、`End` 翻页与定位
- `Tab` 切到下一个 agent，`Shift+Tab` 切到上一个 agent，界面给出方向提示
- `Esc` 返回列表
- 内容来自持久化历史与实时输出，不新建会话，不触发额外模型调用
- 不承诺覆盖 Pi 宿主自身保留的行

## 验收与验证状态

任务 01–05 已完成，4 + 2 工具接口的本地实现已通过自动化验证。先前已使用实际安装的 Pi 1.5.0 与隔离 mock provider 完成主 / 子进程链路冒烟，覆盖异步执行、自动唤醒、同一会话重启与历史恢复、不同父会话隔离、上下文 `20%` / `1M` 和同伴工具。测试覆盖主侧 4 个与子侧 2 个工具、持久化（包括真实 `custom_message`）、单子进程运行约束、静默 / 唤醒 / 挂起行为，旧发布版本曾在 `assets/` 路径上保持测试覆盖；`assets/` 同步为 4 + 2 新实现后该前提不再成立。

`/subagents` 面板与全屏只读详情的本地实现已完成。变更前全量套件 `pnpm test` 通过 352 项，扩展严格类型检查通过，宽测试配置 `tsconfig.test-runtime.json` 仍有此前已知、未触碰部分的报错。真实 Pi 1.5.0 加合成会话 PTY 检查 42 项通过，覆盖无额外模型请求、`Esc` 还原焦点、`Tab` 在同一筛选列表内切换、`Ctrl+T` 显示的 Thinking 切换、`Ctrl+O` 展开工具输出、`Enter` 进入详情与自动跟随。大于 16MB 的 JSONL 测试覆盖累计所有实际 assistant 消息的 input + output + cacheRead + cacheWrite，不重复计入工具与摘要，并覆盖完整活动分支与增量追加、重载。

宿主手动验证已完成：用户在真实宿主 Pi 中确认了面板，并重载原父会话确认 idle 子 agent 恢复。`assets/` 的 agent 模板、skill 与 4 + 2 工具扩展已同步，CLI 与 assets 同号 0.4.0，并已随 `@nicklin/pisquad@0.4.0` 发布（commit `002aa99`，标签 `v0.4.0`）；升级迁移与风险见 [[release-history.md]] 的 0.4.0 条目。

- [x] 子 agent 在 idle 状态零进程；自动化验证生命周期与持久化路径
- [x] running 状态只存在一个 Pi RPC 子进程
- [x] suspended 状态沿用 600s 判定，resume 与 kill 覆盖整棵进程树
- [x] 主侧 4 个工具与子侧 2 个工具按上述参数契约工作
- [x] 自动分配的 id 单调递增且不复用
- [x] 子 agent 最终文本为空时不唤醒主会话
- [x] 同伴列表不含自身与状态字段
- [x] `kill` 后历史可查，`delete` 后落盘数据消失
- [x] 旧 `subagent` 工具与 single / parallel / chain 形态不再出现
- [x] 本地 `/subagents` 面板可打开、实时刷新并列出统计与子 agent 条目
- [x] 面板 `Tab` 切换全部与活跃，`Shift+K` 保留历史终止，`Shift+D` 永久删除，确认默认取消，不向主 Agent 发消息
- [x] 用户实机验证面板列表的 delete 行为
- [x] 面板列表展示累计 Tokens 并能从持久化历史回补，模型端 `subagent_query` 返回不变
- [x] `Enter` 进入全屏只读详情，默认显示 Pi 可展示的 Thinking 块，工具块 `Ctrl+O` 展开，自动跟随，键位与切换行为符合约定
- [x] 详情页分隔线将会话正文与顶部身份栏、底部状态栏分开，切换 agent 给出方向提示
- [x] 由用户在当前真实宿主 Pi 中重载扩展后手动重载原父会话，使用正常用户选择的 provider 确认 idle 子 agent 可用（记录见 [[tasks/subagent-lifecycle/06-reload-verification-and-assets-sync.md]]）
- [x] 宿主验证通过后同步 `assets/` 的 agent 模板、skill 与 4 + 2 工具扩展实现

相关文档：任务目录 `tasks/subagent-lifecycle/`，看板 [[current-state.md]]。
