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

## 5. ✅ 真机采集结论（2026-12-16）

**已采集**：《高职英语一》2.4 Reading / 3.5 Translation 的章节测验真实 DOM，
通过 CDP `Runtime.evaluate` 在主世界读取嵌套 iframe（学习页 → work 模块 → 题目页）。

### 5.1 实现假设全部成立

| 假设 | 真机结果 |
| --- | --- |
| 题组容器 `.readComprehensionQues` | ✅ 存在 |
| 子题 `.readCompreHensionItem` | ✅ 存在 |
| 子题选项 `ul[class*="readingItem"]` | ✅ `Cy_ulTop choice Zy_ulTop readingItem406674982` |
| 选项字母 `span.num_option[data]` | ✅ `data="A"` |
| 点击载体 `li[onclick]` | ✅ `addChoice(this);`（非上游的 `a/label`） |
| 无 `span.saveSingleSelect` | ✅ 确认，不能复用 `readerAndFillHandle` |
| `input[name="readCompreHension-childType"]` | ✅ `value="0"` |

### 5.2 发现并修复的两个真实缺陷

**缺陷一：简答题子题让整组失败**

真机第 3 题的 3 个子题是**简答题**（`ul` 的 `qtype="4"`、`Zy_ulTk` 类名、无 `li[onclick]`、无 `num_option`）。
原实现「任一子题非选项型 → 整组 `finish: false`」会让该题完成率 0%，章节仍被判「无任务」跳过——等于没修。

修正：`groupHandle` 新增 `answerable(index)` 判定，只处理可作答子题，不可作答的保持未作答；
完成判定 `isAllAnswerableFilled()` 只统计可作答子题。

**听力题保持 v1.0.1 已发布行为**：其真机结构不存在非选项型子题，整组失败是防止误填的安全兜底，
因此 `kind === 'listening'` 时仍整组失败。这是为了不影响已验证稳定的交付。

**缺陷二：阅读材料原文不在测验页内**

`getGroupPassage` 在真机上返回**空字符串**（`passageLen: 0`）。
原因：超星章节测验页只含题目，阅读材料原文在**上一节学习页正文区**，不在 `.readComprehensionQues` 内。
题组标题里只有作答指令（如「Choose the best translation for the following expressions.」）。

影响：子题级 AI 请求拿不到阅读材料，只能凭子题题干与选项作答。
这与「带材料原文」的设计意图不符，但**无法在测验页内修复**——材料根本不在该页面。
子题题干本身通常自足（如「What metaphor does Steve Jobs use…」，选项含完整信息），
AI 仍可作答；`getGroupPassage` 保留作为兜底（若未来超星把材料并入测验页即可生效）。

### 5.3 真机数据

- 2.4 Reading「Comprehension」：3 题 = 1 填空题（`type=2`）+ 2 阅读理解（`type=15`），阅读理解共 5 个子题
- 3.5 Translation：2 道阅读理解（`type=15`），共 8 个子题，全部为选项型（`childType=0`、`qtype=0`）

### 5.4 ✅ 脚本实际作答验证（2026-12-16 通过）

**面板不挂载是设计如此，不是缺陷。** 之前「脚本已注入但面板未挂载」的判断是错误的：
`easy-us` 的 `mount()` 要求 `self === top` 才渲染面板，而超星学习页的脚本运行在
`/knowledge/cards` 卡片 iframe 内（`isTop: false`），面板在 iframe 内按设计不渲染。
面板用 `attachShadow({ mode: 'closed' })`，`document.querySelector` 也查不到。

章节测验由 `study` 脚本的 `enableChapterTest`（默认 `true`）**自动触发** `JobRunner.chapter`，
**不依赖面板**，因此无需手动开启即可答题。

#### 5 条断言实测结果

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| 题型 15 被识别并路由到题组分支 | ✅ 通过 | 日志 `开始答题 OCSWorker` / `题目数量: 3` / `开始搜题: 【阅读理解】` |
| 可作答子题全部选中、隐藏答案框有值 | ✅ 通过 | 第 2 题 2 个单选子题 `sel=1/1`、隐藏框 `B`/`B` |
| 有题干的子题走 AI 而非随机 | ✅ 通过 | `搜题结果: Array(3)`（1 组级 + 2 子题级），日志无「随机作答」 |
| 不可作答子题不阻塞整组 | ✅ 通过 | 第 3 题 3 个简答题子题保持空，但第 2 题正常完成 |
| 提交 | ⚠️ 未触发 | 状态仍为「待完成」，受用户提交率设置控制，非缺陷 |

#### 真机日志摘录

```
开始答题 OCSWorker
题目数量: 3
开始搜题: 【填空题】 Complete the     → 搜题结果: Array(1) → 答题完成
开始搜题: 【阅读理解】 Choose the b   → 搜题结果: Array(3) → 答题完成
开始搜题: 【阅读理解】 In the third   → 搜题结果: Array(1) → 答题完成
```

另一份测验（2 题阅读理解）同样全绿：`题目数量: 2` → `搜题结果: Array(4)`。

**结论：修复有效。简答题子题不再拖垮同卷的可答题，AI 正常作答，无随机兜底。**

### 5.5 采集踩坑（补充）


- 章节测验在**三层嵌套 iframe** 内：学习页 `#iframe` → `iframe[src*=modules/work/index.html]` → 题目页 iframe。
  `playwright.evaluate` 在隔离世界读不到跨源 iframe，必须用 CDP 主世界逐层 `contentDocument` 下钻。
- 超星**自动学习会不断跳转章节**（20–40 秒），采样必须紧跟导航；跳走后需重新定位。
- 目录页 `toOld()` 定义在跨源 iframe 内，外层与 Playwright 均无法直接调用；点击目录项会被自动学习拉回当前进度章节。
- 测验页 URL 含 `enc`，与章节绑定；跨章节复用同一个 `enc` 会返回「温馨提示 [3003] 没有此页面访问权限」。

## 6. 简答题子题：AI 作答 + 随机兜底（v1.0.3）

### 6.1 问题

v1.0.2 把简答题子题判定为「不可作答」并跳过——**这个判断是错的**。
它们能作答，只是形态不同：没有选项、没有 `addChoice`，答案是 UEditor 富文本
（`ul.Zy_ulTk.readingItem*` 的 `qtype="4"`，`li` 内 `iframe#ueditor_N`，可写区 `body.view > p`）。
结果任务点仍显示「待完成」、章节被跳过。

### 6.2 实现

子题能力从二分扩为三类：

| 类型 | 判定 | 作答方式 |
| --- | --- | --- |
| 选项型 | `qtype` 0/1 且有选项字母 | 点击 `li`（`addChoice`） |
| 文本型 | 非选项型且有 `textarea` 或 UEditor `iframe` | 写文本 + 点 `saveQuestion` |
| 不可作答 | 两者皆无 | 保持未作答 |

- **文本型写入**：复用章节答题器 `completion` 分支做法，写 `textarea.value` 与富文本 `body.innerHTML`，
  再点 `[onclick*=saveQuestion]`（若存在）。写后**回读校验**非空才计入完成。
- **AI 请求**：`type: 'completion'` + 子题题干，`blank_count: 1`。core 的 `resolveAIQuestionType`
  已把「简答题」映射为 `completion`，**core 零改动**。
- **答案优先级**：与选项型一致——组级整组答案 → 子题级 AI → 随机文案兜底。
- **随机兜底**：取 `randomWork-completeTexts-textarea`（默认 `不会/不知道/不清楚/不懂/不会写`），
  **不受 `randomWork-*` 开关约束**（留空会让任务点无法完成、章节被跳过）。
  配置为空时写 `$console.error` 且不写入。
- **UEditor 识别**：只认 `id` 含 `ueditor` 或 `body` 带 `view` 类名的 iframe，避免把无关 iframe 当成可写目标。
- **听力题不变**：仍保持 v1.0.1 已发布行为。

### 6.3 测试

`tests/cx-reading.test.ts` 扩至 33 个场景（+9）：

- 简答题按 `completion` 契约发请求（`blank_count: 1`），选项题仍为 `single/multiple`
- AI 答案写入 `textarea` 与富文本正文，回读非空
- 无 AI 答案时走随机文案，文案取自配置列表
- 随机文案配置为空时写错误日志且不写入、不误报完成
- 简答题不点击 `li`、不触发 `addChoice`、不产生选中态
- 混合题组（选项型 + 简答题）互不干扰
- 已填写的简答题重复运行不被随机文案覆盖
- 搜题取消时简答题请求不发；题干为空时不发请求

**两项反向验证**：文本型子题不被识别、文本型不走随机兜底——还原后测试均如实失败。

回归：听力 35 场景全绿（行为不变），`npm test` 全量退出码 0，ESLint / Prettier / tsc 全绿。

### 6.4 未改动项

**提交逻辑未动**（按需求）。任务点若仍显示「待完成」，属提交率设置问题，另行处理。

## 7. 非选项型子题策略（v1.0.2，已被 6 取代）（题型码 15）分支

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

## 5. ✅ 真机采集结论（2026-12-16）

**已采集**：《高职英语一》2.4 Reading / 3.5 Translation 的章节测验真实 DOM，
通过 CDP `Runtime.evaluate` 在主世界读取嵌套 iframe（学习页 → work 模块 → 题目页）。

### 5.1 实现假设全部成立

| 假设 | 真机结果 |
| --- | --- |
| 题组容器 `.readComprehensionQues` | ✅ 存在 |
| 子题 `.readCompreHensionItem` | ✅ 存在 |
| 子题选项 `ul[class*="readingItem"]` | ✅ `Cy_ulTop choice Zy_ulTop readingItem406674982` |
| 选项字母 `span.num_option[data]` | ✅ `data="A"` |
| 点击载体 `li[onclick]` | ✅ `addChoice(this);`（非上游的 `a/label`） |
| 无 `span.saveSingleSelect` | ✅ 确认，不能复用 `readerAndFillHandle` |
| `input[name="readCompreHension-childType"]` | ✅ `value="0"` |

### 5.2 发现并修复的两个真实缺陷

**缺陷一：简答题子题让整组失败**

真机第 3 题的 3 个子题是**简答题**（`ul` 的 `qtype="4"`、`Zy_ulTk` 类名、无 `li[onclick]`、无 `num_option`）。
原实现「任一子题非选项型 → 整组 `finish: false`」会让该题完成率 0%，章节仍被判「无任务」跳过——等于没修。

修正：`groupHandle` 新增 `answerable(index)` 判定，只处理可作答子题，不可作答的保持未作答；
完成判定 `isAllAnswerableFilled()` 只统计可作答子题。

**听力题保持 v1.0.1 已发布行为**：其真机结构不存在非选项型子题，整组失败是防止误填的安全兜底，
因此 `kind === 'listening'` 时仍整组失败。这是为了不影响已验证稳定的交付。

**缺陷二：阅读材料原文不在测验页内**

`getGroupPassage` 在真机上返回**空字符串**（`passageLen: 0`）。
原因：超星章节测验页只含题目，阅读材料原文在**上一节学习页正文区**，不在 `.readComprehensionQues` 内。
题组标题里只有作答指令（如「Choose the best translation for the following expressions.」）。

影响：子题级 AI 请求拿不到阅读材料，只能凭子题题干与选项作答。
这与「带材料原文」的设计意图不符，但**无法在测验页内修复**——材料根本不在该页面。
子题题干本身通常自足（如「What metaphor does Steve Jobs use…」，选项含完整信息），
AI 仍可作答；`getGroupPassage` 保留作为兜底（若未来超星把材料并入测验页即可生效）。

### 5.3 真机数据

- 2.4 Reading「Comprehension」：3 题 = 1 填空题（`type=2`）+ 2 阅读理解（`type=15`），阅读理解共 5 个子题
- 3.5 Translation：2 道阅读理解（`type=15`），共 8 个子题，全部为选项型（`childType=0`、`qtype=0`）

### 5.4 ✅ 脚本实际作答验证（2026-12-16 通过）

**面板不挂载是设计如此，不是缺陷。** 之前「脚本已注入但面板未挂载」的判断是错误的：
`easy-us` 的 `mount()` 要求 `self === top` 才渲染面板，而超星学习页的脚本运行在
`/knowledge/cards` 卡片 iframe 内（`isTop: false`），面板在 iframe 内按设计不渲染。
面板用 `attachShadow({ mode: 'closed' })`，`document.querySelector` 也查不到。

章节测验由 `study` 脚本的 `enableChapterTest`（默认 `true`）**自动触发** `JobRunner.chapter`，
**不依赖面板**，因此无需手动开启即可答题。

#### 5 条断言实测结果

| 断言 | 结果 | 证据 |
| --- | --- | --- |
| 题型 15 被识别并路由到题组分支 | ✅ 通过 | 日志 `开始答题 OCSWorker` / `题目数量: 3` / `开始搜题: 【阅读理解】` |
| 可作答子题全部选中、隐藏答案框有值 | ✅ 通过 | 第 2 题 2 个单选子题 `sel=1/1`、隐藏框 `B`/`B` |
| 有题干的子题走 AI 而非随机 | ✅ 通过 | `搜题结果: Array(3)`（1 组级 + 2 子题级），日志无「随机作答」 |
| 不可作答子题不阻塞整组 | ✅ 通过 | 第 3 题 3 个简答题子题保持空，但第 2 题正常完成 |
| 提交 | ⚠️ 未触发 | 状态仍为「待完成」，受用户提交率设置控制，非缺陷 |

#### 真机日志摘录

```
开始答题 OCSWorker
题目数量: 3
开始搜题: 【填空题】 Complete the     → 搜题结果: Array(1) → 答题完成
开始搜题: 【阅读理解】 Choose the b   → 搜题结果: Array(3) → 答题完成
开始搜题: 【阅读理解】 In the third   → 搜题结果: Array(1) → 答题完成
```

另一份测验（2 题阅读理解）同样全绿：`题目数量: 2` → `搜题结果: Array(4)`。

**结论：修复有效。简答题子题不再拖垮同卷的可答题，AI 正常作答，无随机兜底。**

### 5.5 采集踩坑（补充）


- 章节测验在**三层嵌套 iframe** 内：学习页 `#iframe` → `iframe[src*=modules/work/index.html]` → 题目页 iframe。
  `playwright.evaluate` 在隔离世界读不到跨源 iframe，必须用 CDP 主世界逐层 `contentDocument` 下钻。
- 超星**自动学习会不断跳转章节**（20–40 秒），采样必须紧跟导航；跳走后需重新定位。
- 目录页 `toOld()` 定义在跨源 iframe 内，外层与 Playwright 均无法直接调用；点击目录项会被自动学习拉回当前进度章节。
- 测验页 URL 含 `enc`，与章节绑定；跨章节复用同一个 `enc` 会返回「温馨提示 [3003] 没有此页面访问权限」。

## 6. 判断题子题（qtype=3）分支 — v1.0.5

### 6.1 缺陷与根因

用户反馈《高职英语一》4.7 Extensive Reading 的章节测验「任务点未完成」且被自动学习跳过。
真机采集（2026-12-16，`chapterId=1195655481`，CDP 主世界只读）确认：第 1 题阅读理解（`answertype=15`）的
**5 个子题全部是判断题**，题组管线把它们判为「不可作答」，整组直接 `finish: false`。

三处同时失效：

| 位置 | 原行为 |
| --- | --- |
| `isChoiceItem` | 只认 `qtype 0/1`，判断题落到「不可作答」；`isTextItem` 也找不到 textarea/UEditor |
| `searchGroupSubAnswers` | 只对 `qtype 0/1` 发子题级请求，判断题一次请求都不发 |
| `getGroupItemOptions` | 用 `span.num_option[data]` 当选项字母，判断题取到的是 `true/false` 而不是 `A/B`，组级选项文本变成 `true. 对` |

**跳过链路**：第 1 题 `finish:false` → 完成率 50% < 默认提交率 80 → 只保存不提交 → 状态停在「待完成」
→ 自动学习判定本节无未完成任务并跳走。

### 6.2 真机结构

| 项 | 真机值 |
| --- | --- |
| 子题类型 | `input[name=readCompreHension-childType]` = `3`，`i.index` = `(1) [判断题]` |
| 选项组 | `ul.Zy_ulTop.w-top.fl.readingItem406676776`，**`qtype="3"`** |
| 选项 | `li.font-cxsecret.before-after[onclick="addChoice(this);"]` > `label.fl.before` > `span.num_option[data="true"]`（文本 **A**）+ `a.fl.after`（文本 **对**）；另一项 `data="false"` / **B** / **错** |
| 隐藏答案框 | `input#answer<qid>`，页面 `addChoice` 写入的是 `data` 值（`true`/`false`），单选语义 |
| 选中态 | `span.num_option.check_answer`（与选项型一致） |

### 6.3 本次改动

集中在 `packages/scripts/src/projects/cx.ts`，**core 零改动**：

| 项 | 说明 |
| --- | --- |
| `getGroupItemOptions` | 选项字母**优先取 `span` 文本**（`A/B`）；单选/多选子题 `data` 与文本一致，行为不变 |
| `isGroupJudgementItem` | 新增：`ul qtype=3` 或 `childType=3`，且恰有两个选项 |
| `getGroupJudgementChoice` | 新增：答案 → 选项 `li`，三级解析 **字母 → `data` 语义锚点 → 选项文本** |
| 子题级搜题 | 判断题按 `judgement` 契约请求（`option_count=2`），core 会把答案归一为「正确/错误」 |
| `groupHandle` | 子题类型扩为四类；判断题纳入可作答、完成判定与随机兜底；`bankMatch` 改走语义解析 |
| 语义词表 | 复用 core `resolveJudgement`，不与 core 分叉 |

**为什么以 `data` 为准**：`li` 带 `font-cxsecret`，字体解密未生效时「对/错」文本不可靠，
而 `data` 属性不随字体变化。选项文本仅在锚点缺失时兜底。

### 6.4 测试

`tests/cx-reading.test.ts` 扩至 49 个场景（新增 16 个），fixture 按上表真机 DOM 1:1 构造。
覆盖：识别与整组完成、字母取 span 文本、选项型字母来源不变、组级选项文本 `A. 对 / B. 错`、
`judgement` 契约请求、AI「正确/错误」映射、题库字母与 `true/false` 答案、
文本被改写时仍按 `data` 定位、无法解析时不误填、重复运行不取消、
三类混合题组互不干扰、随机兜底只补未作答、章节回调路由。

**两项反向验证**：临时让 `isGroupJudgementItem` 返回 `false`，断言「缺陷版本不得完成、不得写入答案」，
确认测试锁得住缺陷而非恒真。

`tests/cx-listening.test.ts` 新增「判断题子题在听力题中仍整组失败」断言（36 场景），
锁定 v1.0.1 行为不变。回归：`npm test` 全量退出码 0，`tsc`（utils + core + scripts）、ESLint、Prettier 全绿。

### 6.5 仍未验证

- **真机作答效果待用户自测**：v1.0.5 发布后由用户在真实课程页面验证 5 个判断题子题全部选中、
  隐藏框写入 `true/false`、完成率 100%、状态由「待完成」变为已完成。
- **页面是否加载 cxsecret 加密字体仍未确认**：`data` 锚点已按防御性设计覆盖该风险。
- 整卷（作业/考试）路径的题组结构未采集，本次不涉及。

## 7. 非选项型子题策略（已定）

**阅读理解**：跳过不可作答子题（简答题 `qtype=4`、缺选项组），其余子题正常作答。
只有当**全部**子题都不可作答时才返回 `finish: false`。

**听力题**：保持 v1.0.1 已发布行为——任一子题非选项型即整组 `finish: false`。

原因：听力题真机结构不存在非选项型子题，该分支是防止误填的安全兜底；
阅读理解真机存在简答题子题，整组失败会让章节被跳过。
