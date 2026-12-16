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

/** 简答题子题：ul.Zy_ulTk + qtype 4，li 内是 textarea 与 UEditor 富文本 iframe */
function buildEssaySubItem(index: number, stem: string) {
	return (
		'<div class="readCompreHensionItem">' +
		'<input type="hidden" name="readCompreHension-childType" value="4" />' +
		'<div class="clear"><i class="index">(' +
		(index + 1) +
		') [简答题]</i>' +
		'<div class="clearfix"><p><span>' +
		stem +
		'</span></p></div></div>' +
		'<input type="hidden" id="answer1item' +
		index +
		'" name="answer1item' +
		index +
		'" value="" data="1" />' +
		'<ul class="Zy_ulTk readingItem1" itemId="item' +
		index +
		'" data="1item' +
		index +
		'" qtype="4">' +
		'<li><textarea id="essay' +
		index +
		'" name="essay' +
		index +
		'"></textarea>' +
		'<iframe id="ueditor_' +
		index +
		'"></iframe></li>' +
		'</ul></div>'
	);
}

/**
 * 判断题子题：真机形态（2026-12-16 采集，chapterId=1195655481）。
 * childType=3 / ul.Zy_ulTop.w-top.fl qtype=3 / li.font-cxsecret.before-after[onclick=addChoice]
 * span.num_option[data=true|false] 文本为 A / B，a.after 文本为「对」/「错」。
 */
function buildJudgementSubItem(index: number, stem: string) {
	const qid = '1item' + index;
	const li = (value: string, letter: string, text: string) =>
		'<li class="font-cxsecret before-after" onclick="addChoice(this);" qid="' +
		qid +
		'" qtype="15" questionId="1">' +
		'<label class="fl before"><span class="num_option choice' +
		qid +
		'" tabindex="-1" name="answer1" data="' +
		value +
		'">' +
		letter +
		'</span></label>' +
		'<a tabindex="-1" href="javascript:void(0);" class="fl after">' +
		text +
		'</a><div class="clear"></div></li>';
	return (
		'<div class="readCompreHensionItem">' +
		'<input type="hidden" name="readCompreHension-childType" value="3" />' +
		'<input type="hidden" name="readCompreHension-childId" value="' +
		qid +
		'" />' +
		'<div class="clear"><i class="index">(' +
		(index + 1) +
		') [判断题]</i>' +
		'<div class="clearfix"><p><span>' +
		stem +
		'</span></p></div></div>' +
		'<input type="hidden" id="answer' +
		qid +
		'" name="answer' +
		qid +
		'" value="" data="1" />' +
		'<ul class="Zy_ulTop w-top fl readingItem1" itemId="' +
		qid +
		'" data="1' +
		qid +
		'" qtype="3">' +
		li('true', 'A', '对') +
		li('false', 'B', '错') +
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
/** 随机填空文案配置：与章节答题器随机填空共用，测试中可改写 */
let randomTextSetting = ['不会', '不知道', '不清楚', '不懂', '不会写'];

const subSearchRequests: {
	title: string;
	type: string;
	optionCount: number;
	blankCount?: number;
	hasSignal: boolean;
}[] = [];
const subAnswerByStem: Record<string, { answers?: string[]; error?: string }> = {};

function resetSubSearch() {
	subSearchRequests.length = 0;
	for (const key of Object.keys(subAnswerByStem)) delete subAnswerByStem[key];
}

function loadReadingHelpers(mutate?: (source: string) => string) {
	const filename = path.resolve(__dirname, '../packages/scripts/src/projects/cx.ts');
	const source = mutate ? mutate(fs.readFileSync(filename, 'utf8')) : fs.readFileSync(filename, 'utf8');
	const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
	const wanted = [
		'getQuestionType',
		'getGroupItemStem',
		'getGroupItemOptions',
		'getGroupItemTextFields',
		'isGroupItemTextFilled',
		'isGroupJudgementItem',
		'getGroupJudgementChoice',
		'getGroupOptionLetters',
		'getGroupPassage',
		'groupSubItemMark',
		'parseGroupSubItemMark',
		'buildGroupOptionsText',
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
			'\nglobalThis.__reading = { getQuestionType, getGroupItemStem, getGroupItemOptions, isGroupJudgementItem, getGroupJudgementChoice, getGroupOptionLetters, getGroupPassage, groupSubItemMark, parseGroupSubItemMark, buildGroupOptionsText, searchGroupSubAnswers, groupHandle };',
		{ compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }
	).outputText;
	const context: any = {
		$,
		$qs,
		$qsa,
		extractTextWithImages,
		splitAnswer: sourceCore.splitAnswer,
		resolveJudgement: sourceCore.resolveJudgement,
		console,
		$console: {
			log: (...args: any[]) => capturedLogs.push(args.join(' ')),
			error: (...args: any[]) => capturedLogs.push(args.join(' '))
		},
		buildAnswererEnv: async (params: any) => ({
			env: { type: params.type, title: params.title, options: params.options },
			imageUrls: []
		}),
		defaultAnswerWrapperHandler: async (_wrappers: any[], env: any, options: any) => {
			subSearchRequests.push({
				title: env.title,
				type: env.type,
				optionCount: env.option_count,
				blankCount: env.blank_count,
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
		CommonProject: {
			scripts: {
				settings: {
					/** 用 getter 让测试能动态改写随机文案配置 */
					cfg: {
						imageOptimize: false,
						get 'randomWork-completeTexts-textarea'() {
							return randomTextSetting.join('\n');
						}
					}
				}
			}
		}
	};
	context.globalThis = context;
	require('node:vm').runInNewContext(compiled, context);
	return context.__reading as {
		getQuestionType: (val: number) => string | undefined;
		getGroupItemOptions: (item?: HTMLElement) => {
			list?: HTMLElement;
			qtype: string;
			options: Map<string, HTMLElement>;
		};
		isGroupJudgementItem: (item?: HTMLElement) => boolean;
		getGroupJudgementChoice: (item: HTMLElement | undefined, answer: string) => HTMLElement | undefined;
		buildGroupOptionsText: (items: HTMLElement[], images: string[]) => string;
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
function loadChapterWorkCallback(mutate?: (source: string) => string) {
	const filename = path.resolve(__dirname, '../packages/scripts/src/projects/cx.ts');
	const source = mutate ? mutate(fs.readFileSync(filename, 'utf8')) : fs.readFileSync(filename, 'utf8');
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
		resolveJudgement: sourceCore.resolveJudgement,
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

/** jsdom 的 iframe 默认没有 contentDocument.body，这里补成可写的富文本正文 */
function hydrateEditorFrames(host: HTMLElement) {
	host.querySelectorAll<HTMLIFrameElement>('iframe').forEach((frame) => {
		const doc = frame.contentDocument;
		if (!doc) return;
		if (!doc.body) doc.appendChild(doc.createElement('body'));
		doc.body.className = 'view';
		if (!doc.body.querySelector('p')) {
			const p = doc.createElement('p');
			p.appendChild(doc.createElement('br'));
			doc.body.appendChild(p);
		}
	});
}

function mountFixture() {
	const host = document.createElement('section');
	host.innerHTML = READING_FIXTURE;
	document.body.append(host);
	installPageAddChoice(host);
	hydrateEditorFrames(host);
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

/** 混合题组：前两个子题为选项型，第三个为简答题 */
function mountMixedFixture() {
	const host = document.createElement('section');
	host.innerHTML =
		'<div class="TiMu newTiMu" data="15">' +
		'<div class="Zy_TItle clearfix"><div class="clearfix fontLabel"><span class="newZy_TItle">【阅读理解】</span></div></div>' +
		'<div class="clearfix"><div class="readComprehensionQues" data="1">' +
		'<div class="readcomprehension_content">' +
		buildSubItem(0, 'According to the passage, why was Tom absent?', [
			'Because he was ill.',
			'Because he missed the bus.'
		]) +
		buildSubItem(1, 'How long did the doctor ask Tom to rest?', ['For two days.', 'For one week.']) +
		buildEssaySubItem(2, 'What is your opinion about passion?') +
		'</div></div></div>' +
		'<input type="hidden" id="answertype1" name="answertype1" data="1" value="15" />' +
		'</div>';
	document.body.append(host);
	installPageAddChoice(host);
	hydrateEditorFrames(host);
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

/** 判断题题组：两个判断题子题，与真机结构同构 */
function mountJudgementFixture() {
	const host = document.createElement('section');
	host.innerHTML =
		'<div class="TiMu newTiMu" data="15">' +
		'<div class="Zy_TItle clearfix"><div class="clearfix font-cxsecret fontLabel">' +
		'<span class="newZy_TItle">【阅读理解】</span>' +
		'<p><span>Decide whether the following statements are True or False.</span></p></div></div>' +
		'<div class="clearfix"><div class="readComprehensionQues" data="1">' +
		'<div class="readcomprehension_content">' +
		buildJudgementSubItem(0, 'If your score of the quiz is 15, you are a terrible planner.') +
		buildJudgementSubItem(1, 'A terrible planner is suggested to take a time management course.') +
		'</div></div></div>' +
		'<input type="hidden" id="answertype1" name="answertype1" data="1" value="15" />' +
		'</div>';
	document.body.append(host);
	installPageAddChoice(host);
	hydrateEditorFrames(host);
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

/** 三类混合题组：选项型 + 判断题 + 简答题 */
function mountTripleFixture() {
	const host = document.createElement('section');
	host.innerHTML =
		'<div class="TiMu newTiMu" data="15">' +
		'<div class="Zy_TItle clearfix"><div class="clearfix fontLabel"><span class="newZy_TItle">【阅读理解】</span></div></div>' +
		'<div class="clearfix"><div class="readComprehensionQues" data="1">' +
		'<div class="readcomprehension_content">' +
		buildSubItem(0, 'According to the passage, why was Tom absent?', [
			'Because he was ill.',
			'Because he missed the bus.'
		]) +
		buildJudgementSubItem(1, 'A terrible planner is suggested to take a time management course.') +
		buildEssaySubItem(2, 'What is your opinion about passion?') +
		'</div></div></div>' +
		'<input type="hidden" id="answertype1" name="answertype1" data="1" value="15" />' +
		'</div>';
	document.body.append(host);
	installPageAddChoice(host);
	hydrateEditorFrames(host);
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

		await test('简答题子题按 completion 契约发子题级请求', async () => {
			const { items } = mountMixedFixture();
			resetSubSearch();
			subAnswerByStem['opinion about passion'] = { answers: ['Passion comes from curiosity.'] };
			await helpers.searchGroupSubAnswers(items, makeSubCtx(), [AI_WRAPPER], 'reader', { text: '', images: [] });
			const essayReq = subSearchRequests.find((req) => req.title.includes('opinion about passion'));
			assert.ok(essayReq, '简答题子题必须发出请求');
			assert.equal(essayReq!.type, 'completion', '简答题按 completion 请求');
			assert.equal(essayReq!.blankCount, 1, '简答题声明一个空位');
			for (const req of subSearchRequests) {
				if (req === essayReq) continue;
				assert.ok(['single', 'multiple'].includes(req.type), '选项型子题仍按 single/multiple 请求');
			}
		});

		await test('简答题 AI 答案写入 textarea 与富文本正文', async () => {
			const { items } = mountMixedFixture();
			const subInfos = [
				{
					name: 'AI · test（阅读子题 3）',
					results: [
						{
							question: 'q',
							answer: 'Passion comes from curiosity.',
							extra_data: { ai: true, ai_native: true, answers: ['Passion comes from curiosity.'] }
						}
					]
				}
			];
			const result = await helpers.groupHandle(subInfos, items, ['#'], 'reader');
			assert.equal(result.finish, true, '简答题写入后可完成');
			const textarea = items[2].querySelector('textarea') as HTMLTextAreaElement;
			assert.equal(textarea.value, 'Passion comes from curiosity.', 'textarea 写入 AI 答案');
			const body = items[2].querySelector('iframe')!.contentDocument!.body;
			assert.ok(body.textContent!.includes('Passion comes from curiosity'), '富文本正文写入 AI 答案');
		});

		await test('简答题无 AI 答案时走随机文案', async () => {
			const { items } = mountMixedFixture();
			capturedLogs.length = 0;
			const result = await helpers.groupHandle([], items, ['#'], 'reader');
			assert.equal(result.finish, true, '随机文案兜底后仍可完成');
			const textarea = items[2].querySelector('textarea') as HTMLTextAreaElement;
			assert.ok(randomTextSetting.includes(textarea.value), '随机文案必须取自配置列表，实际 ' + textarea.value);
			assert.ok(
				capturedLogs.some((line) => line.includes('随机作答')),
				'随机兜底必须在日志面板留痕'
			);
		});

		await test('随机文案配置为空时写错误日志且不写入', async () => {
			const { items } = mountMixedFixture();
			const original = randomTextSetting;
			randomTextSetting = [];
			capturedLogs.length = 0;
			try {
				const result = await helpers.groupHandle([], items, ['#'], 'reader');
				const textarea = items[2].querySelector('textarea') as HTMLTextAreaElement;
				assert.equal(textarea.value, '', '无文案配置时不得写入');
				assert.equal(result.finish, false, '简答题未填时不误报完成');
			} finally {
				randomTextSetting = original;
			}
		});

		await test('简答题不点击 li、不触发 addChoice', async () => {
			const { items } = mountMixedFixture();
			let clicked = 0;
			items[2].querySelectorAll('li').forEach((li) => {
				li.addEventListener('click', () => clicked++);
			});
			await helpers.groupHandle([], items, ['#'], 'reader');
			assert.equal(clicked, 0, '文本型子题不得点击 li');
			assert.equal(items[2].querySelectorAll('.check_answer, .check_answer_dx').length, 0, '文本型子题不得产生选中态');
		});

		await test('混合题组：选项型与简答题互不干扰', async () => {
			const { items, answers } = mountMixedFixture();
			const infos = [{ name: 'bank', results: [{ question: 'q', answer: 'B#A#My passion is reading.' }] }];
			const result = await helpers.groupHandle(infos, items, ['#'], 'reader');
			assert.equal(result.finish, true);
			assert.equal(answers()[0], 'B', '选项型子题 1 按组级答案填入');
			assert.equal(answers()[1], 'A', '选项型子题 2 按组级答案填入');
			const textarea = items[2].querySelector('textarea') as HTMLTextAreaElement;
			assert.equal(textarea.value, 'My passion is reading.', '简答题按组级答案写入');
		});

		await test('已填写的简答题重复运行不被随机文案覆盖', async () => {
			const { items } = mountMixedFixture();
			const subInfos = [
				{
					name: 'AI · test（阅读子题 3）',
					results: [
						{
							question: 'q',
							answer: 'Kept answer',
							extra_data: { ai: true, ai_native: true, answers: ['Kept answer'] }
						}
					]
				}
			];
			await helpers.groupHandle(subInfos, items, ['#'], 'reader');
			await helpers.groupHandle([], items, ['#'], 'reader');
			const textarea = items[2].querySelector('textarea') as HTMLTextAreaElement;
			assert.equal(textarea.value, 'Kept answer', '已有答案的简答题不得被随机覆盖');
		});

		await test('搜题已取消时简答题请求不发出', async () => {
			const { items } = mountMixedFixture();
			resetSubSearch();
			const controller = new AbortController();
			controller.abort();
			await helpers.searchGroupSubAnswers(
				items,
				{ ...makeSubCtx(), searchSignal: controller.signal },
				[AI_WRAPPER],
				'reader',
				{ text: '', images: [] }
			);
			assert.equal(subSearchRequests.length, 0, '取消后不得发任何子题请求');
		});

		await test('简答题题干为空时不发请求', async () => {
			const { items } = mountMixedFixture();
			resetSubSearch();
			items[2].querySelector('.clear > .clearfix')?.remove();
			await helpers.searchGroupSubAnswers(items, makeSubCtx(), [AI_WRAPPER], 'reader', { text: '', images: [] });
			assert.equal(
				subSearchRequests.filter((req) => req.type === 'completion').length,
				0,
				'简答题没有题干可问时不发请求'
			);
		});

		await test('判断题子题被识别为可作答，整组不再放弃', async () => {
			const { items } = mountJudgementFixture();
			assert.equal(helpers.isGroupJudgementItem(items[0]), true, 'qtype=3 的子题必须识别为判断题');
			assert.equal(helpers.isGroupJudgementItem(items[1]), true);
			const result = await helpers.groupHandle([], items, ['#'], 'reader');
			assert.equal(result.finish, true, '判断题题组不得再整组返回未完成');
		});

		await test('判断题选项字母取 span 文本 A/B，data 保留为语义锚点', () => {
			const { items } = mountJudgementFixture();
			const { options } = helpers.getGroupItemOptions(items[0]);
			assert.deepEqual([...options.keys()], ['A', 'B'], '字母必须取 span 文本而不是 data 的 true/false');
			assert.equal(options.get('A')!.querySelector('span')!.getAttribute('data'), 'true');
			assert.equal(options.get('B')!.querySelector('span')!.getAttribute('data'), 'false');
		});

		await test('选项型子题字母来源不变，data 与文本一致', () => {
			const { items } = mountFixture();
			for (const item of items) {
				const { options } = helpers.getGroupItemOptions(item);
				for (const [letter, li] of options) {
					const span = li.querySelector('span')!;
					assert.equal(span.getAttribute('data'), letter, '单选/多选子题 data 与字母一致');
					assert.equal(span.textContent!.trim(), letter);
				}
			}
		});

		await test('组级选项文本输出 A. 对 / B. 错', () => {
			const { items } = mountJudgementFixture();
			const text = helpers.buildGroupOptionsText(items, []);
			assert.match(text, /\(1\)\nA\. 对\nB\. 错/, '选项文本必须按字母输出，实际 ' + text);
		});

		await test('判断题子题按 judgement 契约发子题级请求', async () => {
			const { items } = mountJudgementFixture();
			resetSubSearch();
			subAnswerByStem['terrible planner'] = { answers: ['正确'] };
			subAnswerByStem['time management course'] = { answers: ['错误'] };
			await helpers.searchGroupSubAnswers(items, makeSubCtx(), [AI_WRAPPER], 'reader', { text: '', images: [] });
			assert.equal(subSearchRequests.length, 2, '每个判断题子题各发一次请求');
			for (const req of subSearchRequests) {
				assert.equal(req.type, 'judgement', '判断题子题必须按 judgement 请求，实际 ' + req.type);
				assert.equal(req.optionCount, 2, '判断题声明两个选项');
			}
		});

		await test('AI 返回「正确」→ 选中 data=true，隐藏框写入 true', async () => {
			const { items, answers } = mountJudgementFixture();
			const subInfos = [
				{
					name: 'AI · test（阅读子题 1）',
					results: [{ question: 'q', answer: '正确', extra_data: { ai: true, ai_native: true, answers: ['正确'] } }]
				},
				{
					name: 'AI · test（阅读子题 2）',
					results: [{ question: 'q', answer: '错误', extra_data: { ai: true, ai_native: true, answers: ['错误'] } }]
				}
			];
			const result = await helpers.groupHandle(subInfos, items, ['#'], 'reader');
			assert.equal(result.finish, true);
			assert.deepEqual(answers(), ['true', 'false'], '隐藏框必须写入 span 的 data 值');
		});

		await test('题库答案 A/B 按字母选中判断题', async () => {
			const { items, answers } = mountJudgementFixture();
			const infos = [{ name: 'bank', results: [{ question: 'q', answer: 'A#B' }] }];
			const result = await helpers.groupHandle(infos, items, ['#'], 'reader');
			assert.equal(result.finish, true);
			assert.deepEqual(answers(), ['true', 'false']);
		});

		await test('题库答案 true/false 按语义锚点选中', async () => {
			const { items, answers } = mountJudgementFixture();
			const infos = [{ name: 'bank', results: [{ question: 'q', answer: 'false#true' }] }];
			const result = await helpers.groupHandle(infos, items, ['#'], 'reader');
			assert.equal(result.finish, true);
			assert.deepEqual(answers(), ['false', 'true'], '按语义锚点选中，不依赖字母顺序');
		});

		await test('选项文本被改写时仍按 data 锚点定位（防御字体加密）', async () => {
			const { items, answers } = mountJudgementFixture();
			items.forEach((item) => {
				item.querySelectorAll('a.after').forEach((a) => {
					a.textContent = '庝';
				});
			});
			const infos = [{ name: 'bank', results: [{ question: 'q', answer: '正确#错误' }] }];
			const result = await helpers.groupHandle(infos, items, ['#'], 'reader');
			assert.equal(result.finish, true, '文本不可读时仍必须能按 data 作答');
			assert.deepEqual(answers(), ['true', 'false']);
		});

		await test('判断题答案无法解析时整组不误填', async () => {
			const { items, answers } = mountJudgementFixture();
			assert.equal(helpers.getGroupJudgementChoice(items[0], '无法判断'), undefined, '语义不明的答案不得定位到选项');
			assert.equal(helpers.getGroupJudgementChoice(items[0], ''), undefined, '空答案不得定位到选项');
			assert.equal(helpers.getGroupJudgementChoice(items[0], 'Z'), undefined, '不存在的字母不得定位到选项');
			const infos = [{ name: 'bank', results: [{ question: 'q', answer: '无法判断#随便' }] }];
			const result = await helpers.groupHandle(infos, items, ['#'], 'reader');
			assert.equal(result.finish, true, '解析失败时交给随机兜底');
			for (const value of answers()) {
				assert.ok(['true', 'false'].includes(value), '兜底只能落在真实选项内，实际 ' + value);
			}
		});

		await test('已选中的判断题重复运行不被取消', async () => {
			const { items, answers } = mountJudgementFixture();
			const infos = [{ name: 'bank', results: [{ question: 'q', answer: '正确#错误' }] }];
			await helpers.groupHandle(infos, items, ['#'], 'reader');
			await helpers.groupHandle(infos, items, ['#'], 'reader');
			assert.deepEqual(answers(), ['true', 'false'], 'addChoice 为切换语义，已选项不得被再次点击取消');
		});

		await test('三类混合题组：选项型 + 判断题 + 简答题互不干扰', async () => {
			const { items, answers } = mountTripleFixture();
			const infos = [{ name: 'bank', results: [{ question: 'q', answer: 'B#正确#My passion is reading.' }] }];
			const result = await helpers.groupHandle(infos, items, ['#'], 'reader');
			assert.equal(result.finish, true, '混合题组必须整组完成');
			assert.equal(answers()[0], 'B', '选项型子题按字母写入');
			assert.equal(answers()[1], 'true', '判断题子题按语义写入 data 值');
			const textarea = items[2].querySelector('textarea') as HTMLTextAreaElement;
			assert.equal(textarea.value, 'My passion is reading.', '简答题子题照常写入');
		});

		await test('判断题无任何答案时走随机兜底，且只补未作答子题', async () => {
			const { items, answers } = mountJudgementFixture();
			const subInfos = [
				{
					name: 'AI · test（阅读子题 1）',
					results: [{ question: 'q', answer: '正确', extra_data: { ai: true, ai_native: true, answers: ['正确'] } }]
				},
				{ name: 'AI · test（阅读子题 2）', results: [], error: 'AI 无法确定答案' }
			];
			for (let round = 0; round < 12; round++) {
				const fresh = mountJudgementFixture();
				const result = await helpers.groupHandle(subInfos, fresh.items, ['#'], 'reader');
				assert.equal(result.finish, true);
				assert.equal(fresh.answers()[0], 'true', '已答子题不得被随机顶替');
				assert.ok(['true', 'false'].includes(fresh.answers()[1]), '随机结果必须落在真实选项内');
				fresh.host.remove();
			}
			assert.ok(
				answers().every((value) => value === ''),
				'原 fixture 不受影响'
			);
		});

		await test('章节答题器把判断题题组路由到题组分支并完成', async () => {
			const { root, answers } = mountJudgementFixture();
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
				searchInfos: [{ name: 'bank', results: [{ question: 'q', answer: '正确#错误' }] }]
			});
			assert.equal(result.finish, true, '章节答题器必须完成判断题题组');
			assert.deepEqual(answers(), ['true', 'false']);
		});

		await test('反向验证：判断题判定失效时不得完成、不得写入答案', async () => {
			const broken = loadReadingHelpers((source) =>
				source.replace(/return qtype === '3' \|\| \(childType\?\.value \?\? ''\)\.trim\(\) === '3';/, 'return false;')
			);
			assert.equal(broken.isGroupJudgementItem(undefined), false);
			const { items, answers } = mountJudgementFixture();
			assert.equal(broken.isGroupJudgementItem(items[0]), false, '注入缺陷后判断题不得被识别');
			const infos = [{ name: 'bank', results: [{ question: 'q', answer: '正确#错误' }] }];
			const result = await broken.groupHandle(infos, items, ['#'], 'reader');
			assert.equal(result.finish, false, '缺陷版本不得完成判断题题组');
			assert.deepEqual(answers(), ['', ''], '缺陷版本不得写入答案');
		});

		await test('反向验证：章节回调在判断题判定失效时不得完成', async () => {
			const brokenWork = loadChapterWorkCallback((source) =>
				source.replace(/return qtype === '3' \|\| \(childType\?\.value \?\? ''\)\.trim\(\) === '3';/, 'return false;')
			);
			const { root, answers } = mountJudgementFixture();
			const typeInput = root.querySelector<HTMLInputElement>('input[id^="answertype"]')!;
			const result = await brokenWork({
				root,
				type: 'reader',
				answerSeparators: ['===', '#', '---', '###', '|', ';', '；'],
				elements: {
					type: [typeInput],
					options: Array.from(root.querySelectorAll<HTMLElement>('ul li .after')),
					listeningItems: Array.from(root.querySelectorAll<HTMLElement>('.readCompreHensionItem'))
				},
				searchInfos: [{ name: 'bank', results: [{ question: 'q', answer: '正确#错误' }] }]
			});
			assert.equal(result.finish, false, '缺陷版本章节回调不得完成判断题题组');
			assert.deepEqual(answers(), ['', ''], '缺陷版本不得写入答案');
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
