# pi-squad

> 基于 [pi](https://pi.dev/) 的多代理、文档驱动开发底座——拷贝即用。

[English README](./README.md)

## 简介

**pi-squad** 是一套可复用的开发底座 / 模板，基于 [pi](https://pi.dev/) coding agent 构建。它把主进程变成**纯编排者**，把所有真正读代码、写代码、维护文档的工作派给一支各司其职的 agent 小队（侦察 / 规划 / 执行 / 审查 / 归档），并附带代码图查询、会话回溯、文档链接校验等能力。

它要解决的是：在 pi 这类 coding agent 上做稍大一点的项目时，单进程上下文很快被无关噪音填满，文档散落在各处且互相断开，复杂改动缺乏可回溯的检查点。pi-squad 把"分工 + 文档 + 回溯"三件事打包成开箱即用的约定。

两种用法：通过 `pisquad` CLI 安装（推荐，见[快速开始](#快速开始)）；或手动把 `assets/.pi/` 与 `assets/docs/` 拷贝进现有项目，立刻获得编排与文档约束能力。

适合谁：
- 想用 pi 搭建多代理工作流、但不想从零设计的人
- 想要一份"拷贝即用"的项目骨架（自带文档库、任务看板、ADR 模板）的人

## 特性

- **多代理协作**：编排者 + 5 个专职 agent（scout / planner / worker / reviewer / archivist），各自独立隔离上下文；所有角色拿到同一套工具，行为由角色提示词约束，而非宿主强制的权限隔离
- **文档驱动开发**：PRD → 拆分任务 → 看板（`docs/current-state.md`）的完整生命周期
- **代码图查询**：`codegraph` 扩展注册 8 个符号 / 调用 / 影响分析工具，加速侦察与规划
- **会话可回溯**：`entire` 扩展把 pi 会话事件桥接到 Entire CLI，由 Entire 负责 checkpoint / rewind
- **文档链接硬约束**：`wikilink-lint` 自动阻断 `docs/` 中失效或越界的 wikilink
- **即用文档库**：`docs/` 提供一套结构化、渐进式披露的模板骨架
- **子 agent 会话面板**：Pi 斜杠命令 `/subagents` 列出当前会话的子 agent 实例——状态、轮次、累计 token 与上下文用量——并可进入只读详情（详见下文"子 agent 面板"一节）

## 前置条件

| 类型 | 名称 | 安装 |
|---|---|---|
| 必需 | pi coding agent | `npm i -g @earendil-works/pi-coding-agent` |
| 可选 | Entire CLI | 见 [Entire 官网](https://entire.io)（用于会话 checkpoint / rewind） |
| 可选 | CodeGraph CLI | 见对应安装说明（首次使用需在项目根目录执行 `codegraph init` 建立索引） |

## 快速开始

推荐路径走 npm 分发的 CLI：

```bash
npm i -g @nicklin/pisquad
pisquad install .            # 安装到当前目录
```

交互流程会带你选择可选 channel（codegraph / entire），随后询问一次安装后的 agent 模板使用哪个模型。直接回车即采用包内默认值（`group/SubagentModel`），也可以输入任意模型字符串——安装器不校验格式，也不检查模型是否可用。输入值会写入全部内置 agent 模板。所选模型需要你自己的 Pi 环境里已配置对应 provider 才能使用。CI / 管道场景可以用 `--yes`（只装 core）或显式指定：

```bash
pisquad install /path/to/project --yes
pisquad install /path/to/project --with codegraph,entire
pisquad install /path/to/project --all
pisquad install /path/to/project --model my-provider/my-model
```

模型提问属于交互步骤的一部分：没有这一步时（无 tty、`--yes` 或显式指定了 channel 参数），采用包内默认值，除非用 `--model` 覆盖。

安装完成后，在仓库目录里运行 `pi` —— agents / skills / extensions 会自动加载。需要代码图能力时在项目根目录跑一次 `codegraph init`。用自然语言描述你要做的事，主进程会自动编排并委派给合适的 agent。

**先信任项目。** 项目未被信任之前，Pi 会忽略项目内的 `.pi/` 资源——扩展、skill、prompt、settings。首次在已审阅可信的项目根目录打开 `pi` 时，选择第一项 `Trust`；该决定只保存到当前项目。也可以执行 `/trust` 保存信任决定，然后重启 Pi。`Trust (this session only)` 与命令行 `--approve` 只对父进程有效：子 Pi 没有交互，可能加载不到项目扩展，也就用不上同伴工具（`agent_list` / `agent_send`）。请只信任你审阅过的项目，不要信任父目录，也不要放宽全局信任设置。以上流程已在真实 Pi 1.5.0 会话上实测。

## 命令

| 命令 | 说明 |
|---|---|
| `pisquad` | 等价于 `pisquad install`。 |
| `pisquad install [path]` | 把 pi-squad 安装到 `path`（默认 cwd）。 |
| `pisquad upgrade [path]` | 就地更新现有安装。 |
| `pisquad version` | 打印 CLI 与 assets 版本（`pisquad <cliVersion> (assets <version>)`）。 |
| `pisquad help [command]` | 显示总览或某个子命令的帮助。 |

### `pisquad install` 参数

| 参数 | 作用 |
|---|---|
| `-y, --yes` | 非交互；只装 core。 |
| `--with a,b` | 要安装的可选 channel（逗号分隔），core 始终安装。 |
| `--without a,b` | 跳过的可选 channel（逗号分隔）。 |
| `--all` | 装所有可选 channel。 |
| `--dry-run` | 预演变更，不实际写入。 |
| `--model <model>` | 写入全部内置 agent 模板的模型（默认取包内 `group/SubagentModel`）。不校验格式，也不校验可用性。 |

环境变量 `PISQUAD_WITH` 和 `PISQUAD_WITHOUT` 提供同样的开关。当 stdin 不是 tty 且未传任何参数时，安装会自动退化为只装 core（退出码 0），不再因等待 prompt 而卡死。

## Upgrade safety

`pisquad upgrade` 会在覆盖文件前保护消费者的修改。检测到文件与已安装的 assets 不一致时，旧内容会以带时间戳的 `*-before-upgrade.tar.gz` 归档到 `.pi/.pisquad/backups/`，归档内路径相对于项目根目录，也包括 `docs/` 文件。

`.pi/.pisquad/state.json` 是安装状态记录，保存 assets 与 CLI 版本、启用的 channel 以及安装/升级时间。它由 pisquad 管理，不应手工修改。字段与备份规则见 [install-state](docs/conventions/install-state.md) 约定。

如果误改或误覆盖了文档，可从备份归档手工恢复，例如：

```bash
tar xzf .pi/.pisquad/backups/<timestamp>-before-upgrade.tar.gz -C /path/to/project
```

这是有意保留的手工恢复方式；pisquad 当前尚未提供 `restore` 子命令。

### Agent 模型

`pisquad upgrade` 不询问模型，也不提供模型参数。每个 agent 各自保留自己模板（`.pi/agents/*.md`）里记录的模型：比较包内与本地文件、展示差异、采用新模板以及非交互的批量升级，都会保留本地模型；新版本新增的 agent 采用包内默认值。


**核心铁律**（来自 `workflow` skill）：**主进程是编排者，不是执行者**。它只读取 `docs/` 获取上下文，只负责编排与汇报；所有读代码、写代码、写文档的工作都通过 `subagent` 扩展的工具委派给专职 agent，在**隔离上下文**中完成。

典型流程链（并非每次都走全链路，可按需裁剪）：

```
需求澄清 → scout 侦察 → planner 规划 → worker 执行 → reviewer 审查 → archivist 归档
```

协同关系：

| 能力 | 在哪一阶段用 | 起什么作用 |
|---|---|---|
| codegraph | 侦察 / 规划 | 提供符号、调用、影响分析 |
| entire | 全程 | 记录会话事件，支持 checkpoint / rewind |
| docs | 全程 | 沉淀上下文与结论 |
| wikilink-lint | 归档 / 改文档时 | 保证 wikilink 不越界、不悬空 |

> 注：`entire` 扩展本身只负责桥接事件，不实现 rewind；checkpoint / rewind 由外部 Entire CLI 提供。

### 从 0.3.x 升级到 0.4.0

`0.4.0` 用四个工具取代了单个 `subagent` 工具：`subagent_create`（创建实例）、`subagent_prompt`（投递消息）、`subagent_query`（列实例 / 读执行记录）、`subagent_manage`（恢复 / 终止 / 删除 / 更新）。子侧另有 `agent_list` / `agent_send`。

升级前后需要核对的几点：

- **调用点**：旧的 `subagent` 单工具调用不再受支持，请更新 `workflow` skill 以及仍在调用 `subagent` 的提示词。
- **模板**：`pisquad upgrade` 可以逐文件保留本地副本，因此旧的 `workflow` skill 可能带着过时的工具调用留下来——请采用新的 skill 与 agent 模板。
- **权限**：`0.4.0` 为所有角色提供同一套工具；各角色的工作范围写在角色提示词里，宿主不做强制隔离。模板不再带 `tools` / `tools_deny`，保留旧模板也不会让这些字段重新生效。
- **用量与费用**：旧的结构化 `usage` 返回（各分量 token 加 `cost.total`）以及逐结果的 `[subagent usage]` 行已经去掉。工具现在返回状态、轮次与上下文用量；token 总量在 `/subagents` 面板里看。
- **模型**：各 agent 模板里已有的 `model:` 会被保留，升级过程不询问模型（见上文「Agent 模型」一节）。
- **重载**：先让重要任务跑完，再 `/reload` 会话——见上文「子 agent 面板」一节末尾的重载提醒。

## 组件

### Agents

| Agent | 职责 | 工作范围 |
|---|---|---|
| scout | 代码侦察，返回压缩的结构化上下文 | 只读侦察——定位并阅读代码，不改动工作区 |
| planner | 只读规划，产出可执行实施计划 | 产出供其他 agent 执行的计划；不编辑文件，也不运行会改变工作区的命令 |
| worker | 全能执行者，隔离上下文，实际改代码 | 在给定边界内实现并验证任务；遇到提问则只回答、不改文件 |
| reviewer | 代码审查（质量 / 安全 / 可维护性） | 只读——只报告有证据支撑的问题；不编辑文件、不跑构建、不装包 |
| archivist | 文档管理员，流转任务状态、沉淀 ADR / 约定 | 只编辑 `docs/` 下的文件；绝不改应用代码 |

所有角色拿到同一套工具。上表的工作范围写在各角色的提示词里，用来引导 agent 的行为，而不是由宿主强制执行。

### Skills

| Skill | 作用 |
|---|---|
| project-docs | 文档库入口与"结构即导航 / 渐进式披露"约定 |
| workflow | 工作分工铁律：主进程只读 docs，其余一律委派 |

### Extensions

| 扩展 | 作用 |
|---|---|
| subagent | 通过四个工具把工作委派给隔离上下文的子 pi 进程——`subagent_create` / `subagent_prompt` / `subagent_query` / `subagent_manage`——子侧另有 `agent_list` / `agent_send`；空闲看门狗以 SIGSTOP 冻结静默运行，裁决权交还主进程 |
| codegraph | 包装 codegraph CLI，注册 8 个代码图查询工具（explore / node / query / status / files / callers / callees / impact） |
| entire | 把 pi 会话事件桥接到外部 Entire CLI（由 Entire 负责 checkpoint / rewind），并给 `bash` 注入 `GIT_TERMINAL_PROMPT=0` 防止交互卡死 |
| wikilink-lint | 订阅 tool_call，对 `docs/**/*.md` 的 write / edit 做硬阻断：发现指向 docs 外或目标不存在的 `[[...]]` 即拒绝写入 |
| bash-guard | 在 `bash` 工具调用未显式传 timeout 时注入默认超时（300s）；默认值触发时通知 agent |

### 子 agent 面板（`/subagents`）

`/subagents` 是**在交互式 `pi` 会话里输入的斜杠命令**，不是 shell 命令。shell 入口是 `pisquad install` / `pisquad upgrade` / `pisquad version` / `pisquad help`（见[命令](#命令)），并不存在 `pisquad subagents` 这样的别名。

`/subagents` 面板需要 PiSquad 0.4.0 或更高版本；`0.3.x` 这一线没有面板。

面板列出**当前会话**的子 agent 实例（其它会话的实例不会列出）：

| 列 | 含义 |
|---|---|
| ID | 实例 id，会话内唯一且不复用 |
| Agent | 实例创建所用的 agent 模板 |
| Status | `Running` / `Suspended` / `Idle`；`Suspended` 表示空闲看门狗冻结了静默运行 |
| Turns | 实例累计的模型轮次 |
| Tokens | 实例累计 token（`input + output + cacheRead + cacheWrite`），如 `1.2k` / `12k` / `1.5M` |
| Context | 实例上下文用量，形如 `42%/200k`（百分比 / 窗口大小） |

快捷键：

| 按键 | 作用 |
|---|---|
| `↑` / `↓`（也可用 `k` / `j`） | 上下移动选中项 |
| `Tab` | 切换过滤：只看活跃实例 ↔ 显示全部实例 |
| `Enter` | 进入选中实例的只读详情 |
| `Shift+K` | 终止选中实例的当前运行——保留实例与历史 |
| `Shift+D` | 永久删除选中实例——运行终止，已存历史一并清除 |
| `Esc` | 关闭面板 |

`Shift+K` 与 `Shift+D` 都会先要求确认：`←` / `→`（或 `Tab`）在 `Cancel` 与 `Confirm` 之间切换，`Enter` 确认当前高亮项，`Esc` 关闭对话框且不做任何动作。若确认期间实例状态已变，动作会被取消，不会作用到更新的一轮运行上。

`Enter` 打开的是全屏**只读**详情：不写入、不新建会话、不触发额外的模型调用。详情默认跟随最新输出，向上滚动后转为暂停并提示 `↓ N new`。详情内 `Ctrl+O` 展开工具块，`Ctrl+T` 切换思考块，`↑` / `↓` / `PgUp` / `PgDn` / `Home` / `End` 翻页，`Tab` / `Shift+Tab` 切换到同一列表的下一个 / 上一个 agent，`Esc` 返回列表时过滤、滚动位置与选中项都会保留。

面板只是 UI 视图：模型侧的委派工具及其返回保持不变。

**升级之后**：在会话里执行 `/reload` 加载新扩展。重载会终止 `Running` / `Suspended` 的实例（它们回到 `Idle`），已保存的历史保留，但内存中尚未投递的消息队列会丢失——重要任务建议先跑完再重载。

## 文档库

`docs/` 是一份**通用模板骨架**，采用结构即导航，按需下钻，不一次性加载。

约定：

- **结构即导航**：每层目录配一份 `README.md` 作为该层总地图
- **渐进式披露**：从 `current-state.md`（进度看板）出发，按链接进入详情
- **wikilink**：用 `[[path]]` 引用同目录树下其他文档（受 `wikilink-lint` 校验）

文档树：

```
docs/
├── README.md            # 总地图
├── current-state.md     # 进度看板（模板）
├── glossary.md          # 词汇表（模板）
├── architecture/        # 系统总览 + ADR（模板）
├── conventions/         # 约定（含文档链接约定）
├── prds/                # 需求设计（模板）
└── tasks/               # 任务（模板，frontmatter 含 status）
```

## 项目结构

> 可分发的 payload 放在 `assets/` 下，这样维护本种子仓库时不会被自身的 `.pi/` 自动加载所污染：根目录是普通仓库，消费者则把 `assets/` 的内容拷到各自根目录。同时根目录也是 npm 包根：CLI 以构建产物（`dist/`）+ 内联 payload（`assets/`）的形式发布。

```
.
├── assets/              # 可分发的 payload（拷给消费者的内容）
│   ├── .pi/             # pi 配置：agents / skills / extensions
│   │   ├── agents/      # scout / planner / worker / reviewer / archivist
│   │   ├── skills/      # project-docs / workflow
│   │   └── extensions/  # subagent / codegraph / entire / wikilink-lint / bash-guard
│   ├── docs/            # 文档库（模板骨架，详见上节）
│   └── codegraph.json   # codegraph 配置

├── src/                 # CLI 的 TypeScript 源码（`bin.ts`、`main.ts`、`commands/`、`lib/`）
├── dist/                # 构建产物（gitignored，打包进 npm tarball）
├── package.json         # npm 包元信息与依赖清单
├── tsconfig.json        # TypeScript 配置（strict，ESM，NodeNext）
├── tsup.config.ts       # 构建配置（单文件 ESM bundle）
├── .npmignore           # npm 打包排除规则
├── LICENSE              # 协议文件
├── README.md            # 英文 README
└── README.zh.md         # 本文件
```

## 许可证

[MIT](./LICENSE) — Copyright (c) 2026 Nick Lin。
