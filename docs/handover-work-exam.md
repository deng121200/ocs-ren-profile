# 交接任务书：作业/考试整卷与随堂练习移植章节测验经验

[返回项目首页](../README.md) · [使用指南](usage.md)

## 1. 背景与根因

章节测验（`chapterTestTask`）在 v1.0.1~1.0.6 积累了七类修复，但作业/考试整卷（`workOrExam`）
与随堂练习（`mobilelearn`）两条路径几乎没吃到：

- 整卷仍用旧版选择器，且**没有**题组、连线、共用选项分支，也**没有**题目资源等待；
- 随堂练习**完全不读题型码**，只看题根 `classList`（`single-choice` / `multiple-choice` / 选项数），
  听力题、阅读理解、连线题、测评题一律被错判成单选/多选/判断/填空。

### 1.1 整卷页的真实结构与旧选择器全部失效

真机采集（2026-12-15，`.scratch/probe-workApi.html`，整卷「做作业」页 `addStudentWorkNewWeb`）中，
旧版选择器命中数**全部为 0**：

| 现有 `workOrExam` 选择器 | 该样本命中数 |
| --- | --- |
| `root: '.questionLi'` | 0 |
| `options: '.answerBg .answer_p, .textDIV, .eidtDiv'` | 0 |
| `lineAnswerInput: '.line_answer input[name^=answer]'` | 0 |
| `lineSelectBox: '.line_answer_ct .selectBox'` | 0 |
| `reading: '.reading_answer'` | 0 |
| `filling: '.filling_answer'` | 0 |

实际结构是 `div.singleQuesId#question<id> > div.TiMu[data=<题型码>]，与**章节测验同构**。
这意味着旧版整卷答题器在新版页面上大概率一道题都取不到，不只是「题型不支持」。

### 1.2 整卷提交校验比章节严

整卷页 `saveWork` 前的校验：`type 0/1` 要求 `#answer<id>` 非空；`type 11/20` 要求答案
是 JSON 数组且每项 `content` 非空。**空着会直接卡住提交**，而章节测验留空只是被判「无任务」。

## 2. 样本采集结论

| 项 | 采集结果 |
| --- | --- |
| 整卷新版骨架 | `div.singleQuesId > div.TiMu[data]`，题型码在 `.TiMu[data]` 与 `#answertype<id>` |
| 题组（听力 19） | `.readComprehensionQues` / `.readCompreHensionItem` / `ul[class*=readingItem]` / `li[onclick=addChoice]` / `span.num_option[data]`，与章节测验一致 |
| 页面写入脚本 | `addChoice`（单选，清空同题其他项）、`addMultipleChoice`（多选，`num_option_dx` + `check_answer_dx`）、`addcheck`（测评题，延迟 200ms）、`setConnLineAnswer`（连线，按 `li.lineOption[index]` 排序读 `attr('value')`） |
| 题组答案聚合 | `setReadComprehensionAnswer()` 按 `ul[qtype]` 收集：0/1 读 `#answer<qtid>`，3 读后转布尔，2/4 读 UEditor |
| 整卷特有题型码 | 13 排序题（`.sortQuesSelect select`）、14 完形填空（`clozeTextQues`）、17 程序题、26 作文题；`getQuestionType` 均未映射 |

## 3. 本次改动

集中在 `packages/scripts/src/projects/cx.ts`，**core 零改动**。

### 3.1 整卷 `workOrExam()`

| 项 | 说明 |
| --- | --- |
| 骨架探测 | `detectCxExamLayout` / `getCxExamRoots`：新版（`.singleQuesId .TiMu`）与旧版（`.questionLi`）两套并存，旧版行为不变 |
| root 形态 | 新版用元素数组（非预览模式逐题页会切换题目，worker 每次 `doWork` 重新读取） |
| 客观题 | `getCxExamChoiceOptions` / `isCxExamOptionSelected` / `cxExamChoiceHandle`：点击 `li` 触发页面 `addChoice` / `addMultipleChoice`，写后回读 `check_answer` / `check_answer_dx` |
| 填空题 | `getCxExamBlankFields` / `isCxExamBlankFilled` / `cxExamBlankHandle`：textarea 与 UEditor 富文本都写（只认 id 含 ueditor 或正文带 view 类名的 iframe） |
| 题组 | 复用章节测验 `groupHandle`（听力 19 / 阅读理解 15） |
| 连线题 | 复用章节测验 `lineHandle`（含四态写入回读） |
| 测评题 | 复用 `evaluationHandle`；形态不符仍只告警不点击 |
| 题型码回退 | 隐藏框读不出时回退题根 `.TiMu[data]`（仅新版生效） |
| **强制随机兜底** | 答不上时强制随机，**不受**「随机选择」开关约束（整卷留空会卡提交）；只补未作答的题/子题/行，已有答案不覆盖，重复运行幂等 |
| 题目资源等待 | 移植章节测验 `countQuestionResources` / `waitForQuestionResources`，复用「资源等待超时」设置；挂在 worker 的 answerer 入口（`commonWork` 同步建 worker，无法在建 worker 前 await）；超时只告警并继续答题 |
| 共用选项题（20） | 本版**未采集到真实 DOM**，只告警不点击 |
| 未识别题型 | 沿用 `warnUnknownCXQuestionType`；13 / 17 / 26 等整卷特有码归入显式告警，本版不实现作答 |

### 3.2 随堂练习 `mobilelearn()`

题型判定改为**题型码优先、题根 class 回退**：页面带 `#answertype<id>` 时以题型码为准，
读不出或指向本页未实现作答的题型时才回退原有 `classList` 判定，既有行为不变。

**本版只改题型判定这一层**：随堂练习页（`/page/quiz/stu/answerQuestion2`）零样本，
`.question-item` / `.option-result` / `.question-name` 无任何样本佐证，
具体作答写入协议未动。

### 3.3 实现约束（后续改动需注意）

现有 4 个 cx 测试（evaluation / line / listening / reading）都用 AST 把 `work` 回调**单独提取**执行，
并断言 `OCSWorker` 恰好 3 个（整卷=0、随堂练习=1、章节=2）。因此：

- 三个 worker 的**顺序与数量**不可变；
- `work` 回调必须**自包含**：不得引用闭包变量（如 `layout`），也不得引用测试未登记的顶层函数，
  否则提取后变成 `ReferenceError`。骨架判定因此按题根自身（`root.classList`）做，而不是闭包变量；
- 顶层函数名被测试按名单提取，**改名会直接让测试失败**。

## 4. 测试

- `tests/cx-work-exam.test.ts`：18 个场景。fixture 按真机采集结构构造，页面行为按采集到的
  `addChoice` / `addMultipleChoice` / `addcheck` / `setConnLineAnswer` 等价实现。
- `tests/cx-mobilelearn.test.ts`：10 个场景，验证题型码优先与 class 回退。

覆盖：新版骨架路由、客观题按字母/文本/AI 原生答案写入、多选逐项写入、判断题语义锚点、
填空题逐空写入、题组逐子题写入、连线题写入与提交收集、测评题、题型码回退、
强制随机兜底不受开关约束、随机不顶替已有答案（幂等）、形态不符只告警不点击、
未识别题型只告警、共用选项题只告警。

**反向验证**：注入「不识别新版骨架」后，按旧版真实选择器取元素（新版页面上命中 0 个），
必须不得完成、不得写入答案；注入「去掉题型码判定」后，题型码与 class 冲突时必须判错。

回归：`npm test` 全量退出码 0，`pnpm@10.30.3 check`（prettier + eslint + 三个包 tsc）退出码 0。

## 5. 仍未验证

- **整卷客观题的选项 DOM 未采集**：样本里只有 2 道听力题，单选/多选/判断/填空的选项结构
  是按章节测验同构推断的（`ul.Zy_ulTop > li` + `span.num_option[data]` + `li[onclick]`），
  真机未确认。形态不符时会告警且不点击，不会误填。
- **整卷连线题 / 共用选项题 / 排序题 / 阅读理解 / 测评题的 DOM 未采集**：连线题与测评题按
  章节测验同构复用，共用选项题与排序题本版只告警。
- **随堂练习页零样本**：本版只改题型判定，作答协议未动。
- **考试整卷预览页**（`/mooc2/exam/preview`，用 `input[name^="type"]`）与
  **逐题页**（禁止整卷预览时）的骨架未采集。
- 整卷强制随机兜底会让答不上的题被填上随机答案，**正确率无法保证**（已在代码注释标注）。

## 6. 已知边界

- 强制随机兜底不受「随机选择」开关约束：整卷留空必然卡提交，取舍与章节测验的听力/阅读/连线一致。
- 客观题「已有选中项」视为已作答不覆盖——用户手动选过但选错的题不会被纠正。
- 连线题不注册单题重做入口（`cx-question-retry` 只支持单选/多选/判断/填空四类）。
- 资源等待超时后**继续答题**（章节测验是退出自动答题）：整卷因单个资源失败就整体退出，
  用户会白白丢掉作答时间。
- 旧版整卷骨架的行为完全未改动，但旧版页面本身未回归验证。
