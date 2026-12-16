import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { $qs, $qsa } from 'easy-us';
import { readCXQuestionTypeCode } from '../packages/scripts/src/utils/cx-question-type';
import * as sourceCore from '../packages/core/src';
import { extractTextWithImages } from '../packages/scripts/src/utils/work';
import { matchBankSelections } from '../packages/scripts/src/utils/bank-fallback';

/**
 * 听力题（answertype=19）离线验证。
 *
 * 真实页面结构取自 2026-12-15 抓取的超星章节测验 HTML：
 * 题组标题只有作答指令，各子题位于 .readComprehensionQues > .readCompreHensionItem，
 * 选项为 ul.readingItem* > li(onclick=addChoice) > span.num_option[data]，且不含 span.saveSingleSelect。
 */

const LISTENING_FIXTURE = `
<div class="singleQuesId" id="question1" data="1">
  <div class="TiMu newTiMu" data="19">
    <div class="Zy_TItle clearfix">
      <i class="fl">1</i>
      <div class="clearfix font-cxsecret fontLabel">
        <span class="newZy_TItle">【听力题】</span>
        <p><span>Listen to the dialogues twice and choose the best answer to each question.</span></p>
      </div>
    </div>
    <div class="clearfix">
      <div class="readComprehensionQues" data="1">
        <div class="readcomprehension_content">
          ${[
						['Why was Tom absent?', ['Because he was ill.', 'Because he missed the bus.']],
						['What did the woman do?', ['She is playing a game.', 'She is answering a question.']]
					]
						.map(
							([stem, options], index) => `
          <div class="readCompreHensionItem">
            <div class="clear">
              <i class="index">(${index + 1}) [单选题]</i>
              <div class="clearfix"><p><span>${stem}</span></p></div>
            </div>
            <input type="hidden" id="answer1item${index}" name="answer1item${index}" value="" data="1" />
            <ul class="Cy_ulTop choice Zy_ulTop readingItem1" itemId="item${index}" data="1item${index}" qtype="0">
              ${(options as string[])
								.map(
									(option, optionIndex) => `
              <li onclick="addChoice(this);" qid="1item${index}" qtype="19" questionId="1">
                <label class="fl before"><span data="${String.fromCharCode(
									65 + optionIndex
								)}" class="num_option choice1item${index}">${String.fromCharCode(65 + optionIndex)}</span></label>
                <a href="javascript:void(0);" class="fl after"><p><span>${option}</span></p></a>
              </li>`
								)
								.join('')}
            </ul>
          </div>`
						)
						.join('')}
        </div>
      </div>
    </div>
    <input type="hidden" id="answertype1" name="answertype1" data="1" value="19" />
  </div>
</div>`;

/**
 * 真实页面行为：点击 li 切换选中，并把字母写入隐藏答案框。
 * 单选子题（ul qtype=0）点击即清空同题其他选项；多选子题（ul qtype=1）只切换自身。
 */
function installPageAddChoice(root: HTMLElement) {
	(root.ownerDocument.defaultView as any).addChoice = (li: HTMLElement) => {
		const qid = li.getAttribute('qid')!;
		const marker = li.querySelector<HTMLElement>('.num_option')!;
		const siblings = Array.from(root.querySelectorAll<HTMLElement>(`li[qid="${qid}"] .num_option`));
		const multiple = li.closest('ul')?.getAttribute('qtype') === '1';
		if (marker.classList.contains('check_answer')) {
			marker.classList.remove('check_answer');
		} else {
			if (!multiple) siblings.forEach((el) => el.classList.remove('check_answer'));
			marker.classList.add('check_answer');
		}
		const answerInput = root.querySelector<HTMLInputElement>(`#answer${qid}`)!;
		answerInput.value = siblings
			.filter((el) => el.classList.contains('check_answer'))
			.map((el) => el.getAttribute('data'))
			.join('');
	};
	root.addEventListener('click', (event) => {
		const li = (event.target as HTMLElement).closest?.('li[qid]') as HTMLElement | null;
		if (li && root.contains(li)) (root.ownerDocument.defaultView as any).addChoice(li);
	});
}

/** 提取 cx.ts 模块级听力题实现，供测试直接执行真实源码。 */
const capturedLogs: string[] = [];

/** 子题级搜题替身：记录每个子题的请求，按题干返回预设结果（键为子题题干） */
const subSearchRequests: { title: string; type: string; optionCount: number; hasSignal: boolean }[] = [];
const subAnswerByStem: Record<string, { answers?: string[]; error?: string }> = {};

function resetSubSearch() {
	subSearchRequests.length = 0;
	for (const key of Object.keys(subAnswerByStem)) delete subAnswerByStem[key];
}

function loadListeningHelpers() {
	const filename = path.resolve(__dirname, '../packages/scripts/src/projects/cx.ts');
	const source = fs.readFileSync(filename, 'utf8');
	const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
	const wanted = [
		'getQuestionType',
		'getGroupItemStem',
		'collectGroupSubQuestionStems',
		'buildGroupOptionsText',
		'getGroupItemOptions',
		'getGroupItemTextFields',
		'isGroupItemTextFilled',
		'isGroupJudgementItem',
		'getGroupJudgementChoice',
		'getGroupOptionLetters',
		'groupSubItemMark',
		'parseGroupSubItemMark',
		'groupHandle',
		'searchGroupSubAnswers'
	];
	const declarations = ast.statements
		.filter(
			(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && wanted.includes(node.name?.text || '')
		)
		.map((node) => node.getText(ast));
	assert.equal(declarations.length, wanted.length, '所有听力题实现必须保留为顶层函数');

	/** 题组类型显示名常量，groupHandle 的日志文案依赖它 */
	const kindLabels = ast.statements
		.filter(
			(node): node is ts.VariableStatement =>
				ts.isVariableStatement(node) &&
				!!node.declarationList.declarations.some((d) =>
					['GROUP_KIND_LABELS', 'GROUP_KIND_MARKS'].includes(d.name.getText(ast))
				)
		)
		.map((node) => node.getText(ast));
	assert.equal(kindLabels.length, 2, '题组类型显示名与子题标记名常量必须存在');
	const compiled = ts.transpileModule(
		kindLabels.join('\n') +
			'\n' +
			declarations.join('\n') +
			'\nglobalThis.__listening = { getQuestionType, getGroupItemStem, collectGroupSubQuestionStems, buildGroupOptionsText, getGroupItemOptions, getGroupOptionLetters, groupSubItemMark, parseGroupSubItemMark, groupHandle, searchGroupSubAnswers };',
		{
			compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None }
		}
	).outputText;
	const context: any = {
		$,
		$qs,
		$qsa,
		extractTextWithImages,
		splitAnswer: sourceCore.splitAnswer,
		resolveJudgement: sourceCore.resolveJudgement,
		console,
		/** 随机兜底会写日志面板，测试中用收集器代替 */
		$console: { log: (...args: any[]) => capturedLogs.push(args.join(' ')) },
		/** 子题级搜题依赖：全部用替身，避免真实网络与图片转换 */
		buildAnswererEnv: async (params: any) => ({
			env: { type: params.type, title: params.title, options: params.options },
			imageUrls: []
		}),
		defaultAnswerWrapperHandler: async (_wrappers: any[], env: any, options: any) => {
			subSearchRequests.push({
				title: env.title,
				type: env.type,
				optionCount: env.option_count,
				hasSignal: !!options?.signal
			});
			/** 与 searchAIAnswer 一致：每次付费请求前先过任务闸门 */
			await env.beforeRequest?.();
			const plan = subAnswerByStem[env.title];
			if (!plan) return [{ name: 'AI · test', results: [], error: 'AI 无法确定答案，本题未填写' }];
			if (plan.error) return [{ name: 'AI · test', results: [], error: plan.error }];
			const answers = plan.answers || [];
			return [
				{
					name: 'AI · test',
					results: [
						{ question: env.title, answer: answers.join('#'), extra_data: { ai: true, ai_native: true, answers } }
					]
				}
			];
		},
		AnswerWrapperHandlerConfig: { timeout_seconds: 60 },
		CommonProject: { scripts: { settings: { cfg: { imageOptimize: false } } } }
	};
	context.globalThis = context;
	require('node:vm').runInNewContext(compiled, context);
	return context.__listening as {
		getQuestionType: (val: number) => string | undefined;
		getGroupItemStem: (item: HTMLElement | undefined, images: string[]) => string;
		collectGroupSubQuestionStems: (root: HTMLElement, images: string[]) => string;
		buildGroupOptionsText: (items: HTMLElement[], images: string[]) => string;
		getGroupItemOptions: (item?: HTMLElement) => {
			list?: HTMLElement;
			qtype: string;
			options: Map<string, HTMLElement>;
		};
		getGroupOptionLetters: (answer: string) => string[];
		groupSubItemMark: (index: number, kind?: string) => string;
		parseGroupSubItemMark: (name: string, kind?: string) => number;
		groupHandle: (
			infos: any[],
			items: HTMLElement[],
			separators?: string[],
			kind?: string
		) => Promise<{ finish: boolean }>;
		listeningSubItemMark: (index: number) => string;
		parseListeningSubItemMark: (name: string) => number;
		searchGroupSubAnswers: (
			items: HTMLElement[],
			ctx: any,
			wrappers: any[],
			kind?: string,
			passage?: { text: string; images: string[] }
		) => Promise<any[]>;
		searchListeningSubAnswers: (items: HTMLElement[], ctx: any, wrappers: any[]) => Promise<any[]>;
		listeningHandle: (infos: any[], items: HTMLElement[], separators?: string[]) => Promise<{ finish: boolean }>;
	};
}

/**
 * 提取章节答题器（JobRunner.chapter）真实的 work 回调，连同它依赖的模块级函数一起执行，
 * 验证题型码 19 确实被路由到听力题分支，而不是停在「无法识别题型」。
 */
function loadChapterWorkCallback() {
	const filename = path.resolve(__dirname, '../packages/scripts/src/projects/cx.ts');
	const source = fs.readFileSync(filename, 'utf8');
	const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);

	const workCallbacks: string[] = [];
	const visit = (node: ts.Node) => {
		if (ts.isNewExpression(node) && node.expression.getText(ast) === 'OCSWorker') {
			const options = node.arguments?.[0];
			assert.ok(options && ts.isObjectLiteralExpression(options), 'CX worker options must remain inspectable');
			const work = options.properties.find(
				(property) => ts.isPropertyAssignment(property) && property.name.getText(ast) === 'work'
			);
			assert.ok(work && ts.isPropertyAssignment(work), 'CX worker must provide its actual work callback');
			workCallbacks.push(work.initializer.getText(ast));
		}
		ts.forEachChild(node, visit);
	};
	visit(ast);
	assert.equal(workCallbacks.length, 3, '章节答题器必须是第三个 OCSWorker');
	const chapterWork = workCallbacks[2];
	assert.match(chapterWork, /groupHandle/, '章节答题器必须保留题组分支（听力题/阅读理解）');

	const deps = [
		'getQuestionType',
		'getCXSharedOption',
		'getGroupItemStem',
		'getGroupItemOptions',
		'getGroupItemTextFields',
		'isGroupItemTextFilled',
		'isGroupJudgementItem',
		'getGroupJudgementChoice',
		'getGroupOptionLetters',
		'groupSubItemMark',
		'parseGroupSubItemMark',
		'groupHandle',
		'collectGroupSubQuestionStems',
		'buildGroupOptionsText'
	];
	const declarations = ast.statements
		.filter(
			(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && deps.includes(node.name?.text || '')
		)
		.map((node) => node.getText(ast));
	assert.equal(declarations.length, deps.length, '章节回调依赖的模块级函数必须全部存在');

	/** 题组类型显示名常量，groupHandle 的日志文案依赖它 */
	const kindLabels = ast.statements
		.filter(
			(node): node is ts.VariableStatement =>
				ts.isVariableStatement(node) &&
				!!node.declarationList.declarations.some((d) =>
					['GROUP_KIND_LABELS', 'GROUP_KIND_MARKS'].includes(d.name.getText(ast))
				)
		)
		.map((node) => node.getText(ast));
	assert.equal(kindLabels.length, 2, '题组类型显示名与子题标记名常量必须存在');

	const compiled = ts.transpileModule(
		kindLabels.join('\n') +
			'\n' +
			declarations.join('\n') +
			'\nconst __work = ' +
			chapterWork +
			';\nglobalThis.__chapterWork = __work;',
		{ compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }
	).outputText;
	const context: any = {
		$,
		$qs,
		$qsa,
		console,
		extractTextWithImages,
		matchBankSelections,
		readCXQuestionTypeCode,
		splitAnswer: sourceCore.splitAnswer,
		resolveJudgement: sourceCore.resolveJudgement,
		getOrderByChar: sourceCore.getOrderByChar,
		createDefaultQuestionResolver: sourceCore.createDefaultQuestionResolver
	};
	context.globalThis = context;
	require('node:vm').runInNewContext(compiled, context);
	return context.__chapterWork as (ctx: any) => Promise<{ finish: boolean }>;
}

const $ = sourceCore.$;
const helpers = loadListeningHelpers();
let checks = 0;

async function test(name: string, run: () => void | Promise<void>) {
	await run();
	checks++;
	console.log('PASS ' + name);
}

/** 子题级搜题上下文：与真实 worker 一致地提供取消信号、暂停闸门与进度上报 */
function makeSubCtx() {
	return {
		searchSignal: new AbortController().signal,
		waitUntilActive: async () => {},
		isClosed: () => false,
		onSearchProgress: async () => {}
	} as any;
}

/** 普通模式模型包装：只有 wrapper.ai 会被子题级搜题使用 */
const AI_WRAPPER = {
	name: 'AI · test',
	url: '',
	ai: { endpoint: 'https://example.com/v1', model: 'test', vision: false }
};

function mountFixture() {
	const host = document.createElement('section');
	host.innerHTML = LISTENING_FIXTURE;
	document.body.append(host);
	installPageAddChoice(host);
	const root = host.querySelector<HTMLElement>('.TiMu')!;
	return {
		host,
		root,
		items: Array.from(root.querySelectorAll<HTMLElement>('.readCompreHensionItem')),
		answers: () =>
			Array.from(root.querySelectorAll<HTMLInputElement>('input[id^="answer"]:not([id^="answertype"])')).map(
				(input) => input.value
			)
	};
}

async function main() {
	const originalSleep = sourceCore.$.sleep;
	sourceCore.$.sleep = async () => {};

	try {
		await test('章节答题器把题型码 19 路由到听力题分支并真实写入答案', async () => {
			const { root, answers } = mountFixture();
			const chapterWork = loadChapterWorkCallback();
			const typeInput = root.querySelector<HTMLInputElement>('input[id^="answertype"]')!;
			const result = await chapterWork({
				root,
				type: 'listening',
				answerSeparators: ['===', '#', '---', '###', '|', ';', '；'],
				elements: {
					type: [typeInput],
					options: Array.from(root.querySelectorAll<HTMLElement>('ul li .after')),
					listeningItems: Array.from(root.querySelectorAll<HTMLElement>('.readCompreHensionItem'))
				},
				searchInfos: [{ name: 'bank', results: [{ question: 'q', answer: 'B#A' }] }]
			});
			assert.equal(result.finish, true, '章节答题器必须完成听力题，而不是返回无法识别题型');
			assert.deepEqual(answers(), ['B', 'A']);
		});

		await test('题型码 19 映射为 listening，其余题型映射保持不变', () => {
			assert.equal(helpers.getQuestionType(19), 'listening');
			assert.equal(helpers.getQuestionType(0), 'single');
			assert.equal(helpers.getQuestionType(1), 'multiple');
			assert.equal(helpers.getQuestionType(3), 'judgement');
			assert.equal(helpers.getQuestionType(11), 'line');
			assert.equal(helpers.getQuestionType(14), 'fill');
			assert.equal(helpers.getQuestionType(15), 'reader');
			assert.equal(helpers.getQuestionType(20), 'common_options');
			assert.equal(helpers.getQuestionType(17), undefined);
		});

		await test('子题题干被拼入标题，题组标题只有指令时不再是唯一内容', () => {
			const { root } = mountFixture();
			const images: string[] = [];
			const stems = helpers.collectGroupSubQuestionStems(root, images);
			assert.match(stems, /\(1\) Why was Tom absent\?/);
			assert.match(stems, /\(2\) What did the woman do\?/);
		});

		await test('选项文本按小题分组输出，字母与真实选项一致', () => {
			const { root } = mountFixture();
			const images: string[] = [];
			const text = helpers.buildGroupOptionsText(
				Array.from(root.querySelectorAll<HTMLElement>('.readCompreHensionItem')),
				images
			);
			assert.match(text, /\(1\)\nA\. Because he was ill\./);
			assert.match(text, /\(2\)\nA\. She is playing a game\.\nB\. She is answering a question\./);
		});

		await test('答案字母解析兼容小写、全角与多选合并', () => {
			/** 辅助函数运行在独立 vm 上下文，数组原型不同，改用 JSON 比较 */
			const letters = (answer: string) => JSON.stringify(helpers.getGroupOptionLetters(answer));
			assert.equal(letters('b'), JSON.stringify(['B']));
			assert.equal(letters('ＡＣ'), JSON.stringify(['A', 'C']));
			assert.equal(letters('ac'), JSON.stringify(['A', 'C']));
			assert.equal(letters('因为生病'), JSON.stringify([]));
		});

		await test('AI 原生答案按子题顺序填入，隐藏答案框真实写入', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.groupHandle(
				[
					{
						name: 'ai',
						results: [{ question: 'q', answer: 'B#A', extra_data: { ai: true, ai_native: true, answers: ['B', 'A'] } }]
					}
				],
				items,
				['===', '#', '---', '###', '|', ';', '；']
			);
			assert.equal(result.finish, true);
			assert.deepEqual(answers(), ['B', 'A']);
		});

		await test('题库单条答案按分隔符拆分后填入', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.groupHandle(
				[{ name: 'bank', results: [{ question: 'q', answer: 'A###B' }] }],
				items,
				['===', '#', '---', '###', '|', ';', '；']
			);
			assert.equal(result.finish, true);
			assert.deepEqual(answers(), ['A', 'B']);
		});

		await test('题库多条结果逐条对应子题', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.groupHandle(
				[
					{
						name: 'bank',
						results: [
							{ question: 'q1', answer: 'B' },
							{ question: 'q2', answer: 'B' }
						]
					}
				],
				items,
				['===', '#']
			);
			assert.equal(result.finish, true);
			assert.deepEqual(answers(), ['B', 'B']);
		});

		await test('AI 把各子题答案合并成一个纯字母串时按子题顺序拆分填入', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.groupHandle(
				[
					{
						name: 'ai',
						results: [{ question: 'q', answer: 'BA', extra_data: { ai: true, ai_native: true, answers: ['BA'] } }]
					}
				],
				items,
				['#']
			);
			assert.equal(result.finish, true);
			assert.deepEqual(answers(), ['B', 'A']);
		});

		await test('合并字母串与子题数量不一致时改走随机作答', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.groupHandle([{ name: 'bank', results: [{ question: 'q', answer: 'BAA' }] }], items, [
				'#'
			]);
			assert.equal(result.finish, true, '答案无法匹配时随机兜底接管并计入完成');
			assert.deepEqual(
				answers().filter((a) => !a),
				[],
				'每个子题都必须被随机填写'
			);
		});

		await test('合并字母串在子题中无对应选项时改走随机作答', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.groupHandle([{ name: 'bank', results: [{ question: 'q', answer: 'AZ' }] }], items, [
				'#'
			]);
			assert.equal(result.finish, true, '答案无法匹配时随机兜底接管并计入完成');
			assert.deepEqual(
				answers().filter((a) => !a),
				[],
				'每个子题都必须被随机填写'
			);
		});

		await test('无答案时随机填写并计入完成', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.groupHandle(
				[{ name: 'ai', results: [], error: 'AI 无法确定答案，本题未填写' }],
				items,
				['#']
			);
			assert.equal(result.finish, true, '随机填写后必须计入完成，否则完成率为 0 仍会被跳过');
			assert.deepEqual(
				answers().filter((a) => !a),
				[],
				'每个子题答案框都必须有值'
			);
			assert.ok(
				capturedLogs.some((line) => line.includes('随机作答')),
				'随机兜底必须在日志面板留痕'
			);
		});

		await test('随机结果落在该子题真实选项内', async () => {
			const { items, answers } = mountFixture();
			const allowed = items.map((item) => {
				const { options } = helpers.getGroupItemOptions(item);
				return [...options.keys()].sort();
			});
			for (let round = 0; round < 12; round++) {
				const fresh = mountFixture();
				const result = await helpers.groupHandle([{ name: 'ai', results: [] }], fresh.items, ['#']);
				assert.equal(result.finish, true);
				fresh.answers().forEach((value, index) => {
					assert.ok(allowed[index].includes(value), `子题 ${index + 1} 随机答案 ${value} 必须是该子题存在的选项`);
				});
				fresh.host.remove();
			}
		});

		await test('有答案时优先用答案，不走随机', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.groupHandle([{ name: 'bank', results: [{ question: 'q', answer: 'A#B' }] }], items, [
				'#'
			]);
			assert.equal(result.finish, true);
			assert.deepEqual(answers(), ['A', 'B'], '答案匹配成功时不得被随机覆盖');
		});

		await test('随机兜底重复运行不取消已选选项', async () => {
			const { items, answers } = mountFixture();
			const infos = [{ name: 'ai', results: [] }];
			assert.equal((await helpers.groupHandle(infos, items, ['#'])).finish, true);
			const first = answers();
			assert.equal((await helpers.groupHandle(infos, items, ['#'])).finish, true);
			assert.deepEqual(answers(), first, 'addChoice 为切换语义，已选项不得被再次点击取消');
		});

		await test('非选项型子题不随机填写', async () => {
			const { items } = mountFixture();
			items[1].querySelector('ul')!.setAttribute('qtype', '2');
			const result = await helpers.groupHandle([{ name: 'ai', results: [] }], items, ['#']);
			assert.equal(result.finish, false, '含非选项型子题时不得随机填写，也不得误报完成');
		});

		await test('答案数量与子题数量不符时改走随机作答', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.groupHandle([{ name: 'bank', results: [{ question: 'q', answer: 'A' }] }], items, [
				'#'
			]);
			assert.equal(result.finish, true, '答案无法匹配时随机兜底接管并计入完成');
			assert.deepEqual(
				answers().filter((a) => !a),
				[],
				'每个子题都必须被随机填写'
			);
		});

		await test('答案字母在子题中不存在时改走随机作答', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.groupHandle([{ name: 'bank', results: [{ question: 'q', answer: 'A#D' }] }], items, [
				'#'
			]);
			assert.equal(result.finish, true, '答案无法匹配时随机兜底接管并计入完成');
			assert.deepEqual(
				answers().filter((a) => !a),
				[],
				'每个子题都必须被随机填写'
			);
		});

		await test('答案非纯字母时改走随机作答', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.groupHandle(
				[{ name: 'bank', results: [{ question: 'q', answer: 'Because he was ill.#She is playing a game.' }] }],
				items,
				['#']
			);
			assert.equal(result.finish, true, '答案无法匹配时随机兜底接管并计入完成');
			assert.deepEqual(
				answers().filter((a) => !a),
				[],
				'每个子题都必须被随机填写'
			);
		});

		await test('重复运行不会取消已选中的选项', async () => {
			const { items, answers } = mountFixture();
			const infos = [{ name: 'bank', results: [{ question: 'q', answer: 'A#B' }] }];
			assert.equal((await helpers.groupHandle(infos, items, ['#'])).finish, true);
			assert.equal((await helpers.groupHandle(infos, items, ['#'])).finish, true);
			assert.deepEqual(answers(), ['A', 'B']);
		});

		await test('非选项型子题（填空/判断等）不填写，保持未作答', async () => {
			const { host, items } = mountFixture();
			items[1].querySelector('ul')!.setAttribute('qtype', '2');
			const result = await helpers.groupHandle([{ name: 'bank', results: [{ question: 'q', answer: 'A#B' }] }], items, [
				'#'
			]);
			assert.equal(result.finish, false);
			host.remove();
		});

		await test('判断题子题（qtype=3）在听力题中仍整组失败，v1.0.1 行为不变', async () => {
			const { host, items } = mountFixture();
			items[1].querySelector('ul')!.setAttribute('qtype', '3');
			const result = await helpers.groupHandle([{ name: 'bank', results: [{ question: 'q', answer: 'A#B' }] }], items, [
				'#'
			]);
			assert.equal(result.finish, false, '听力题不因判断题子题扩大作答范围');
			host.remove();
		});

		await test('缺少选项组的子题不填写', async () => {
			const { items } = mountFixture();
			items[0].querySelector('ul')!.remove();
			const result = await helpers.groupHandle([{ name: 'bank', results: [{ question: 'q', answer: 'A#B' }] }], items, [
				'#'
			]);
			assert.equal(result.finish, false);
		});

		await test('子题级标记按序号往返解析，非子题级结果返回 -1', () => {
			assert.equal(helpers.groupSubItemMark(0), '（听力子题 1）');
			assert.equal(helpers.parseGroupSubItemMark('AI · test（听力子题 3）'), 2);
			assert.equal(helpers.parseGroupSubItemMark('bank'), -1);
			assert.equal(helpers.parseGroupSubItemMark('（听力子题 1）多余后缀'), -1);
		});

		await test('子题级答案按子题序号填入，未给出答案的子题走随机', async () => {
			const { items, answers } = mountFixture();
			resetSubSearch();
			subAnswerByStem['Why was Tom absent?'] = { answers: ['B'] };
			const subInfos = await helpers.searchGroupSubAnswers(items, makeSubCtx(), [AI_WRAPPER]);
			assert.equal(subInfos.length, 2, '两个子题各返回一条子题级结果');
			assert.equal(subInfos[0].name, 'AI · test（听力子题 1）');
			assert.equal(subInfos[1].name, 'AI · test（听力子题 2）');

			const result = await helpers.groupHandle(subInfos, items, ['#']);
			assert.equal(result.finish, true);
			assert.equal(answers()[0], 'B', '子题 1 必须用子题级 AI 答案');
			assert.ok(['A', 'B'].includes(answers()[1]), '子题 2 无答案时随机填写');
			assert.deepEqual(
				subSearchRequests.map((request) => request.title),
				['Why was Tom absent?', 'What did the woman do?'],
				'每个子题按自身题干单独请求'
			);
			assert.ok(
				subSearchRequests.every((request) => request.type === 'single' && request.optionCount === 2),
				'子题级请求必须映射为普通题型并带上真实选项数'
			);
			assert.ok(
				subSearchRequests.every((request) => request.hasSignal),
				'子题级请求必须携带搜题取消信号'
			);
		});

		await test('部分匹配：已答对的子题不被随机兜底顶替', async () => {
			/** 多轮随机：子题 1 已选 B、只有子题 2 缺答案，B 必须始终不被顶替 */
			for (let round = 0; round < 20; round++) {
				const { host, items, answers } = mountFixture();
				items[0].querySelectorAll<HTMLElement>('li')[1].click();
				assert.equal(answers()[0], 'B', '前置条件：子题 1 已答 B');
				const result = await helpers.groupHandle([{ name: 'ai', results: [] }], items, ['#']);
				assert.equal(result.finish, true);
				assert.equal(answers()[0], 'B', `第 ${round + 1} 轮：已答对的子题 1 不得被随机顶替`);
				assert.ok(answers()[1], '缺答案的子题 2 必须被随机填写');
				host.remove();
			}
		});

		await test('组级答案命中子题 1 后，子题级答案只补未答子题', async () => {
			const { items, answers } = mountFixture();
			/** 预选子题 1 的 B，模拟组级已答对 */
			items[0].querySelectorAll<HTMLElement>('li')[1].click();
			assert.equal(answers()[0], 'B');
			const subInfos = [
				{
					name: 'AI · test（听力子题 1）',
					results: [{ question: 'q', answer: 'A', extra_data: { ai: true, ai_native: true, answers: ['A'] } }]
				},
				{
					name: 'AI · test（听力子题 2）',
					results: [{ question: 'q', answer: 'B', extra_data: { ai: true, ai_native: true, answers: ['B'] } }]
				}
			];
			const result = await helpers.groupHandle(subInfos, items, ['#']);
			assert.equal(result.finish, true);
			assert.equal(answers()[0], 'B', '已有答案的子题不得被子题级答案覆盖');
			assert.equal(answers()[1], 'B', '未答子题必须用子题级答案');
		});

		await test('组级整组命中时优先用组级答案，不被子题级覆盖', async () => {
			const { items, answers } = mountFixture();
			const subInfos = [
				{
					name: 'AI · test（听力子题 1）',
					results: [{ question: 'q', answer: 'A', extra_data: { ai: true, ai_native: true, answers: ['A'] } }]
				},
				{
					name: 'AI · test（听力子题 2）',
					results: [{ question: 'q', answer: 'A', extra_data: { ai: true, ai_native: true, answers: ['A'] } }]
				}
			];
			const result = await helpers.groupHandle(
				[{ name: 'bank', results: [{ question: 'q', answer: 'B#B' }] }, ...subInfos],
				items,
				['#']
			);
			assert.equal(result.finish, true);
			assert.deepEqual(answers(), ['B', 'B'], '组级整组命中优先');
		});

		await test('纯音频子题不发 AI 请求', async () => {
			const { items } = mountFixture();
			resetSubSearch();
			/** 清空子题 1 的题干，模拟纯音频题 */
			items[0].querySelector<HTMLElement>('.clear > .clearfix')!.textContent = '';
			const subInfos = await helpers.searchGroupSubAnswers(items, makeSubCtx(), [AI_WRAPPER]);
			assert.deepEqual(
				subSearchRequests.map((request) => request.title),
				['What did the woman do?'],
				'题干为空的子题不得发请求'
			);
			assert.equal(subInfos.length, 1, '只有可读题干的子题返回结果');
		});

		await test('子题级答案字母不在该子题选项内时走随机，且不影响其他子题', async () => {
			const { items, answers } = mountFixture();
			const subInfos = [
				{
					name: 'AI · test（听力子题 1）',
					results: [{ question: 'q', answer: 'D', extra_data: { ai: true, ai_native: true, answers: ['D'] } }]
				},
				{
					name: 'AI · test（听力子题 2）',
					results: [{ question: 'q', answer: 'B', extra_data: { ai: true, ai_native: true, answers: ['B'] } }]
				}
			];
			const result = await helpers.groupHandle(subInfos, items, ['#']);
			assert.equal(result.finish, true);
			assert.ok(['A', 'B'].includes(answers()[0]), '越界字母的子题走随机');
			assert.equal(answers()[1], 'B', '其他子题不受影响');
		});

		await test('单选子题不接受多个字母的子题级答案', async () => {
			const { items, answers } = mountFixture();
			const subInfos = [
				{
					name: 'AI · test（听力子题 1）',
					results: [{ question: 'q', answer: 'AB', extra_data: { ai: true, ai_native: true, answers: ['AB'] } }]
				}
			];
			const result = await helpers.groupHandle(subInfos, items, ['#']);
			assert.equal(result.finish, true);
			assert.equal(answers()[0].length, 1, '单选子题必须只有一个选中项');
		});

		await test('没有普通模式模型时跳过子题级搜题', async () => {
			const { items } = mountFixture();
			resetSubSearch();
			const ensembleOnly = [{ name: '多模型联合答题', aiEnsemble: { models: [{}, {}] } }];
			/** 辅助函数运行在独立 vm 上下文，数组原型不同，改用长度断言 */
			assert.equal((await helpers.searchGroupSubAnswers(items, makeSubCtx(), ensembleOnly)).length, 0);
			assert.equal((await helpers.searchGroupSubAnswers(items, makeSubCtx(), [])).length, 0);
			assert.equal(subSearchRequests.length, 0, '高级模式或无模型时不得发子题级请求');
		});

		await test('搜题已取消时子题级搜题直接返回，不发请求', async () => {
			const { items } = mountFixture();
			resetSubSearch();
			const controller = new AbortController();
			controller.abort();
			const ctx = makeSubCtx();
			ctx.searchSignal = controller.signal;
			assert.equal((await helpers.searchGroupSubAnswers(items, ctx, [AI_WRAPPER])).length, 0);
			assert.equal(subSearchRequests.length, 0);
		});

		await test('任务已关闭时子题级请求不发出', async () => {
			const { items } = mountFixture();
			resetSubSearch();
			const ctx = makeSubCtx();
			ctx.isClosed = () => true;
			const subInfos = await helpers.searchGroupSubAnswers(items, ctx, [AI_WRAPPER]);
			assert.equal(subInfos.length, 2, '关闭的任务仍返回带错误的结果，不阻塞 worker');
			assert.ok(
				subInfos.every((info) => info.results.length === 0 && info.error),
				'关闭时不得留下可用答案'
			);
		});

		await test('子题级搜题逐条上报进度', async () => {
			const { items } = mountFixture();
			resetSubSearch();
			const reported: string[] = [];
			const ctx = makeSubCtx();
			ctx.onSearchProgress = async (infos: any[]) => {
				reported.push(...infos.map((info) => info.name));
			};
			await helpers.searchGroupSubAnswers(items, ctx, [AI_WRAPPER]);
			assert.deepEqual(reported, ['AI · test（听力子题 1）', 'AI · test（听力子题 2）'], '面板能看到逐子题进度');
		});

		await test('多选子题接受合并字母串的子题级答案', async () => {
			const { items, answers } = mountFixture();
			items[1].querySelector('ul')!.setAttribute('qtype', '1');
			const subInfos = [
				{
					name: 'AI · test（听力子题 2）',
					results: [{ question: 'q', answer: 'AB', extra_data: { ai: true, ai_native: true, answers: ['AB'] } }]
				}
			];
			const result = await helpers.groupHandle(subInfos, items, ['#']);
			assert.equal(result.finish, true);
			assert.equal(answers()[1], 'AB', '多选子题按合并字母串选中全部选项');
		});

		console.log(`CX listening: ${checks} scenarios passed.`);
	} finally {
		sourceCore.$.sleep = originalSleep;
		document.body.innerHTML = '';
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
