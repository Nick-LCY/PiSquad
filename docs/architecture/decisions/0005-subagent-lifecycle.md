# 0005. 子 agent 生命周期与工具接口

- 日期：2026-12
- 状态：已接受

## 背景

`subagent` 扩展长期只有一个 `subagent` 工具，用 single / parallel / chain 三种形态驱动子 pi 进程。四个问题随使用量增长而暴露。

- **委派是同步等待式**。主 agent 在结果返回前占住自己的轮次，无法并行推进多条线
- **子进程随父会话消亡**。父会话关闭即失去全部子 agent 工作成果，历史无处可查
- **子 agent 之间无通道**。多个子 agent 想交换信息只能由主 agent 手工转述
- **工具接口单一**。创建、投递、查询、裁决混在一个工具的参数空间里，语义互相挤压

同时存在一批已确认的取舍需要固化下来，包括归属范围、进程占用、唤醒条件、参数校验细则。本 ADR 记录这些决策，作为实现与评审的共同依据。

## 决策

### 1. 会话自持的子 agent

子 agent 归属于创建它的父会话，历史与会话元数据独立持久化。会话自持指原父会话重载后可恢复；它不意味着进程脱离会话生命周期继续运行。安装目录 `.pi/.pisquad/subagents/<父会话编码>/` 存放该会话下各子 agent 的历史与会话元数据，该目录不纳入 git 跟踪。

- 别的父会话看不到这些子 agent
- 新建的子 agent 历史为空，fork 语义同样从空历史起步
- 重载原父会话后，全部处于 idle 的子 agent 恢复可用
- 父会话关闭时终止其子 agent，不做中断标记
- 没有 daemon

存储位置放在安装目录而非项目根，与 install / upgrade 管理的 `.pi/.pisquad/state.json`、`backups/` 互不干扰，只共享父目录。不做向后兼容，旧的项目根 `.pisquad/` 不探测、不迁移、不回退，该目录不读不写不删，旧数据原样保留。详见 PRD [[prds/subagent-lifecycle.md]]。

### 2. 进程模型

| 状态 | 进程占用 |
|---|---|
| idle | 零进程 |
| running | 一个 Pi RPC 子进程 |
| suspended | 进程被冻结 |

suspended 沿用现有 600s 无事件判定，裁决动作是 resume 与 kill 整树。bash 调用沿用 300s 默认超时。

### 3. 异步与被动唤醒

全部任务异步执行，主侧工具调用立即返回。唤醒通道是 `pi.sendMessage`。子 agent 的最终 assistant 文本非空即触发唤醒，提问也算非空。挂起事件与失败报告同样触发唤醒。最终文本为空时保持静默。

### 4. 工具接口

主侧 4 个工具：

| 工具 | 职责 |
|---|---|
| `subagent_create` | 创建单个子 agent |
| `subagent_prompt` | 向子 agent 投递消息 |
| `subagent_query` | 列目录与读历史 |
| `subagent_manage` | resume / kill / delete / update |

子侧 2 个工具：

| 工具 | 职责 |
|---|---|
| `agent_list` | 发现同父会话下的其他子 agent |
| `agent_send` | 向同伴发消息 |

旧 `subagent` 工具与 single / parallel / chain 形态退出。工具接口不含 wait / inspect 形态。

参数细则：

- `subagent_create` 的 `id` 需匹配 `^[a-zA-Z0-9-]+$`。省略时自动分配十进制单调递增序号，从 1 起，跳过已占用序号，序号不复用。无 `name` 参数，无 `cwd` 参数，工作目录继承父会话
- `subagent_create` 的 `model` 取显式值或模板值，模板缺省时沿用父会话默认模型，创建后固定
- `subagent_create` 的 `skills` 取模板值或参数覆盖，覆盖为 `[]` 表示不用任何 skill，参数值需校验
- `subagent_prompt` 的 `mode` 取 `steer` 或 `follow_up`，默认 `steer`。忙碌时 steer 转向当前轮次，follow_up 排到下一轮次。挂起时两种模式都入队。空闲时两种模式都带历史启动新一轮
- `subagent_query` 的 `list` 返回 id、agent、status、turns、context、description。context 形如 `20%` 与 `1M`。不返回费用与 token 总量。`transcript` 按 id 读取，`lines` 默认 10，上限 50
- `subagent_manage` 只有 description 与 skills 可改，新的 skills 在该子 agent 下次子进程启动时生效。kill 终止进程并保留历史。delete 物理删除子 agent 及其落盘数据
- `agent_list` 每项含 id、agent、description，不含自身，不含状态字段
- `agent_send` 的参数契约为 `{ id, message, endTurn? }`。随消息附带发送方身份，语义等同 steer，可唤醒 idle 同伴。`endTurn` 可选，默认 `false`：省略或为 `false` 时发送方继续当前轮次；为 `true` 时，仅当发送成功且同批没有工具失败，发送方当前轮次才结束。此时结果保留在历史中，可由后续消息重新唤醒该发送方，不额外向主会话发送完成报告。发送失败或同批出现工具失败时留给模型处理；外部停止行为不变。主会话以 `User` 身份通过 Pi 发送消息，不能通过 `agent_send` 联系主会话。agent_send 不限制同伴间的后续消息，没有额外的循环或回路控制机制

### 5. 身份与角色

主会话在同伴协议中的身份是 User，不出现在同伴列表里。所有角色拿到同一套工具，职责与限制写在各自提示词，skills 由模板决定并可按需覆盖。注册面为主侧 4 个加子侧 2 个，不做递归注册。

## 影响

### 正面

- 主 agent 可在一条线运行期间推进其他线
- 子 agent 的工作成果跨会话重载存活
- 子 agent 之间可直接交换信息
- 每个工具的参数空间小，语义边界清晰

### 代价

- 主 agent 需要通过查询类工具主动掌握进度，取而代之的是不占轮次的被动唤醒
- 状态持久化目录进入项目根，需要 git 忽略规则配合
- 旧 `subagent` 工具的调用方需要迁移

### 不做

跨父会话共享、daemon 常驻、wait / inspect 形态、按角色过滤工具、递归管理、费用与 token 汇总。

## 实现与验证状态

本地实现任务 01–05 已完成，4 + 2 工具接口的本地实现已通过自动化验证。先前已使用实际安装的 Pi 1.5.0 与隔离 mock provider 完成主 / 子进程链路冒烟，覆盖异步执行、自动唤醒、同一会话重启与历史恢复、不同父会话隔离、`20%` / `1M` 上下文信息和同伴工具，也覆盖主侧 4 个与子侧 2 个工具、包含真实 `custom_message` 的持久化、单子进程运行约束及静默 / 唤醒 / 挂起行为。旧发布版本仍在 `assets/` 路径上保持测试覆盖。完整套件 `pnpm test` 通过 247 项测试，共 48 个套件。扩展严格类型检查与根生产类型检查均无错误。宽测试配置 `tsconfig.test-runtime.json` 单独确认仍有 17 个类型错误，其中 `.pi/extensions/entire/index.ts` 1 处、`assets/.pi/extensions/subagent/index.ts` 4 处、升级测试 12 处。`assets/` 已同步为 4 + 2 新实现后，此前「旧发布版本留在 `assets/` 保持测试覆盖」的前提不再成立；0.4.0 的发布验证门见 [[conventions/release-verification.md]]。

宿主手动验证已完成：用户在真实宿主 Pi 中确认了面板，并重载原父会话确认 idle 子 agent 恢复。`assets/` 的模板与扩展已同步，agent 模板的默认模型统一为 `group/SubagentModel`，不再保留项目专属模型差异，安装时指定的模型写入全部内置 agent 模板，upgrade 时各 agent 保留本地模型（见 [[prds/pisquad-cli.md]]）。CLI 与 assets 同号 0.4.0，已随 `@nicklin/pisquad@0.4.0` 发布（commit `002aa99`，标签 `v0.4.0`）；升级迁移与风险见 [[release-history.md]] 的 0.4.0 条目。详见 PRD 的验收与验证状态及任务 [[tasks/subagent-lifecycle/06-reload-verification-and-assets-sync.md]]。

## 相关

- 系统总览：[[architecture/overview.md]]
- 索引：[[architecture/decisions/README.md]]
- 需求文档：[[prds/subagent-lifecycle.md]]
- 前置决策：ADR [[architecture/decisions/0004-subagent-suspension-arbitration.md]]（suspended 状态沿用其 600s 判定与整树信号）
