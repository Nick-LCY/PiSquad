# 发布历史

> 按版本归档的能力演进、关键参数与验证记录。当前进度、活跃需求与 TODO 见 [[current-state.md]]。本文件只记录**已发布**版本。

## 0.4.0 异步子 agent、管理面板与安装时选择模型

发布 `@nicklin/pisquad@0.4.0`，CLI 与 assets 同号。commit `002aa99`，标签 `v0.4.0`；发布于 UTC 2026-12-30T02:12:38.408Z，`latest` 指向 0.4.0，官方 SHA1 `7fbfc4d94eac182ee5158170bc0e841bee1e5c4f` 与发布前候选包一致。

**原因** 旧的单 `subagent` 工具（single / parallel / chain）把委派做成同步等待式调用，父 agent 占住自己的轮次；子进程随父会话一起消失，先前的工作成果无法在原会话继续；子 agent 之间没有互相发现的通道。0.3.2 提供的 usage 与费用汇总也不再满足面板化查看的需求。

**改动**

- 工具接口拆分。主侧 4 个工具 `subagent_create` / `subagent_prompt` / `subagent_query` / `subagent_manage` 管创建、投递、查询、管理，子侧 2 个工具 `agent_list` / `agent_send` 管同伴发现与通信。
- 委派异步化。调用立即返回，不占主会话轮次；子 agent 的结果经消息回传主会话并被动唤醒。子 agent 归属创建它的父会话，历史与元数据落在 `.pi/.pisquad/subagents/`，idle 时零进程，原父会话重载后可恢复。
- 新增 `/subagents` 面板（Pi 内斜杠命令，不是 shell 命令）：列出当前会话的子 agent（状态、Turns、Tokens、Context），可进入全屏只读详情。
- 安装器新增模型选择。`pisquad install` 追加一次模型输入并新增 `--model`，写入全部内置 agent 模板，默认 `group/SubagentModel`；`pisquad upgrade` 不问模型，逐个保留各 agent 的本地模型。
- 角色权限改为提示词约束。五个角色模板的提示词改写为英文，不再解析 `tools` / `tools_deny`，只读角色不再有工具级硬阻断，职责边界写在提示词正文。
- 不变：bash 默认 300s 超时、idle 600s 冻结判定、upgrade 的交互区 / 管理区拆分与备份语义。

**升级与迁移**

1. `npm i -g @nicklin/pisquad@0.4.0`，再 `pisquad upgrade`。
2. `.pi/extensions/**` 自动覆盖（覆盖前备份到 `.pi/.pisquad/backups/`）；`.pi/agents/**`、`.pi/skills/**` 与 docs 走交互决策——新版 workflow 与角色模板请选 Adopt 或合并后保存，保留旧模板会留下已下线的旧工具名。
3. 各 agent 的 `model` 逐个保留：比较、diff、Adopt 都不改写；新版本新增的 agent 取默认值。
4. 改写调用面：`subagent` 单工具 → 4 个主侧工具；原先的 inspect / resume / kill 改用 `subagent_query` 与 `subagent_manage`（`resume` / `kill` / `delete` / `update`）；chain 的串行投递改为用 `subagent_prompt` 逐个转发。
5. 子 agent 之间的消息用 `agent_send`；`endTurn: true` 表示仅交接给同伴，只有同批发送成功且没有待处理消息时才静默结束本轮。

**风险与注意事项**

- **usage 与费用汇总取消**：0.3.2 的工具结果 usage 摘要与成本汇总不再出现；面板有 Tokens，没有费用。
- **权限从硬变软**：需要硬性隔离时，请另行设置宿主权限或使用独立环境。
- **重载语义**：`/reload` 会终止 running 与 suspended 实例（回到 idle），历史保留，内存里排队未投递的消息丢弃——重要任务先跑完再重载。
- **模型不校验**：`--model` 不检查格式与可用性，可用性取决于使用者的 Pi provider 配置。
- **历史本地目录**：项目根下的 `.pisquad/` 不被读取、写入或删除，原样保留，需要清理由使用者自行处理。
- **信任范围**：独立 Pi 1.5.0 项目首次加载需确认可信，选仅该项目生效的持久信任，不要选全局 always；session only 的子进程可能不加载 peer 工具。

**验证** 发布前候选包验收 92/92 通过（从 HEAD 的 0.3.2 干净项目升级到最终候选包，含模型与自建角色的默认保留、`--prune` 删除时备份且保留历史、二次执行无 diff）。自动化验证：`pnpm install --frozen-lockfile` 与 tsup 构建通过，三套 tsconfig（`tsconfig.json` / `tsconfig.test.json` / `tsconfig.test-runtime.json`）零类型错误，最终隔离串行测试 377/377 通过、66 个套件、0 跳过，覆盖再次挂起测试与 Entire 合成钩子；较早的一次并发运行出现过一例 endTurn 回唤超时，定向与串行复跑均通过。真实宿主验收与逐项记录见 [[tasks/subagent-lifecycle/06-reload-verification-and-assets-sync.md]]。正式包核验：02:17:11 UTC 用 `curl -q --noproxy '*'` 直连 registry.npmjs.org，取 metadata 给出的正式 tarball URL，HTTP 200、202059 字节，与发布前验收件 `cmp` 逐字节相同。发布后全新安装验证通过：空临时 HOME、独立 store 与全新项目下，用 pnpm 显式指定 registry.npmjs.org 下载 `@nicklin/pisquad@0.4.0`（非本地 tgz），`pisquad version` 返回 `pisquad 0.4.0 (assets 0.4.0)`，`install --yes` 正常完成并落盘 core 通道：5 个角色模板、默认模型 `group/SubagentModel`、12 个扩展文件（含 `peer.ts` / `panel.ts`）与 workflow 齐备；发布后仅验证了 core 安装。

**相关** 需求 [[prds/subagent-lifecycle.md]]、[[prds/pisquad-cli.md]]；决策 [[architecture/decisions/0005-subagent-lifecycle.md]]；架构 [[architecture/overview.md]]。

## 0.3.2 子 agent 用量透出与执行记录回看

发布 `@nicklin/pisquad@0.3.2`。CLI 从 0.3.1 升到 0.3.2，assets 从 0.3.0 升到 0.3.2，两处现在同版本。

**原因** 父 agent 看不到子 agent 花了多少 token 与成本，被中断的子 agent 只留一行摘要，事后查不到它中断前执行到哪一步。

**改动** 全部落在 `assets/.pi/extensions/subagent/index.ts`。

- usage surfacing 两条通道。每次工具结果末尾追加一行 usage 摘要进 LLM 上下文，同时把 token 与成本累加进结构化 usage 供 host 统计。父 agent 与子 agent 各自计费，session 口径是两端相加的累计值，不是去重。
- transcript 模式。从会话 jsonl 里按 agent 与索引过滤子 agent 条目，默认只看被中断的条目，渲染一条头部与最后若干步，`lines` 默认 10，上限 50，上限常量 `MAX_TRANSCRIPT_LINES`。上下文窗口查内置模型目录，查不到就显示未知。transcript 只读，不 spawn 进程，与 resume、kill、inspect 互斥。失败文案面向 LLM 上下文，用中文，不受 TUI 英文约定约束。

**验证** 新增 `test/subagent/transcript.test.ts` 52 项单测，测试总数从 143 到 195。install 与 upgrade 的 L4 manifest 测试各加 4 条语义断言，锚定 usage 与 transcript 的 export 与成本路径，发布门从清单与字节检查扩到功能语义锚定。

## 0.3.1 bash-guard 同步清单遗漏修复

发布 `@nicklin/pisquad@0.3.1`。只升 CLI，assets 仍是 0.3.0。

**原因** 0.3.0 的 bash-guard 加进了 install 清单，upgrade 清单漏加，走 upgrade 的消费者拿不到该扩展，子 agent 的系统提示与 bash 超时提示静默缺失。

**修复** install 与 upgrade 的清单改为从 `EXTENSION_DIRS` 单源派生，测试 fixture 也改成从生产代码 import。升级路径新增 manifest 端到端测试。

**验证与约定** install 与 upgrade 两侧都断言全部 core 扩展落盘且 bash-guard 的关键常量存活，`pretest` 钩子保证 dist 是 fresh build，测试 143 项全过。L4 发布验证门写入发布验证约定，打包、解包、install、入口加载四步都要过。本次只动 CLI，印证了 CLI 版本与 assets 版本独立记录这条约定。

## 0.3.0 bash-guard 扩展与 subagent idle 挂起裁决协议

发布 `@nicklin/pisquad@0.3.0`，CLI 与 assets 同版本。

**原因** 子 agent 里的 bash 可能永久阻塞，idle 的子 agent 让主 agent 判断不了该继续等待、终止还是接管。

**改动**

- 新增 bash-guard 扩展。没传 timeout 时注入默认 300 秒，环境变量 `BASH_GUARD_DEFAULT_TIMEOUT_S` 可覆写，显式传值原样尊重。
- subagent 新增 idle 挂起裁决。默认 600 秒无事件即 SIGSTOP 冻结进程组，工具提前返回事实快照，含 status、suspensionId、idleMs、runningCommand、requestedTimeout 与 tail，不给建议性提示。主 agent 用 inspect、resume、kill 裁决，三个动作互斥，按 suspensionId 寻址。
- 超时提示补三面。工具结果追加说明，子 agent 系统提示追加 Runtime note，工具描述提醒长命令显式传 timeout。
- 孙进程覆盖。`setsid` 启动的孙进程进入独立进程组，组级信号覆盖不到；实现按 ppid 映射收集后代后逐个信号，`nohup` / `disown` 这类不切换进程组的后台进程同样被覆盖。Windows 没有 SIGSTOP，直接杀整树。

**验证** 协议 10 个端到端场景，bash-guard 提示面 18 项，测试从 122 到 140。bash-guard 从此是 core 扩展并写进 `EXTENSION_DIRS`，0.3.1 的清单遗漏就出在这条扩展上。

## 0.2.1 取消 edit 二次确认与移除 bash bootstrap

发布 `@nicklin/pisquad@0.2.1`。edit 取消二次确认，editor 默认内容改用 git 冲突标记格式并拦截未清除的标记。移除 bash bootstrap 与 curl 安装方式，安装入口只剩 npm 全局包。写 state.json 时自动创建 `<target>/.pi/.pisquad/.gitignore` 排除 `backups/`。

**历史定位** CLI 化之前的安装器是仓库根 152 行 bash 脚本，0.1.0 期间降级为转发到全局 CLI 的 forwarder，0.2.1 起删除。任务文件 `tasks/pisquad-cli/02-bash-bootstrap.md` 标 done 是历史事实，被删的是仓库根的 bash bootstrap 脚本（任务文件本身仍在），npm 包内容清单也不含它。

## 0.2.0 工具权限模型与交互式 upgrade

发布 `@nicklin/pisquad@0.2.0`。

**改动**

- subagent 扩展支持 tools_deny 黑名单与 tools 前缀通配符。没写 tools 白名单默认给全部工具，空白名单不得回退成全部工具，subagent 默认禁止递归委派。scout、planner、reviewer 改用 tools_deny 排除 write 与 edit。
- 交互式 upgrade 落地，PRD 阶段 4 的 task 15 在本周期完成。交互区是 docs、agents、skills，交互区有变更时先选策略（全部采用新 / 全部保留旧 / 逐个决定），选「逐个决定」才逐文件可选 adopt、keep、edit。管理区是扩展目录，自动覆盖并备份。合并走 `$EDITOR` 方案 A，不拉三方 merge base。无 tty 或 CI 退化为全部采用加备份。

**修复与约定** 交互判定改为区分用户显式传参与未传参数，未传且有 tty 时走交互，不再被当成放弃交互。交互界面从 expand 换成 select，批量操作改为分组列表项。TUI 面向终端用户的文案统一英文，per-file diff 上色。archivist 默认不修改 assets，assets 与项目自身文档库各自维护。决策层与交互相关测试 42 项全过，构建成功。

## 0.1.1 self-update 死循环修复

发布 `@nicklin/pisquad@0.1.1`。只升 CLI，assets 仍是 0.1.0。全局已是最新版本时 upgrade 仍反复安装并提示重跑，改为自更新前先查版本，已是最新就跳过并继续同步项目。

## 0.1.0 pisquad CLI 化

发布 `@nicklin/pisquad@0.1.0`。npm 全局包，bin 命令仍是 pisquad。包名改 scoped 是因为 npm 相似名规则拒了 unscoped 的 pisquad。

**阶段** PRD [[prds/pisquad-cli.md]] 拆四个阶段共 15 个 task。阶段 1 MVP 让安装可用，阶段 2 补齐 upgrade 全套，阶段 3 做文档与发布，阶段 4 做交互式 upgrade 增强并在 0.2.0 周期落地。明细见 [[tasks/README.md]]。

**改动**

- 子命令 install、upgrade、version、help。交互用方向键与 checkbox；未指定可选组件时默认只装 core，退出码 0 不卡死。entire 安装的缺陷一并修好。
- state.json 记录 cliVersion 与 assets 两个版本号，两者独立，assets 变更靠 upgrade，CLI 变更靠自更新。
- upgrade 用 sha256 diff 检出本地改动，覆盖前 tar.gz 备份，docs 子树同样纳入 diff，包里有而本地没有的文件直接写入，本地有而包里没有的文件默认保留，prune 才删。

**验证** self install、install 全量、upgrade 备份 docs、无 tty 退出码 0、npm pack 内容清单逐项断言。

## 底座期

CLI 化之前的多 Agent 分工与扩展。5 个 agent（scout、planner、worker、reviewer、archivist），2 个 skill（project-docs 与 workflow），docs 模板库与双语 README。4 个扩展，subagent 委派隔离上下文的子 pi 进程，codegraph 注册代码图查询工具，entire 桥接会话事件到 Entire，wikilink-lint 对 docs 里的坏链接做硬阻断，bash-guard 是 0.3.0 才加入的第五个。仓库结构调整把发布物移入 assets，根目录收敛为 npm 包结构，docs 改成通用模板。

导航 架构 [[architecture/overview.md]]｜决策 [[architecture/decisions/README.md]]｜约定 [[conventions/README.md]]｜需求 [[prds/pisquad-cli.md]]｜任务 [[tasks/README.md]]｜当前状态 [[current-state.md]]
