# 参与 OCS Ren 开发

## 分支

| 改动 | 目标 |
| --- | --- |
| 功能、修复、测试、文档 | 从 `main` 开 `codex/<主题>` 分支，向 `main` 提 PR |
| 同步官方 OCS | `tools/sync-upstream.ps1` 建 `codex/sync-upstream-<版本>` 分支，向 `main` 提 PR |
| AI 自优化循环 | 自动建 `codex/ai-<日期>-<序号>` 分支，产出草稿 PR |

`main` 只接受通过验证与人工审核的改动。不要强推或重写 `main`。

## 本地构建

需要 Node.js 22 和 pnpm 10.30.3。本机 pnpm 版本不符时统一用 `npx --yes pnpm@10.30.3`。

```sh
npx --yes pnpm@10.30.3 install --frozen-lockfile
npm run build                   # dist/ocs.user.js 与 dist/ocs.meta.js
npm test                        # 全量回归（构建后运行）
npx --yes pnpm@10.30.3 check    # prettier + eslint + tsc
node tools/verify-assets.mjs    # 自托管资源校验和与可达性
```

模型与决策在 `packages/core`，页面适配与面板在 `packages/scripts`。
公共构建工具与测试分别放在 `scripts` 和 `tests`，自托管资源在 `public/`。

## 提交前

- 一个 PR 说明一个问题，写明复现条件、修改范围和已运行的测试。
- 区分模拟页面、真实课程页面和真实模型 API 的验证结果。
- 运行 `npx --yes pnpm@10.30.3 check`；`npm test` 必须全绿。
- 提交说明沿用 Conventional Commits，例如 `fix(cx): preserve answer order`。
- 安装包、个人配置和测试密钥留在本机。
- 改动 `public/` 下的资源时，同步更新 `public/SHA256SUMS.txt`。

## 不要提交的改动

- 上游 CDN 的回退地址不要删：自托管是首选，上游是回退。
- `packages/scripts/src/config/` 下的仓库与资源地址变更需要同步改测试。
- 身份相关的字段（脚本名、作者、namespace、更新地址）变更会影响已安装脚本的更新通道。

[项目首页](README.md) · [维护约定](docs/maintaining-fork.md)
