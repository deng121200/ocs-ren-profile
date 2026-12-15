# OCS Ren 维护约定

OCS Ren 是 OCS Plus 的个人开发版，只维护整合版。改动在 `codex/*` 分支开发与验证，通过后合入 `main`。
官方 OCS 的更新按需同步；私有镜像仓库保存完整历史与标签。

## 仓库与分支

| 名称 | 用途 | 维护方式 |
| --- | --- | --- |
| `origin` | `deng121200/ocs-ren-profile` | 个人版的仓库与发布源 |
| `mirror` | `deng121200/ocs-ren-profile-mirror` | 私有镜像，只推 `main` 与版本标签 |
| `plus` | `broken-star1999/ocsjs-plus` | 只获取代码，不向这里推送 |
| `upstream` | `ocsjs/ocsjs` | 只获取代码，不向这里推送 |
| `main` | 默认主分支 | 只保存已审核、已验证的改动；正式版本从此分支的提交发布 |
| `codex/*` | 功能、修复、同步、AI 循环的工作分支 | 合并后删除 |

fork 继承自 Plus 的其余分支（`5.0`、`beta`、`companion`、`companion-beta`、`companion-dist` 等）
保留为远端引用，本仓库不维护也不推送。这些分支上可能带有 Plus 自己的 GitHub Actions，
只要不向它们推送就不会触发。

## 上游同步（按需）

同步遵循上游优先：平台适配、字体解密、导航、通用提取与匹配优先采用上游实现；
OCS Ren 只保留自己的身份、资源地址、共存守卫与 AI 相关改动。
不以整文件覆盖处理冲突；上游更新不改变个人版的版本序列。

```sh
powershell -ExecutionPolicy Bypass -File tools\sync-upstream.ps1
```

脚本从 `main` 建 `codex/sync-upstream-<版本>` 分支，合并 `upstream/5.0`，
跑构建、测试与规范检查，把冲突清单与验证结果写进 `sync-report.md`（已忽略，不进版本库）。
有冲突时脚本停下，由人工解决后再手动跑验证。同步 PR 需人工审核后合入 `main`。

同步只在 CHANGELOG 里记录对应的官方 OCS 基线版本与提交号，不把官方版本号写成个人版版本号。

## 发布

发布是独立的人工操作，任何推送功能分支或合并 PR 都不等于发布指令。

1. 用 `tools/release.ps1 -Version <版本>` 改版本号并跑完整验证（构建、测试、规范检查、资源校验）。
2. 审核改动并提交。
3. `git tag v<版本>`、`git push origin v<版本>`。
4. 在 GitHub Actions 手动触发 **Release OCS Ren**，填入完整标签。
5. 核对 Release 附件（`ocs.user.js`、`ocs.meta.js`、`SHA256SUMS.txt`）、脚本版本与更新地址，
   区分正式版与预发布状态。
6. 确认私有镜像已同步同一提交与标签。

工作流会校验三件事：标签存在且指向当前提交、标签与 `package.json` 版本一致、
发布仓库与脚本更新源（`packages/scripts/src/config/plus-repository.json`）一致。任一不符即失败。

版本号用个人版自己的序列（`1.0.0` 起），标签 `vX.Y.Z`；预发布加 `-beta.N`，此时 Release 标为预发布且不替换 Latest。

已发布标签与附件保留可追溯性。确需替换同一版本时，先备份原附件与摘要，再通过 PR 合入修复并验证；
同版本替换属于特殊维护操作，不作为常规流程。

## 自托管资源

字体特征表、通知与图标自托管在 `public/`（`main` 分支的 raw 地址），上游 CDN 作为回退源。

- 资源清单与地址：`packages/scripts/src/config/ren-assets.json`
- 校验和：`public/SHA256SUMS.txt`；改动资源后必须同步更新
- 校验命令：`node tools/verify-assets.mjs`（`--offline` 只查本地校验和）

GitHub Release 附件不返回 CORS 头，不能作为页面 `fetch` 的自托管源，因此固定使用分支 raw 地址。

## 共存保护

OCS Ren 与 OCS Plus / 官方 OCS 的 `@match` 相同，同页同时运行会互相干扰。
启动时读取页面的自定义元素注册表：官方 OCS 与 Plus 都会在 `document-start` 注册
`search-infos-element`，OCS Ren 读到它即判定冲突，用原生 `confirm` 询问用户，
取消则本次不运行。实现见 `packages/scripts/src/utils/coexist.ts`。

## AI 自优化循环

`.github/workflows/ai-improve.yml` 每周一 03:00 UTC 运行一次，也可手动触发。

- 任务来源：本仓库 open Issue（排除 `ai-generated`）、上游 Release 说明里的「修复」条目、上一轮 CI 失败记录。
- 执行：在 `codex/ai-<日期>-<序号>` 分支用 Codex CLI 做小改动，限定范围为缺陷修复、测试补强、
  类型/lint 修复、文档修正；禁止改工作流、版本与地址配置、资源、工具脚本与锁文件。
- 硬门禁：`npm run build`、`npm test`、`pnpm check` 三项全过才提交并创建草稿 PR。
  任一失败或没有改动即丢弃分支。
- 产出：草稿 PR + `ai-generated` 标签，**不自动合并、不自动发版、不推标签**。
- 额度：每轮最多 3 个任务，单任务超时 30 分钟；未配置 `OPENAI_API_KEY` 时整轮跳过。
- 暂停：连续两轮没有产出 PR 时暂停一周，状态存在 `codex/ai-state` 分支的 `state.json`。

## 密钥

| 名称 | 用途 |
| --- | --- |
| `OPENAI_API_KEY` | AI 循环调用模型 |
| `MIRROR_REPO_TOKEN` | 同步私有镜像（需对镜像仓库有 contents: write） |

密钥只存在仓库的 Actions secrets 里，不写进代码与文档。未配置 `MIRROR_REPO_TOKEN` 时，
同步镜像的工作流会给出警告并成功退出，不会让每次推送都失败。
