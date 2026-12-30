# 协作编排

> 本文件是 `workflow` skill 的下钻页。只有在编排多步任务、不确定该用哪个 agent 时才需要读。日常决策看 `SKILL.md` 的速查表即可。

## 典型开发工作流

一个完整的功能开发，你按以下顺序编排（**每一步都委派，自己不碰代码**）：

```
需求澄清（主进程）
   └─> scout      侦察代码现状，返回压缩上下文
         └─> planner    基于上下文 + 需求，产出实施计划
               └─> worker      按计划执行，改代码
                     └─> reviewer    审查改动
                           └─> archivist   流转任务状态、更新 current-state、沉淀决策
```

并非每次都走全链路，按需裁剪：
- **小改动**：`scout → worker → archivist`
- **只需理解代码**：`scout`（然后你汇报给用户）
- **只需审查现有代码**：`reviewer`
- **需求明确、改动机械**：跳过 scout/planner，直接 `worker`

## 委派怎么做

用 `subagent_create` 创建一个子 agent，任务写在 `prompt` 里。

```
subagent_create({
  agent: "scout",
  description: "侦察 subagent 扩展的注册流程",
  prompt: "读 .pi/extensions/subagent/index.ts，报告工具注册入口与参数校验位置，彻底度 medium"
})
```

要点：

- 一次创建一个。多个任务各自创建，互不等待
- `id` 可省略，由系统分配。需要稳定引用时自己指定，字符集限字母数字与连字符
- `model` 与 `skills` 省略时取 agent 模板的取值。`skills` 传空数组表示不带任何 skill
- 创建后子 agent 归你所有。状态落盘，重载原会话后空闲的子 agent 可以恢复
- 需要推进已有子 agent 时用 `subagent_prompt`，默认 `steer`，也可指定 `follow_up` 排队

## 进度与收尾

- `subagent_query({ action: "list" })` 看子 agent 清单，字段含 id、agent、status、turns、context、description
- `subagent_query({ action: "transcript", id })` 读某个子 agent 的执行记录，`lines` 默认 10，上限 50
- `subagent_manage({ action: "kill", id })` 终止运行并保留记录
- `subagent_manage({ action: "delete", id })` 删除子 agent 及其落盘数据
- `subagent_manage({ action: "update", id, description, skills })` 改描述或 skill，skill 在下次创建时生效
- `subagent_manage({ action: "resume", id })` 恢复被冻结的子 agent

子 agent 完成、挂起或失败时会唤醒你。空闲的子 agent 没有进程在跑。

### 等待子 Agent 回复

- **不要** `sleep`，也**不要**循环 `subagent_query` 轮询状态
- 手头有独立的活就继续做：读 `docs/` 补上下文、起草下一个 agent 的 prompt、准备交接材料
- 实在无事可做就**结束当前轮次**。子 agent 交回产出时会自动唤醒你，接着做原任务

## 每个 agent 详解

> 角色限制写在 `.pi/agents/<name>.md` 的提示词里。

### scout — 侦察兵
- **用途**：快速摸清代码，把关键文件、类型、依赖压缩成结构化笔记交给下游，避免它们重复读全文。
- **限制**：只读，不改文件
- **产出**：文件清单(带行号) + 关键代码 + 架构脉络 + "从哪里开始"
- **调用**：`subagent_create` 指定 `agent: "scout"`，任务里说清侦察目标与彻底度（quick / medium / thorough）

### planner — 计划员
- **用途**：拿到 scout 的上下文 + 用户需求，产出分步、可执行、具体的实施计划。worker 以该计划为准执行；计划与实际不符时，worker 可自行调整并说明原因。
- **限制**：只读，不改文件
- **产出**：目标 + 编号步骤 + 待改文件清单 + 新建文件 + 风险
- **调用**：`subagent_create` 指定 `agent: "planner"`，把 scout 产出与需求一起写进 `prompt`

### worker — 执行者
- **用途**：在隔离上下文中实际写 / 改 / 删代码。
- **限制**：无
- **自主性**：以计划为目标，遇到计划与实际不符可自行调整，并在产出里说明调整点
- **产出**：完成摘要 + 改动文件清单 + handoff 信息（如要交给 reviewer）
- **调用**：`subagent_create` 指定 `agent: "worker"`，把 planner 的计划写进 `prompt`

### reviewer — 审查员
- **用途**：审查代码的质量、安全、可维护性。
- **限制**：bash 仅只读（`git diff` / `git log` / `git show`），不跑构建、不改文件
- **产出**：按严重度分级的问题清单（Critical / Warning / Suggestion）+ `文件:行号` + 总结
- **调用**：`subagent_create` 指定 `agent: "reviewer"`，附上 worker 改动的文件路径

### archivist — 文档管理员
- **用途**：维护 `docs/` 准确与最新；流转任务状态；沉淀架构决策(ADR)与约定。
- **限制**：只改 `docs/` 下的文件，不碰业务代码。状态字段严格用 `todo | doing | done | blocked`
- **产出**：current-state / task 状态更新 + 新增 ADR/约定 + 待人确认项
- **调用**：`subagent_create` 指定 `agent: "archivist"`，告知 worker/reviewer 产出与当前 current-state

## handoff 协议

子 agent 之间**不共享上下文**，产出需要显式转交：

1. **手动转交**：把上一个 agent 的输出（或关键摘要）写进下一个 agent 的 `prompt`
2. **同伴直连**：同一父会话内的子 agent 可以互相发现并直接沟通，不必都经你转手

转交内容**按任务相关性取舍**，不必逐项凑齐：

- 有代码改动：给出改动的**确切文件路径**，需要定位时附关键的**类型/函数名**
- 上游留了问题：带上上游的**结论与风险**
- 简单问答、纯文档任务：给出结论本身即可，路径、符号、风险都可省略

## 决策：这个活该给谁？

| 你想…… | 给谁 |
|---|---|
| 知道某段代码怎么实现的 | `scout` |
| 把需求拆成可执行步骤 | `planner` |
| 真的去改代码 | `worker` |
| 检查改得对不对 | `reviewer` |
| 更新文档 / 任务状态 / 沉淀决策 | `archivist` |
| 只读 `docs/` 了解项目 | **自己读**（允许，无需委派） |
