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
 * 阅读理解（answertype=15）离线验证。
 *
 * ⚠️ 重要：本文件的 DOM 结构依据听力题（题型码 19）的真实样本与上游 ocsjs 的章节
 * reader 分支推断构造，尚未经过超星阅读理解真机页面采集验证。
 * 真机采集后若结构不符，需同时修正本 fixture 与 cx.ts 的 getGroupPassage。
 */

/** 阅读理解 fixture：材料原文位于 .readComprehensionQues 的直接子节点，与子题同级 */
const PASSAGE_HTML =
	'<div class="passage">' +
	'<p><span>Tom was absent from school yesterday because he was ill.</span></p>' +
	'<p><span>He went to the hospital and the doctor told him to rest for two days.</span></p>' +
	'</div>';

function buildSubItem(index: number, stem: string, options: string[]) {
	const letters = options.map((_, i) => String.fromCharCode(65 + i));
	const lis = options
		.map(
			(option, optionIndex) =>
				'<li onclick="addChoice(this);" qid="1item' +
				index +
				'" qtype="15" questionId="1">' +
				'<label class="fl before"><span data="' +
				letters[optionIndex] +
				'" class="num_option choice1item' +
				index +
				'">' +
				letters[optionIndex] +
				'</span></label>' +
				'<a href="javascript:void(0);" class="fl after"><p><span>' +
				option +
				'</span></p></a></li>'
		)
		.join('');

	return (
		'<div class="readCompreHensionItem">' +
		'<input type="hidden" name="readCompreHension-childType" value="0" />' +
		'<div class="clear"><i class="index">(' +
		(index + 1) +
		') [单选题]</i>' +
		'<div class="clearfix"><p><span>' +
		stem +
		'</span></p></div></div>' +
		'<input type="hidden" id="answer1item' +
		index +
		'" name="answer1item' +
		index +
		'" value="" data="1" />' +
		'<ul class="Cy_ulTop choice Zy_ulTop readingItem1" itemId="item' +
		index +
		'" data="1item' +
		index +
		'" qtype="0">' +
		lis +
		'</ul></div>'
	);
}

const READING_FIXTURE =
	'<div class="singleQuesId" id="question1" data="1">' +
	'<div class="TiMu newTiMu" data="15">' +
	'<div class="Zy_TItle clearfix"><i class="fl">1</i>' +
	'<div class="clearfix font-cxsecret fontLabel">' +
	'<span class="newZy_TItle">【阅读理解】</span>' +
	'<p><span>Read the passage and choose the best answer to each question.</span></p>' +
	'</div></div>' +
	'<div class="clearfix"><div class="readComprehensionQues" data="1">' +
	'<style>.readCompreHensionItem .choice{font-size:13px;}</style>' +
	'<div class="readcomprehension_content">' +
	PASSAGE_HTML +
	buildSubItem(0, 'According to the passage, why was Tom absent?', [
		'Because he was ill.',
		'Because he missed the bus.'
	]) +
	buildSubItem(1, 'How long did the doctor ask Tom to rest?', ['For two days.', 'For one week.']) +
	'</div></div></div>' +
	'<input type="hidden" id="answertype1" name="answertype1" data="1" value="15" />' +
	'</div></div>';

/** 与听力题一致的页面点击行为：点击 li 切换选中并写入隐藏答案框 */
function installPageAddChoice(root: HTMLElement) {
	(root.ownerDocument.defaultView as any).addChoice = (li: HTMLElement) => {
		const qid = li.getAttribute('qid')!;
		const marker = li.querySelector<HTMLElement>('.num_option')!;
		const siblings = Array.from(root.querySelectorAll<HTMLElement>('li[qid="' + qid + '"] .num_option'));
		const multiple = li.closest('ul')?.getAttribute('qtype') === '1';
		if (marker.classList.contains('check_answer')) {
			marker.classList.remove('check_answer');
		} else {
			if (!multiple) siblings.forEach((el) => el.classList.remove('check_answer'));
			marker.classList.add('check_answer');
		}
		const answerInput = root.querySelector<HTMLInputElement>('#answer' + qid)!;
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

const capturedLogs: string[] = [];
const subSearchRequests: { title: string; type: string; optionCount: number; hasSignal: boolean }[] = [];
const subAnswerByStem: Record<string, { answers?: string[]; error?: string }> = {};

function resetSubSearch() {
	subSearchRequests.length = 0;
	for (const key of Object.keys(subAnswerByStem)) delete subAnswerByStem[key];
}

function loadReadingHelpers() {
	const filename = path.resolve(__dirname, '../packages/scripts/src/projects/cx.ts');
	const source = fs.readFileSync(filename, 'utf8');
	const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
	const wanted = [
		'getQuestionType',
		'getGroupItemStem',
		'getGroupItemOptions',
		'getGroupOptionLetters',
		'getGroupPassage',
		'groupSubItemMark',
		'parseGroupSubItemMark',
		'searchGroupSubAnswers',
		'groupHandle'
	];
	const declarations = ast.statements
		.filter(
			(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && wanted.includes(node.name?.text || '')
		)
		.map((node) => node.getText(ast));
	assert.equal(declarations.length, wanted.length, '所有题组实现必须保留为顶层函数');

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
			'\nglobalThis.__reading = { getQuestionType, getGroupItemStem, getGroupItemOptions, getGroupOptionLetters, getGroupPassage, groupSubItemMark, parseGroupSubItemMark, searchGroupSubAnswers, groupHandle };',
		{ compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }
	).outputText;
	const context: any = {
		$,
		$qs,
		$qsa,
		extractTextWithImages,
		splitAnswer: sourceCore.splitAnswer,
		console,
		$console: { log: (...args: any[]) => capturedLogs.push(args.join(' ')) },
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
			await env.beforeRequest?.();
			const plan = Object.entries(subAnswerByStem).find(([stem]) => env.title.includes(stem))?.[1];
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
	return context.__reading as {
		getQuestionType: (val: number) => string | undefined;
		getGroupPassage: (root?: HTMLElement) => { text: string; images: string[] };
		groupSubItemMark: (index: number, kind?: string) => string;
		parseGroupSubItemMark: (name: string, kind?: string) => number;
		searchGroupSubAnswers: (
			items: HTMLElement[],
			ctx: any,
			wrappers: any[],
			kind?: string,
			passage?: { text: string; images: string[] }
		) => Promise<any[]>;
		groupHandle: (
			infos: any[],
			items: HTMLElement[],
			separators?: string[],
			kind?: string
		) => Promise<{ finish: boolean }>;
	};
}

/** 提取章节答题器真实的 work 回调，验证题型码 15 被路由到题组分支 */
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
	assert.match(chapterWork, /groupHandle/, '章节答题器必须保留题组分支');

	const deps = [
		'getQuestionType',
		'getCXSharedOption',
		'getGroupItemStem',
		'getGroupItemOptions',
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

	const kindLabels = ast.statements
		.filter(
			(node): node is ts.VariableStatement =>
				ts.isVariableStatement(node) &&
				!!node.declarationList.declarations.some((d) =>
					['GROUP_KIND_LABELS', 'GROUP_KIND_MARKS'].includes(d.name.getText(ast))
				)
		)
		.map((node) => node.getText(ast));
	assert.equal(kindLabels.length, 2, '题组类型常量必须存在');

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
		getOrderByChar: sourceCore.getOrderByChar,
		createDefaultQuestionResolver: sourceCore.createDefaultQuestionResolver
	};
	context.globalThis = context;
	require('node:vm').runInNewContext(compiled, context);
	return context.__chapterWork as (ctx: any) => Promise<{ finish: boolean }>;
}

const $ = sourceCore.$;
const helpers = loadReadingHelpers();
let checks = 0;

async function test(name: string, run: () => void | Promise<void>) {
	await run();
	checks++;
	console.log('PASS ' + name);
}

function makeSubCtx() {
	return {
		searchSignal: new AbortController().signal,
		waitUntilActive: async () => {},
		isClosed: () => false,
		onSearchProgress: async () => {}
	} as any;
}

const AI_WRAPPER = {
	name: 'AI · test',
	url: '',
	ai: { endpoint: 'https://example.com/v1', model: 'test', vision: false }
};

function mountFixture() {
	const host = document.createElement('section');
	host.innerHTML = READING_FIXTURE;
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
		await test('题型码 15 映射为 reader，听力题映射不受影响', () => {
			assert.equal(helpers.getQuestionType(15), 'reader');
			assert.equal(helpers.getQuestionType(19), 'listening');
		});

		await test('章节答题器把题型码 15 路由到题组分支并真实写入答案', async () => {
			const { root, answers } = mountFixture();
			const chapterWork = loadChapterWorkCallback();
			const typeInput = root.querySelector<HTMLInputElement>('input[id^="answertype"]')!;
			const result = await chapterWork({
				root,
				type: 'reader',
				answerSeparators: ['===', '#', '---', '###', '|', ';', '；'],
				elements: {
					type: [typeInput],
					options: Array.from(root.querySelectorAll<HTMLElement>('ul li .after')),
					listeningItems: Array.from(root.querySelectorAll<HTMLElement>('.readCompreHensionItem'))
				},
				searchInfos: [{ name: 'bank', results: [{ question: 'q', answer: 'B#A' }] }]
			});
			assert.equal(result.finish, true, '阅读理解必须走题组分支并完成');
			assert.deepEqual(answers(), ['B', 'A'], '隐藏答案框真实写入组级答案');
		});

		await test('阅读材料提取：只取原文，不含子题题干、选项、作答指令与样式', () => {
			const { root } = mountFixture();
			const passage = helpers.getGroupPassage(root);
			assert.ok(passage.text.includes('Tom was absent from school'), '必须提取到材料原文');
			assert.ok(passage.text.includes('rest for two days'), '材料全文都要提取');
			assert.ok(!passage.text.includes('According to the passage'), '不得混入子题题干');
			assert.ok(!passage.text.includes('Because he was ill.'), '不得混入子题选项');
			assert.ok(!passage.text.includes('Read the passage'), '不得混入作答指令');
			assert.ok(!passage.text.includes('font-size'), '不得混入样式块');
		});

		await test('无材料或 root 缺失时安全返回空', () => {
			const { root } = mountFixture();
			root.querySelector('.passage')?.remove();
			assert.equal(helpers.getGroupPassage(root).text, '');
			const empty = helpers.getGroupPassage(undefined);
			assert.equal(empty.text, '');
			assert.equal(empty.images.length, 0, 'root 缺失时不产生图片');
		});

		await test('子题级 AI 请求携带阅读材料原文与该子题题干', async () => {
			const { root, items } = mountFixture();
			resetSubSearch();
			subAnswerByStem['why was Tom absent'] = { answers: ['A'] };
			subAnswerByStem['How long did the doctor'] = { answers: ['A'] };
			await helpers.searchGroupSubAnswers(items, makeSubCtx(), [AI_WRAPPER], 'reader', helpers.getGroupPassage(root));
			assert.equal(subSearchRequests.length, 2, '每个子题各发一次请求');
			for (const req of subSearchRequests) {
				assert.ok(req.title.includes('Tom was absent from school'), '标题必须带阅读材料');
				assert.equal(req.type, 'single', '子题按普通单选题请求');
			}
			assert.ok(subSearchRequests[0].title.includes('According to the passage'), '标题必须带该子题题干');
			assert.ok(!subSearchRequests[0].title.includes('How long did the doctor'), '不得混入其他子题题干');
		});

		await test('只有材料没有子题题干时仍发请求', async () => {
			const { root, items } = mountFixture();
			resetSubSearch();
			items.forEach((item) => item.querySelector('.clear > .clearfix')?.remove());
			await helpers.searchGroupSubAnswers(items, makeSubCtx(), [AI_WRAPPER], 'reader', helpers.getGroupPassage(root));
			assert.equal(subSearchRequests.length, 2, '阅读理解允许仅凭材料作答');
		});

		await test('材料与题干都为空时不发请求', async () => {
			const { items } = mountFixture();
			resetSubSearch();
			items.forEach((item) => item.querySelector('.clear > .clearfix')?.remove());
			await helpers.searchGroupSubAnswers(items, makeSubCtx(), [AI_WRAPPER], 'reader', { text: '', images: [] });
			assert.equal(subSearchRequests.length, 0, '没有任何内容可问时不发请求');
		});

		await test('阅读子题标记与听力子题标记互不误认', () => {
			const reading = helpers.groupSubItemMark(0, 'reader');
			const listening = helpers.groupSubItemMark(0, 'listening');
			assert.equal(helpers.parseGroupSubItemMark(reading, 'reader'), 0);
			assert.equal(helpers.parseGroupSubItemMark(listening, 'listening'), 0);
			assert.equal(helpers.parseGroupSubItemMark(reading, 'listening'), -1, '阅读标记不得被听力误认');
			assert.equal(helpers.parseGroupSubItemMark(listening, 'reader'), -1, '听力标记不得被阅读误认');
			assert.equal(helpers.parseGroupSubItemMark('AI · test', 'reader'), -1, '非子题级结果返回 -1');
		});

		await test('子题级答案按子题序号填入，未给出答案的子题走随机', async () => {
			const { items, answers } = mountFixture();
			const subInfos = [
				{
					name: 'AI · test（阅读子题 1）',
					results: [{ question: 'q', answer: 'B', extra_data: { ai: true, ai_native: true, answers: ['B'] } }]
				}
			];
			const result = await helpers.groupHandle(subInfos, items, ['#'], 'reader');
			assert.equal(result.finish, true);
			assert.equal(answers()[0], 'B', '子题 1 按子题级答案填入');
			assert.ok(answers()[1], '子题 2 无答案但必须随机补上');
		});

		await test('部分匹配：已答对的子题不被随机兜底顶替（20 轮）', async () => {
			for (let round = 0; round < 20; round++) {
				const { items, answers } = mountFixture();
				const subInfos = [
					{
						name: 'AI · test（阅读子题 1）',
						results: [{ question: 'q', answer: 'B', extra_data: { ai: true, ai_native: true, answers: ['B'] } }]
					}
				];
				const result = await helpers.groupHandle(subInfos, items, ['#'], 'reader');
				assert.equal(result.finish, true);
				assert.equal(answers()[0], 'B', '第 ' + round + ' 轮：已答对的子题不得被随机顶替');
			}
		});

		await test('组级整组命中时优先组级答案，不被子题级覆盖', async () => {
			const { items, answers } = mountFixture();
			const infos = [
				{ name: 'bank', results: [{ question: 'q', answer: 'A#B' }] },
				{
					name: 'AI · test（阅读子题 1）',
					results: [{ question: 'q', answer: 'B', extra_data: { ai: true, ai_native: true, answers: ['B'] } }]
				}
			];
			const result = await helpers.groupHandle(infos, items, ['#'], 'reader');
			assert.equal(result.finish, true);
			assert.deepEqual(answers(), ['A', 'B'], '组级整组命中优先');
		});

		await test('答案字母越界时走随机，且不影响其他子题', async () => {
			const { items, answers } = mountFixture();
			const subInfos = [
				{
					name: 'AI · test（阅读子题 1）',
					results: [{ question: 'q', answer: 'Z', extra_data: { ai: true, ai_native: true, answers: ['Z'] } }]
				}
			];
			const result = await helpers.groupHandle(subInfos, items, ['#'], 'reader');
			assert.equal(result.finish, true);
			assert.ok(answers()[0], '越界子题走随机');
			assert.ok(answers()[1], '其他子题照常随机');
		});

		await test('单选子题不接受多个字母', async () => {
			const { items, answers } = mountFixture();
			const subInfos = [
				{
					name: 'AI · test（阅读子题 1）',
					results: [{ question: 'q', answer: 'AB', extra_data: { ai: true, ai_native: true, answers: ['AB'] } }]
				}
			];
			const result = await helpers.groupHandle(subInfos, items, ['#'], 'reader');
			assert.equal(result.finish, true);
			assert.equal(answers()[0].length, 1, '单选子题只选中一个选项');
		});

		await test('多选子题接受合并字母串', async () => {
			const { items, answers } = mountFixture();
			items[1].querySelector('ul')!.setAttribute('qtype', '1');
			const subInfos = [
				{
					name: 'AI · test（阅读子题 2）',
					results: [{ question: 'q', answer: 'AB', extra_data: { ai: true, ai_native: true, answers: ['AB'] } }]
				}
			];
			const result = await helpers.groupHandle(subInfos, items, ['#'], 'reader');
			assert.equal(result.finish, true);
			assert.equal(answers()[1], 'AB', '多选子题选中全部选项');
		});

		await test('随机兜底日志按题型区分', async () => {
			const { items } = mountFixture();
			capturedLogs.length = 0;
			await helpers.groupHandle([], items, ['#'], 'reader');
			assert.ok(
				capturedLogs.some((line) => line.includes('阅读理解') && line.includes('随机作答')),
				'阅读理解的随机兜底日志必须留痕且标明题型'
			);
		});

		await test('没有普通模式模型时跳过子题级搜题', async () => {
			const { root, items } = mountFixture();
			resetSubSearch();
			await helpers.searchGroupSubAnswers(
				items,
				makeSubCtx(),
				[{ name: 'bank', url: '' }],
				'reader',
				helpers.getGroupPassage(root)
			);
			assert.equal(subSearchRequests.length, 0, '只有题库时不发子题级 AI 请求');
		});

		await test('搜题已取消时子题级搜题不发出请求', async () => {
			const { root, items } = mountFixture();
			resetSubSearch();
			const controller = new AbortController();
			controller.abort();
			await helpers.searchGroupSubAnswers(
				items,
				{ ...makeSubCtx(), searchSignal: controller.signal },
				[AI_WRAPPER],
				'reader',
				helpers.getGroupPassage(root)
			);
			assert.equal(subSearchRequests.length, 0, '取消后不得发请求');
		});

		await test('任务已关闭时子题级答案被闸门拦截，不留下可用答案', async () => {
			const { root, items } = mountFixture();
			resetSubSearch();
			const subInfos = await helpers.searchGroupSubAnswers(
				items,
				{ ...makeSubCtx(), isClosed: () => true },
				[AI_WRAPPER],
				'reader',
				helpers.getGroupPassage(root)
			);
			assert.equal(subInfos.length, 2, '关闭的任务仍返回带错误的结果，不阻塞 worker');
			assert.ok(
				subInfos.every((info) => info.results.length === 0 && info.error),
				'关闭时不得留下可用答案'
			);
		});

		await test('非选项型子题不阻塞整组，其余子题正常作答', async () => {
			const { items, answers } = mountFixture();
			items[0].querySelector('ul')!.setAttribute('qtype', '4');
			const result = await helpers.groupHandle([], items, ['#'], 'reader');
			assert.equal(result.finish, true, '不可作答子题不得让整组失败，否则完成率 0% 会导致章节被跳过');
			assert.equal(answers()[0], '', '非选项型子题保持未作答，不乱填');
			assert.ok(answers()[1], '其余子题照常作答');
		});

		await test('全部子题都不可作答时返回未完成', async () => {
			const { items, answers } = mountFixture();
			items.forEach((item) => item.querySelector('ul')!.setAttribute('qtype', '4'));
			const result = await helpers.groupHandle([], items, ['#'], 'reader');
			assert.equal(result.finish, false, '没有任何可作答子题时不误报完成');
			assert.deepEqual([...answers()], ['', ''], '不填写任何答案');
		});

		await test('组级答案不因不可作答子题而整组失效', async () => {
			const { items, answers } = mountFixture();
			items[0].querySelector('ul')!.setAttribute('qtype', '4');
			const infos = [{ name: 'bank', results: [{ question: 'q', answer: 'A#B' }] }];
			const result = await helpers.groupHandle(infos, items, ['#'], 'reader');
			assert.equal(result.finish, true);
			assert.equal(answers()[0], '', '不可作答子题不填');
			assert.equal(answers()[1], 'B', '可作答子题按组级答案填入');
		});

		await test('缺少选项组的子题不阻塞整组', async () => {
			const { items, answers } = mountFixture();
			items[1].querySelector('ul')!.remove();
			const result = await helpers.groupHandle([], items, ['#'], 'reader');
			assert.equal(result.finish, true, '缺选项组的子题不得让整组失败');
			assert.equal(answers()[1], '', '缺选项组的子题保持未作答');
			assert.ok(answers()[0], '其余子题照常作答');
		});

		await test('重复运行不取消已选中的选项', async () => {
			const { items, answers } = mountFixture();
			const infos = [{ name: 'bank', results: [{ question: 'q', answer: 'B#A' }] }];
			await helpers.groupHandle(infos, items, ['#'], 'reader');
			await helpers.groupHandle(infos, items, ['#'], 'reader');
			assert.deepEqual(answers(), ['B', 'A'], '重复运行不得取消已选选项');
		});

		await test('随机结果落在该子题真实选项内（12 轮）', async () => {
			for (let round = 0; round < 12; round++) {
				const { items, answers } = mountFixture();
				const result = await helpers.groupHandle([], items, ['#'], 'reader');
				assert.equal(result.finish, true);
				for (const value of answers()) {
					assert.ok(['A', 'B'].includes(value), '随机结果必须落在真实选项内，实际 ' + value);
				}
			}
		});

		console.log('CX reading: ' + checks + ' scenarios passed.');
	} finally {
		sourceCore.$.sleep = originalSleep;
		document.body.innerHTML = '';
	}
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
