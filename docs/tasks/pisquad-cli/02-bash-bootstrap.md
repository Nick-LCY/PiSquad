---
prd: prds/pisquad-cli.md
status: done
---
# 任务：02 · bash bootstrap

> 阶段 1 · MVP

> **状态：0.2.1 已退役。** 本任务的仓库根 bash bootstrap 脚本与 `curl | bash` 安装入口已在 0.2.1 一并删除，仓库中不再有该文件；现行唯一安装入口是 `npm i -g @nicklin/pisquad`。下列条目是当时的交付记录。

## 目标

把仓库根 `pisquad` 文件从「单文件 bash 安装器」改写为「极简 bash bootstrap」：检测 node → 转发到全局 `pisquad`（若已装）或 `npx @nicklin/pisquad@latest`。总行数控制在 30 行以内，逻辑只做转发，**不做任何安装逻辑**。

## 完成标准（历史交付记录）

- 仓库根 `pisquad` 文件存在且可执行（`chmod +x`），交付版 26 行，满足 30 行上限
- 脚本行为：检测 `node` 是否在 PATH，不在则打印明确错误并非零退出（并额外校验 node ≥ 18）；`command -v pisquad` 命中则 `exec pisquad "$@"`，否则 `exec npx --yes @nicklin/pisquad@latest "$@"`（交付时为 unscoped 包名）
- 转发时透传所有参数（两条分支均带 `"$@"`）
- 脚本顶部含 shebang `#!/usr/bin/env bash` 与 `set -euo pipefail`
- `curl ... | bash` 形式的转发链在脚本内容层面成立（无独立运行记录留存）

## 依赖

- 01 · 包脚手架