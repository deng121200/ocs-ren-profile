# 交接任务书：超星章节测验阅读理解（题型码 15）分支

[返回项目首页](../README.md) · [使用指南](usage.md)

## 1. 背景

章节答题器 `chapter()` 的 `work()` 原先只处理 单选/多选/判断/填空/连线/共用选项/听力 七类题型。
阅读理解（`answertype=15`）虽已被 `getQuestionType()` 识别为 `reader`，但落到末尾 `return { finish: false }`
→ 完成率 0% → 章节被判「无任务」而跳过，与 v1.0.1 修复前的听力题表现完全一致。

## 2. 本次改动

实现集中在 `packages/scripts/src/projects/cx.ts`，**core 零改动**。

题组管线由听力题专用泛化为两类题组共用：

| 项 | 说明 |
| --- | --- |
| `GROUP_KIND_LABELS` / `GROUP_KIND_MARKS` | 题组类型在日志与子题标记中的显示名 |
| `groupSubItemMark` / `parseGroupSubItemMark` | 子题标记按题型参数化，两类结果互不误认 |
| `searchGroupSubAnswers` | 子题级 AI 搜题，新增 `kind` 与 `passage` 参数 |
| `groupHandle` | 题组处理器，答案优先级：组级整组匹配 → 子题级 AI → 随机兜底 |
| `getGroupPassage` | 新增：提取阅读材料原文 |

与听力题的两处实质差异：

1. **子题级请求携带阅读材料**。阅读理解子题题干常是「根据文章，作者为什么…」，脱离原文 AI 基本答不出。
   听力题组级标题只有作答指令，子题题干常为空（纯音频）；阅读理解则把材料原文并入每个子题请求的标题与图片。
2. **只有材料没有子题题干时仍发请求**。听力题是「题干为空则跳过」，阅读理解允许仅凭材料作答；
   材料与题干都为空才跳过，避免浪费额度。

听力题标记文案保持已发布格式（`（听力子题 N）`），阅读理解使用 `（阅读子题 N）`。

`listeningHandle` / `listeningSubItemMark` 等旧别名已删除——泛化后生产代码无调用，保留会触发 ESLint
`no-unused-vars`。测试改为直接调用泛化函数。

## 3. 阅读材料提取的实现

`getGroupPassage(root)` 递归遍历 `.readComprehensionQues`，跳过：

- `.readCompreHensionItem` 子题子树（题干与选项不得混入材料）
- `STYLE` / `SCRIPT` 块
- 题组标题里的作答指令（不在 `.readComprehensionQues` 内，天然排除）

递归而非只取直接子节点：材料可能与子题隔着一层或多层包装（如 `.readcomprehension_content`）。
**该缺陷在写测试时被发现并修正**——最初只遍历直接子节点，测试立刻失败。

## 4. 测试

`tests/cx-reading.test.ts` 共 22 个场景，已接入 `npm test`。

覆盖：题型码 15 路由到题组分支并真实写入隐藏答案框、材料提取（含排除子题题干/选项/作答指令/样式）、
root 缺失安全返回、子题请求携带材料与该子题题干、仅材料无题干仍发请求、两者皆空不发请求、
两类子题标记互不误认、子题级答案按序号填入、部分匹配不被随机顶替（20 轮）、组级优先、
字母越界走随机、单选拒绝多字母、多选接受合并字母串、随机日志按题型区分、无普通模型时跳过、
搜题取消/任务关闭时拦截、非选项型与缺选项组子题保持未作答、重复运行不取消已选项、
随机结果落在真实选项内（12 轮）。

**三项反向验证**（确认测试锁得住缺陷，而非恒真）：

| 注入的缺陷 | 测试结果 |
| --- | --- |
| 材料提取退回单层遍历 | 失败（`必须提取到材料原文`） |
| 子题请求不带阅读材料 | 失败（`标题必须带阅读材料`） |
| 去掉 `work()` 的 reader 路由 | 失败（`阅读理解必须走题组分支并完成`） |

回归：`npm test` 全量退出码 0，`lint:check` / `tsc:check` / ESLint 全绿。

## 5. ⚠️ 未验证项：真机 DOM 结构

**这是本次交付最大的未决风险。**

本地 `.scratch` 下全部 HTML 中只有 `probe-workApi.html` 含真实章节测验，题型码清一色 `19`，
**没有任何阅读理解（15）的 DOM 样本**。`tests/cx-reading.test.ts` 的 fixture 是依据
听力题真实样本 + 上游 ocsjs 章节 reader 分支**推断构造**的，未经验证。

推断依据：

- `cx-question-type.ts` 注释载明「19 听力题：题组结构与阅读理解一致」
- 上游 ocsjs 章节 reader 分支同样取 `.readCompreHensionItem`，子题题型读 `input[name="readCompreHension-childType"]`——该 input 在现有听力题样本中即存在

**若真机结构不符，需同时修正 `getGroupPassage` 与测试 fixture。** 具体待验证点：

1. 材料原文的实际容器（是否在 `.readComprehensionQues` 内、是否隔着 `.readcomprehension_content`）
2. 子题选项 `ul` 的 `qtype` 与字母载体（`span.num_option[data]` / `span.num_option_dx[data]`）
3. `li` 的 `onclick` 是否同为 `addChoice`（上游对 reader 是点 `a/label`，与听力题不同）
4. 选中态 class 是否同为 `check_answer` / `check_answer_dx`
5. 是否存在非选项型子题（填空/判断）

### 采集方法

沿用 `docs/handover-listening-random.md` 第 6 节的成熟做法：

- 需手动把 `dist/ocs.user.js` 导入脚本猫（后台页被浏览器安全策略拦截，无法自动化安装）
- 用 CDP `Runtime.evaluate` 在**主世界**读 DOM（`playwright.evaluate` 在只读隔离世界，跨源 iframe 的 `contentDocument` 为 `null`）
- 导航前先 `Debugger.enable`；页面 20–40 秒后自动跳下一节，采样须每 0.5 秒且导航后立即开始
- 用户脚本的 `$console` 只写日志面板，不写浏览器控制台
- 判断脚本是否运行看 `customElements.get('search-infos-element')` 与 `tab.dev.logs()` 的 `Script.onstart`

### 真机断言（5 条全过才算验收）

1. 题型 15 被识别并路由到题组分支
2. 全部子题选中、隐藏答案框有值
3. 有题干的子题走 AI 而非随机（搜题结果数 = 1 组级 + N 子题级）
4. 完成率 100% 并提交
5. 练习变已完成、未完成数归零

## 6. 非选项型子题策略

沿用听力题现状：**任一子题非选项型（`qtype` 非 0/1 或无选项组）→ 整组 `finish: false`**。

这意味着含非选项型子题的阅读理解章节仍会被跳过。之所以没有改成「跳过该子题、其余照常完成」，
是因为该项在计划阶段明确留待真机采集后再定——**当前无样本，无法判断这样做是否会误填**。
若真机出现此类题型，需重新评估。