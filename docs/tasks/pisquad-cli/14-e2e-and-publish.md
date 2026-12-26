---
prd: prds/pisquad-cli.md
status: done
---
# 任务：14 · e2e 验证与发布演练

> 阶段 3 · 文档与发布

## 目标

在所有代码与文档完成后，做一次 e2e 验证 + 发布演练：覆盖 install / upgrade / docs 备份 / 无 tty 退化 / `npm pack` 内容 / publish 流程。演练结论已归档，本任务文档只保留验收结果，不保留当时的仓库内操作流程。

## 完成标准

- [x] **本地 self-install**：仓库根 `npm run build` + `npm i -g .`（或 `npm link`）→ `pisquad --version` 输出包版本
- [x] **临时目录 install + upgrade 演练**：在 `/tmp/pisquad-e2e-XXXX/` 下 install → 改动 `<tmp>/docs/README.md` 模拟消费者改动 → assets 版本变更后跑 `pisquad upgrade`，验收结果为：state.json 写入、三个 channel 都装上、出现 backup `<iso>-before-upgrade.tar.gz` 在 `<tmp>/.pi/.pisquad/backups/`、tar 内含 `docs/README.md`（旧内容）、升级后 `<tmp>/docs/README.md` 是新版内容、`lastUpgradedAt` 已刷新
- [x] **CI 无 tty 路径**：在子 shell `bash -c 'pisquad install --yes --with codegraph,entire <dir> < /dev/null'` → 退出码 0，不卡死
- [x] **`npm pack --dry-run` 内容检查**：
  - 列表里**必须含**：`dist/` `assets/` `README*.md` `LICENSE`
  - 列表里**必须不含**：`src/` `node_modules/` `.pi/` `docs/`（仓库根 docs）
  - 原文列的 `pisquad` 已不适用：bash bootstrap 于 0.2.1 删除，`package.json` 的 `files` 不再含它
- [x] **`npm publish` 演练**：
  - 用 `--dry-run` 跑一次 publish，确认 tag、access、registry 正确
  - 不真发版；仓库内没有独立发版 checklist 文件，发版记录沉淀在 [[release-history.md]]（现行另有 L4 发布验证门，见 [[conventions/release-verification.md]]）
- [x] e2e 完成后，更新 [[current-state.md]] 把任务看板标记 done（现行进度看板见 [[current-state.md]]，逐版本记录见 [[release-history.md]]）

## 依赖

- 13 · 文档全面同步