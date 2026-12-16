# 交接任务书：超星连线题（题型码 11）分支

[返回项目首页](../README.md) · [使用指南](usage.md)

## 1. 背景与根因

用户反馈「章节测验自动跳过本页面任务点」，浏览器注释定位到《高职英语一》5.2 Warming Up 的
「How to Improve Your Workplace Communication Skills」章节测验：3 道题，其中 2 道【连线题】
（`connLine_406673749` 7 行图片变体、`connLine_406673750` 4 行文本变体），另 1 道阅读理解。

**根因（真机采集 + 离线复现双向确认）**：章节答题器的连线题分支只写三处——移除旧 `option[selected]` 属性、
给目标 `option` 加 `selected` 属性、改 `.chosen-single span` 文本。而页面收集器
`getOneConnLineAnswer` 按 `$(select).attr('value')` 取提交值，加载 jquery-migrate 时读到的实际是
`select` 的当前值（由选中态决定）。

用真机采集的 HTML + 页面同源脚本离线复现：

| 场景 | 仅属性写入的结果 |
| --- | --- |
| 全新解析（选中态未变脏） | 有效，收集器读到新值 |
| 选中态已变脏（用户点过下拉框 / 页面 chosen 写过 `option.selected` / 上一轮运行过） | **失效**：`select` 提交值仍是旧值，chosen 文本已是新字母 |

即「下拉框显示正确、实际提交答案没变」——正是用户注释里「当前无法完成连线」的症状。
完成率不足（默认提交阈值 80%）→ 练习不被提交 → 章节被判「无任务」而跳过。

叠加两个放大因素：答案解析要求 `splitAnswer` 结果长度恰好等于下拉框数量且每项能在 `option[value]` 命中，
不支持行号前缀 / JSON / 合并字母串 / 图片占位符；连线题也不在章节随机作答分支内（随机分支只覆盖
单选/多选/判断/填空），任一路径拿不到答案就整题空着。

## 2. 真机采集结论（2026-12-16，`frame_content`，chapterId=1195655487）

| 项 | 真机结果 |
| --- | --- |
| 题型 | `.TiMu[data="11"]`；隐藏框 `input#answertype<id>`（属性选择器 `input[name^='answertype'][value='11']` 命中 2 个） |
| 容器 | `div#connLine_<id>.matching` > `ul.ulTop.firstUlList` / `ul.ulTop.secondUlList` / `ul.ulTop.thirdUlList` |
| 行结构 | `li.lineOption[index]` > `span.matchNum` + `span.matchLine` + `span.matchSelect` > `select.dept_select` |
| 选项 | `option[value=A..G]`，未作答行首项带 `selected` 属性；`<select>` 本身**无** `value` 属性 |
| chosen | `select` 被 `display:none`，同级 `.chosen-container` > `a.chosen-single > span` 显示当前字母 |
| 页面收集 | `setConnLineAnswer()` 逐题取 `.thirdUlList select`，`getOneConnLineAnswer` 按 `li.lineOption[index]` 排序后 `JSON.stringify` 写入 `input#answer<id>` |
| 提交校验 | `btnBlueSubmit` / `noSubmit` 都先调 `setConnLineAnswer()`；校验要求每行 `content` 非空 |
| 图片变体 | 第一组 7 张图（`/star3/origin/*.png`），第二组为文本——AI/题库答案为 `1-[图片N]` 形式 |

## 3. 本次改动

集中在 `packages/scripts/src/projects/cx.ts` 与 `packages/scripts/src/projects/common.ts`，**core 零改动**。

| 项 | 说明 |
| --- | --- |
| 完整写入 | 同时覆盖 `option.selected` 选中态、`option` 的 `selected` 属性、`select` 值属性、chosen 文本，并派发 `change` 事件（取自元素所在文档，跨 realm 安全）。不派发 `chosen:updated`：chosen 的 `results_build` 会把显示文本重置为占位符，反而覆盖写入的字母 |
| 写后回读 | `verifyCxLineSelection` 校验 select 当前值、select 值属性、option 选中态、chosen 文本四态一致才计入完成；不一致返回 `finish:false` 并告警，不误报 |
| 可提交判定 | `isCxLineRowConsistent` 只校验当前值 / 选中态 / 文本三态（不校验值属性：真机未作答行的 `<select>` 本来就没有该属性） |
| 答案解析 | AI 原生数组 → 配置分隔符 → 默认分隔符 → JSON 数组 → 空白/逗号分隔 → 合并字母串按行数等分 → 多结果逐条；逐项剥离 `1-B` / `1、` / `1.` 行号前缀 |
| 图片答案 | 移植上游 `resolveCxLineAnswer`：`[图片N]` 按 titleTransform 的图片收集顺序定位，该图在第二组中的位置即字母序号；答案直接给图片 URL 时同样映射 |
| 随机兜底 | 与听力/阅读题组一致，不受 `randomWork-choice` 约束；只补「未被答案路径确认且仍处默认选中态」的行，重复运行不顶替已写入的答案（`WeakSet` 跨次保护） |
| 题库匹配 | 章节 `bankMatch` 的连线题分支改用同一套解析，带前缀或图片占位符的题库答案不再被提前过滤 |
| 资源等待 | 移植上游 `countQuestionResources` / `waitForQuestionResources`（图片/视频/音频加载完成后再答题，失败重试一次，超时退出自动答题）；`common.ts` 新增 `resourceWaitTimeout`（默认 60 秒） |
| 题型兜底 | 隐藏题型框读不出题型码时回退题根 `.TiMu` 的 `data` 属性；仅作防御，隐藏框可读时不生效 |
| 形态不符 | 题根标明是连线题但找不到下拉框时显式告警，不静默当作未识别题型 |

## 4. 测试

`tests/cx-line.test.ts` 共 25 个场景，已接入 `npm test`。fixture 按真机采集结构构造，
页面行为按采集到的 `setConnLineAnswer` / `getOneConnLineAnswer` 等价实现，
收集器取值按 jQuery `attr('value')` 的两种形态（加载 / 未加载 jquery-migrate）分别验证。

覆盖：题型映射、作用域与下拉框定位、答案解析（纯字母 / 行号前缀 / `[图片N]` / 图片 URL）、
候选组拆分、干净态与脏态写入、change 事件派发、回读校验、默认态判定、章节答题器路由、
行号前缀与 AI 原生数组答案、图片连线题映射、数量不符与字母越界转随机兜底、
随机兜底不顶替已有答案、重复运行不顶替已写入行、回读不一致不误报完成、
形态不符只告警、题型码回退。

**反向验证**（两项）：
1. 脏态下仅写属性必须不改变提交值（直接复现修复前缺陷）；
2. 注入「仅属性写入」旧实现后，两种 jQuery 形态下都不得完成连线题、不得把答案写进提交值。

回归：`npm test` 全量退出码 0，`pnpm@10.30.3 check`（prettier + eslint + 三个包 tsc）退出码 0，
`node tools/verify-assets.mjs --offline` 通过。

## 5. 用户确认结论（2026-12-16）

发布前用户反馈「测试通过」。用户未逐项说明验证范围，本节只记录该结论，不替用户补充未确认的细节。

采集背景：缺陷与 DOM 结构通过应用内浏览器只读采集确认；写入失效通过真机 HTML +
页面同源脚本离线复现确认（采集过程未触发页面提交）。

### 仍未验证

- **页面 jQuery 具体版本未确认**：下载到的文件头标注 v3.6.0、内部版本串为 1.9.0，且加载了
  jquery-migrate 1.4.1。两种形态（`attr('value')` 读当前值 / 读属性）均已覆盖并测试，结论不受影响。
- **整卷（作业/考试）路径的连线题 DOM 未采集**：该路径仍是旧结构选择器（`.line_answer_ct .selectBox`），
  本次未改动。
- **用户显式选中首项的行无法与默认态区分**，随机兜底会覆盖该行（已在代码注释标注为已知边界）。
- 用户未留存提交值与完成率的原始记录。

## 6. 已知边界

- 随机兜底不受「随机选择」开关约束：连线题留空会让任务点无法完成、章节被判「无任务」而跳过，
  与听力/阅读题组的取舍一致。正确率无法保证。
- 连线题不注册单题重做入口（`cx-question-retry` 只支持单选/多选/判断/填空四类）。
- 未新增 AI 连线题契约：AI 仍按 `unknown` 通用契约，题干已含第一组/第二组内容，
  答案解析容错在 cx 侧完成。`tests/ai-question-type.test.ts` 现有「`line` 不得被重分类」断言保持不变。