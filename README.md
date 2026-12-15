# OCS Ren 网课助手

> 个人开发版。fork 自 [broken-star1999/ocsjs-plus](https://github.com/broken-star1999/ocsjs-plus)（OCS Plus），
> 上游为 [ocsjs/ocsjs](https://github.com/ocsjs/ocsjs)（官方 OCS）。MIT 许可，保留原作者署名。

支持题库优先、单模型多次作答和多模型投票。遇到分歧时，可以查看每个候选答案，再决定采用哪一个。

## 安装

先启用 Tampermonkey（油猴）或脚本猫。

**安装地址**（发布后可用）

```text
https://github.com/deng121200/ocs-ren-profile/releases/latest/download/ocs.user.js
```

脚本管理器支持从网址安装时，把上面的地址粘进去即可。

## 第一次使用

- 安装后打开课程页，进入 **通用 → 全局设置 → 管理提供商与模型**，添加模型并开启 **使用 AI 答题**。
- 题目和选项会发送给你填写的 AI 服务，答案需自行核对。

## 和 OCS Plus 的区别

| | OCS Ren（本仓库） | OCS Plus |
| --- | --- | --- |
| 脚本名 | OCS Ren 网课助手 | OCS Plus 网课助手 |
| 仓库 | `deng121200/ocs-ren-profile` | `broken-star1999/ocsjs-plus` |
| 版本线 | `1.0.0` 起，独立于 Plus 的 `0.1.x` | `0.1.x` |
| 更新源 | 本仓库的 GitHub Release | Plus 仓库的 GitHub Release |
| 字体特征表、通知、图标 | 自托管在本仓库 `public/`，上游 CDN 作为回退 | 上游 `cdn.ocsjs.com` |
| 同页共存保护 | 启动时检测同页是否已有 OCS Plus / 官方 OCS，询问后决定是否运行 | 无 |
| 上游同步 | 按需同步，PR 人工审核 | 镜像分支 + beta 流程 |
| 私有镜像 | `deng121200/ocs-ren-profile-mirror`（备份） | 无 |

存储按脚本隔离（油猴的 `GM_*` 按 `@name` + `@namespace` 分开），两个脚本可以同时装在同一个浏览器里，
配置和题库互不干扰。**但同一个页面不要同时运行两个脚本**：OCS Ren 启动时会检测，发现冲突会弹窗让你选。

## 功能

![模型提供商](docs/assets/providers.jpg)

![答案采用规则](docs/assets/decision-settings.jpg)


- 多模型作答、题库优先、AI 兜底、答案分歧时人工核对。
- 单题重做、图文搜题、在线搜题、题库缓存。
- 平台适配：超星学习通、知到智慧树、职教云、智慧职教、中国大学 MOOC、雨课堂。

详细用法见 [使用指南](docs/usage.md)。

## 开发

需要 Node.js 22 与 pnpm 10.30.3（本机 pnpm 版本不符时，脚本统一用 `npx --yes pnpm@10.30.3`）。

```sh
npx --yes pnpm@10.30.3 install --frozen-lockfile
npm run build        # 产出 dist/ocs.user.js 与 dist/ocs.meta.js
npm test             # 全量回归
npx --yes pnpm@10.30.3 check   # prettier + eslint + tsc
node tools/verify-assets.mjs   # 校验自托管资源（--offline 只查本地校验和）
```

模型与决策在 `packages/core`，页面适配与面板在 `packages/scripts`，样式从 `packages/scripts/assets/less` 编译，
公共构建工具在 `scripts`，测试在 `tests`，自托管资源在 `public/`。

## 维护

- [维护约定](docs/maintaining-fork.md)：分支、发布、上游同步、镜像、AI 循环。
- [参与开发](CONTRIBUTING.md)

### 仓库密钥

两个密钥只存在仓库的 Actions secrets 里，不写进代码。配置后镜像同步与 AI 循环才会生效：

| 名称 | 用途 |
| --- | --- |
| `OPENAI_API_KEY` | AI 循环调用模型（未配置时整轮跳过） |
| `MIRROR_REPO_TOKEN` | 同步私有镜像，需对 `deng121200/ocs-ren-profile-mirror` 有 contents: write |

配置位置：仓库 Settings → Secrets and variables → Actions → New repository secret。

## 致谢与许可

由 [deng121200](https://github.com/deng121200) 维护，基于
[broken-star1999](https://github.com/broken-star1999) 的 OCS Plus 与
[enncy 及 OCS 贡献者](https://github.com/ocsjs/ocsjs/graphs/contributors) 的工作。
保留原作者署名与 MIT 许可，提供商图标沿用 LobeHub Icons 的源文件许可。

[上游 OCS](https://github.com/ocsjs/ocsjs) · [OCS Plus](https://github.com/broken-star1999/ocsjs-plus) ·
[MIT License](LICENSE) · [LobeHub Icons](https://github.com/lobehub/lobe-icons)
