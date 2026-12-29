---
prd: prds/subagent-lifecycle.md
status: done
---
# 任务：07 · 面板 Tokens 列与全屏详情

## 目标

为项目本地 `/subagents` 面板补齐两件事。列表增加累计 Tokens 列，数值来自该子 agent 累计所有实际 assistant 消息 usage 的 input、output、cacheRead、cacheWrite 之和，并从持久化历史回补。列表项按 `Enter` 进入全屏只读详情，复用 Pi 公开原生组件渲染。模型端 `subagent_query` 的返回保持不变。

## 完成标准

- [x] 列表增加 Tokens 列，取值为累计 assistant usage 的 input + output + cacheRead + cacheWrite
- [x] Tokens 可从持久化历史回补，重载后不丢
- [x] 模型端 `subagent_query` 返回不变，面板 Tokens 不进入工具结果
- [x] `Enter` 进入全屏只读详情，退出回到列表
- [x] 详情默认显示 Pi 可展示的 Thinking 块，不显示内部隐私字段
- [x] 工具块用 `Ctrl+O` 展开
- [x] 详情自动跟随最新输出
- [x] `↑` / `↓`、`PgUp`、`PgDn`、`Home`、`End` 翻页与定位
- [x] `Tab` 切换下一个 agent，`Shift+Tab` 切换上一个 agent，界面给出方向提示
- [x] 分隔线将会话正文与顶部身份栏、底部状态栏分开
- [x] 详情内容来自持久化历史与实时输出，不新建会话，不触发额外模型调用
- [x] 验证记录写入本任务文件

## 验证

- [x] 自动化验证覆盖 Tokens 累计与回补
- [x] Tokens 统计与详情专项验证通过
- [ ] 宿主实机验证。用户已体验详情页并反馈布局需求，新增分隔线、切换方向提示和存储路径调整后的最终实机验证见 [[tasks/subagent-lifecycle/06-reload-verification-and-assets-sync.md]]

## 验证记录

### 自动化验证

- 变更前全量套件 `pnpm test` 通过 352 项。此前一次运行偶发超时，最新一次通过。
- 扩展严格类型检查通过。宽测试配置 `tsconfig.test-runtime.json` 仍有此前已知、未触碰部分的报错。
- 真实 Pi 1.5.0 加合成会话 PTY 检查 42 项通过，覆盖无额外模型请求、`Esc` 还原焦点、`Tab` 在同一筛选列表内切换、`Ctrl+T` 显示的 Thinking 切换、`Ctrl+O` 展开工具输出、`Enter` 进入详情、自动跟随。
- 大于 16MB 的 JSONL 测试覆盖累计所有实际 assistant 消息的 input + output + cacheRead + cacheWrite，不重复计入工具与摘要，并覆盖完整活动分支与增量追加、重载。
- 详情页分隔线将会话正文与顶部身份栏、底部状态栏分开，切换 agent 给出方向提示，`Tab` 切换下一个 agent，`Shift+Tab` 切换上一个 agent。

### 宿主验证

用户已实际体验详情页并反馈布局需求，分隔线与方向提示据此补齐。含新增分隔线、切换方向提示和存储路径调整后的最终实机验证归 [[tasks/subagent-lifecycle/06-reload-verification-and-assets-sync.md]]。

## 依赖

- 无。承接 02 的持久化与 03 的轮次统计。宿主实机验证与 `assets/` 同步归 [[tasks/subagent-lifecycle/06-reload-verification-and-assets-sync.md]]
