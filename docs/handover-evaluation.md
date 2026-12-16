# 交接任务书：超星测评题（题型码 21）分支

[返回项目首页](../README.md) · [使用指南](usage.md)

## 1. 背景与根因

用户反馈「章节测验无法正常答题」，浏览器注释定位到《高职英语一》4.2 Warming Up 的
「Time Management」章节测验：5 道【测评题】，全篇选项无法选择。

**根因（真机采集 + 源码双向确认）**：测评题的题型码是 `answertype=21`（`.TiMu[data="21"]`），
而 `getQuestionType()` 此前只映射 0–11 / 14 / 15 / 19 / 20。21 落到 `undefined`，
章节答题器 `work()` 直接走到末尾 `return { finish: false }` —— 一道都不点、完成率 0%。

题目识别本身正常（题干可提取），失败只发生在作答阶段；任务点识别链路也正常
（`searchJob` 能匹配到该测验，`jobid` 与 attachment 一致）。

## 2. 真机采集结论（2026-12-16，`frame_content`，jQuery 1.9.0）

| 项 | 真机结果 |
| --- | --- |
| 题型码 | `input#answertype<id>` 值 `21`；`.TiMu[data="21"]` |
| 限选数 | `input#selectNum<id>` 值 `1`（题干显示「最多选 1 项」） |
| 隐藏答案框 | `input#answer<id>`，初始为空 |
| 选项结构 | `li[prefunction=checkEvaluationSelectNum][onclick="addcheck(<id>)"][data=<id>]` > `label.fl.before` > `input[name="answercheck<id>"][type=checkbox][value=A]` + `a.fl.after` |
| 选中态 | `li.Hover` + jQuery `attr('checked')`（**不是** `check_answer` / `aria-checked`） |
| 点击语义 | 切换（checkbox）；`checkEvaluationSelectNum` 在已选满时拦截并提示「最多选 N 项」 |
| 写入时机 | `li` 的 `onclick` 触发 `addcheck`，**延迟 200ms** 才把答案写入 `#answer<id>` |
| 提交校验 | 页面提交校验无 21 分支（测评题不计分，只要作答即可） |

jQuery 1.9 布尔属性语义已实测：`$(input).attr('checked', true)` 会同时设置 DOM 属性与
`.checked` 属性；原生 `click()` 取消后 `.attr('checked')` 读回 `undefined`，
而 `getAttribute('checked')` 仍残留 —— 因此选中判定必须用 `li.Hover` 或 `input.checked`，
不能只用 `getAttribute('checked')`。

## 3. 本次改动

集中在 `packages/scripts/src/projects/cx.ts`，**core 零改动**；另有一处 `font-decrypt` 可选参数。

| 项 | 说明 |
| --- | --- |
| `getQuestionType(21)` | 新增返回 `'evaluation'`；17 等未映射码仍返回 `undefined` |
| 顶层测评题 helper | `getEvaluationOptionEntries` / `isEvaluationQuestionRoot` / `getEvaluationSelectLimit` / `getEvaluationAnswerInput` / `isEvaluationOptionSelected` / `evaluationHandle`，章节与整卷共用 |
| 搜题契约 | 测评题按 `#selectNum` 映射为 `single`（限选 1 项）/ `multiple`，沿用现有客观题通道；题库+AI 混合路径 `answerQuestion` 同步该映射 |
| 作答协议 | 只点击 `a.after`（不点 `label`，避免原生激活 + 页面 handler 双重切换）；先取消多余项、再选中新项；已选中的目标不重复点击 |
| 写入校验 | 等待 300ms 后回读 `li.Hover` 与 `#answer<id>`；不一致时执行显式同步兜底并再次校验，仍不一致才 `finish: false` |
| 答案解析 | 完全复用 `createDefaultQuestionResolver`（选项文本匹配 + 纯字母兜底 + AI 原生答案），按 DOM 顺序去重并截断到限选数 |
| 随机兜底 | 与客观题一致，受 `randomWork-choice` 开关约束，且只选 1 项 |
| 标题清洗 | 章节与整卷标题都剥离「最多选 N 项」，避免污染题库与 AI 匹配 |
| 未识别题型 | 两条路径的 `work()` 末尾改为显式告警（`$console.warn` + 每种题型码只弹一次气泡），取代原先的静默 `finish: false`；找不到题型字段时用独立文案 |
| 章节 `common_options` | 补 `return { finish: false }`，避免穿透到未识别题型警告而误报 |
| 字体解密 | `decryptElements` 新增可选 `skipAsciiOnlyText`（默认关闭），cx 侧开启：跳过纯 ASCII 文本节点，防止存在 cxsecret 字体时误改英文题干 |
## 4. 测试

`tests/cx-evaluation.test.ts` 共 21 个场景，已接入 `npm test`。fixture 用真机采集结构，
页面交互按采集到的 `right2.js` / `addcheck` / `checkEvaluationSelectNum` 源码等价实现
（含 jQuery 1.9 布尔属性语义与 `brokenWrite` 写入失效模拟）。

覆盖：21 → `evaluation` 且既有映射不变、章节与整卷标题剥离「最多选 N 项」、
章节答题器路由到测评题分支并真实写入、题库按选项文本匹配、AI 原生答案按字母写入、
限选 1 项时改选先清除旧选中且不触发拦截、重复运行不取消已选项、
答案多于限选数按 DOM 顺序截断、`checked` 属性过期但属性为 false 时判为未选、
只点击 `a.after` 不触发 label 激活、页面写入失效走显式同步兜底、兜底后仍不一致不报完成、
随机兜底受开关约束且只选 1 项、未识别题型码告警且不点击、同一题型码只弹一次气泡、
找不到题型字段用独立文案、共用选项题未命中不再误报、整卷路径形态匹配才作答、
整卷路径形态不符只告警不点击。

**反向验证**：临时把 21 的映射改成 `val === 99` 后，测试断言「21 不得再被识别」且
「缺陷版本不得完成测评题、不得写入答案」，确认测试锁得住缺陷而非恒真。

`tests/cx-mathjax-ai-compat.test.ts` 的依赖注入清单同步登记了测评题顶层依赖
（该测试以 AST 提取整卷搜题区域执行，不登记会 ReferenceError）。

回归：`npm test` 全量退出码 0，`tsc`（core + scripts）、ESLint、Prettier 全绿。

## 5. 真机实测结论（2026-12-16，用户确认通过）

v1.0.4 发布后由用户在真实课程页面实测确认：**测评题已能正常作答、章节测验可完成**。

用户反馈为「实测通过」，未逐项说明验证范围；本节只记录该结论，不替用户补充未确认的细节。

实测前的采集背景：初次排查时 Edge 未检出用户脚本（`GM_info` undefined、无 OCS 元素），
诊断依据为源码 + 真机 DOM 证据；实测通过后该风险已解除。

### 仍未验证

- **整卷（作业/考试）路径的测评题 DOM 未采集**：仅实现页面结构核对 + 回读校验，形态不符只告警不点击。
  整卷变体（`qtype="21"` + `addMultipleChoice`）留待真机补采。
- **页面是否加载 cxsecret 加密字体未确认**：字体解密 ASCII 保护按防御性加固实现，无加密字体时无副作用。
- 实测由用户手工确认，未留存 `#answer<id>` 写入值与完成率日志的原始记录。

## 6. 已知边界

- 测评题是自评问卷、没有标准答案，题库基本搜不到：实际靠 AI 或随机兜底作答。
  未开启「随机选择」且题库/AI 都没有答案时，测评题保持未作答（与单选/多选一致），
  此时该章节完成率可能仍为 0。
- 纯字母多选答案必须升序且不重复（core `isPlainAnswer` 既有约束），否则视为无法匹配。
- 整卷单题重做适配器只支持单选/多选/判断/填空四类，测评题不注册重做入口。