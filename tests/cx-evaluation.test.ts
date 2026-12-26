import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { $qs, $qsa } from 'easy-us';
import { readCXQuestionTypeCode } from '../packages/scripts/src/utils/cx-question-type';
import * as sourceCore from '../packages/core/src';
import { extractTextWithImages, removeRedundantWords } from '../packages/scripts/src/utils/work';
import { extractCxAIContent } from '../packages/scripts/src/utils/ai-cx-mathjax';

/**
 * 测评题（answertype=21）离线验证。
 *
 * DOM 结构取自 2026-12-16 真机采集的章节测验页（frame_content / jQuery 1.9.0），
 * 页面交互按采集到的 right2.js / addcheck / checkEvaluationSelectNum 源码等价实现。
 */

const DEFAULT_OPTIONS = ['Never', 'Rarely', 'Seldom', 'Often', 'Very Often'];

function buildEvaluationFixture(id: string, selectNum: number, options: string[]) {
	const lis = options
		.map((text, index) => {
			const letter = String.fromCharCode(65 + index);
			return (
				'<li prefunction="checkEvaluationSelectNum" onclick="addcheck(' +
				id +
				');" data="' +
				id +
				'">' +
				'<label class="fl before"><input name="answercheck' +
				id +
				'" type="checkbox" value="' +
				letter +
				'">&nbsp;&nbsp;' +
				letter +
				'</label>' +
				'<a href="javascript:void(0);" class="fl after" style="padding-left:10px;"><p><span>' +
				text +
				'</span></p></a>' +
				'<div class="clear"></div></li>'
			);
		})
		.join('');
	return (
		'<div class="singleQuesId" id="question' +
		id +
		'">' +
		'<div class="TiMu newTiMu" data="21">' +
		'<div class="Zy_TItle clearfix"><i class="fl" tabindex="0" role="option">1</i>' +
		'<div class="clearfix font-cxsecret fontLabel" style="line-height: 1.5;">' +
		'<span class="newZy_TItle">【测评题】</span><span class="spanYellow">最多选 ' +
		selectNum +
		' 项 </span>' +
		'<p><span>I set aside time for planning and scheduling.</span></p>（5.0分）</div></div>' +
		'<div class="clearfix"><ul class="Zy_ulTop w-top fl" style="padding-left:10px;">' +
		lis +
		'</ul>' +
		'<input type="hidden" name="answer' +
		id +
		'" id="answer' +
		id +
		'">' +
		'<input type="hidden" name="answertype' +
		id +
		'" id="answertype' +
		id +
		'" value="21">' +
		'<input type="hidden" id="selectNum' +
		id +
		'" value="' +
		selectNum +
		'">' +
		'</div><div class="Py_answer clearfix"></div></div></div>'
	);
}
interface PageState {
	blocked: number;
	afterClicks: number;
	labelClicks: number;
	alerts: string[];
}

/**
 * 页面行为等价实现（依据采集到的 right2.js / addcheck / checkEvaluationSelectNum）：
 * - a.after / label.before 点击先跑 prefunction，被拦截则不切换；
 * - 切换语义：未选则选中、已选则取消（checkbox）；选中态同步到 li.Hover；
 * - li 的 onclick 触发 addcheck，把已选项按 DOM 顺序写入 #answer<id>；
 * - 真实页面用 jQuery attr('checked') 读取，等价于 input.checked。
 *
 * @param brokenWrite 模拟页面写入失效（点击不产生任何效果），用于验证显式同步兜底
 */
function installEvaluationPage(root: HTMLElement, brokenWrite = false): PageState {
	const doc = root.ownerDocument;
	const win = doc.defaultView as any;
	const state: PageState = { blocked: 0, afterClicks: 0, labelClicks: 0, alerts: [] };

	const syncHover = (ul: HTMLElement) => {
		Array.from(ul.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).forEach((input) => {
			input.closest('li')!.classList.toggle('Hover', input.checked);
		});
	};

	win.checkEvaluationSelectNum = (el: HTMLElement) => {
		const li = el.closest('li')!;
		const wtop = el.closest('.w-top') as HTMLElement;
		const quesId = li.getAttribute('data')!;
		const checkedNum = wtop.querySelectorAll('li.Hover').length;
		const selectNum = parseInt((doc.getElementById('selectNum' + quesId) as HTMLInputElement).value || '0', 10);
		if (checkedNum >= selectNum && !li.classList.contains('Hover')) {
			state.blocked++;
			state.alerts.push('最多选' + selectNum + '项');
			return false;
		}
		return true;
	};

	win.addcheck = (id: string) => {
		const inputs = Array.from(doc.querySelectorAll<HTMLInputElement>('input[name="answercheck' + id + '"]'));
		const answer = doc.getElementById('answer' + id) as HTMLInputElement;
		answer.value = inputs
			.filter((input) => input.checked)
			.map((input) => input.value)
			.join('');
	};

	const toggle = (el: HTMLElement) => {
		const li = el.closest('li') as HTMLElement;
		const input = li.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
		input.checked = !input.checked;
		syncHover(li.closest('ul')!);
		const id = li.getAttribute('data')!;
		win.addcheck(id);
	};

	const handler = (el: HTMLElement, kind: 'after' | 'label') => () => {
		if (kind === 'after') state.afterClicks++;
		else state.labelClicks++;
		const li = el.closest('li')!;
		const prefunction = li.getAttribute('prefunction') || '';
		if (prefunction && !win[prefunction](el)) return;
		if (brokenWrite) return;
		toggle(el);
	};

	Array.from(root.querySelectorAll<HTMLElement>('a.after')).forEach((el) =>
		el.addEventListener('click', handler(el, 'after'))
	);
	Array.from(root.querySelectorAll<HTMLElement>('label.before')).forEach((el) =>
		el.addEventListener('click', handler(el, 'label'))
	);

	return state;
}
const capturedLogs: string[] = [];
const capturedWarns: string[] = [];
const capturedMessages: string[] = [];

const EVALUATION_DEPS = [
	'getQuestionType',
	'getCXSharedOption',
	'getEvaluationOptionEntries',
	'isEvaluationQuestionRoot',
	'getEvaluationSelectLimit',
	'getEvaluationAnswerInput',
	'isEvaluationOptionSelected',
	'evaluationHandle',
	'warnUnknownCXQuestionType',
	'readerAndFillHandle',
	'collectGroupSubQuestionStems',
	'getGroupItemStem',
	'isGroupJudgementItem',
	'getGroupJudgementChoice'
];

function loadEvaluationSource(mutate?: (source: string) => string) {
	const filename = path.resolve(__dirname, '../packages/scripts/src/projects/cx.ts');
	const source = mutate ? mutate(fs.readFileSync(filename, 'utf8')) : fs.readFileSync(filename, 'utf8');
	const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);

	const declarations = ast.statements
		.filter(
			(node): node is ts.FunctionDeclaration =>
				ts.isFunctionDeclaration(node) && EVALUATION_DEPS.includes(node.name?.text || '')
		)
		.map((node) => node.getText(ast));
	assert.equal(declarations.length, EVALUATION_DEPS.length, '测评题实现必须全部保留为顶层函数');

	const notified = ast.statements
		.filter(ts.isVariableStatement)
		.flatMap((statement) => [...statement.declarationList.declarations])
		.find((declaration) => declaration.name.getText(ast) === 'unknownCXQuestionTypeNotified');
	assert.ok(notified, '未识别题型去重集合必须保留为模块级常量');

	const workCallbacks: string[] = [];
	const findDeclaration = (name: string) => {
		let found: ts.VariableDeclaration | undefined;
		const walk = (node: ts.Node) => {
			if (!found && ts.isVariableDeclaration(node) && node.name.getText(ast) === name) found = node;
			ts.forEachChild(node, walk);
		};
		walk(ast);
		assert.ok(found, 'production declaration remains available: ' + name);
		return found.getText(ast);
	};
	const visit = (node: ts.Node) => {
		if (ts.isNewExpression(node) && node.expression.getText(ast) === 'OCSWorker') {
			const options = node.arguments?.[0];
			assert.ok(options && ts.isObjectLiteralExpression(options));
			const work = options.properties.find(
				(property) => ts.isPropertyAssignment(property) && property.name.getText(ast) === 'work'
			);
			assert.ok(work && ts.isPropertyAssignment(work));
			workCallbacks.push(work.initializer.getText(ast));
		}
		ts.forEachChild(node, visit);
	};
	visit(ast);
	assert.equal(workCallbacks.length, 4, '整卷/随堂练习/问卷/章节四个答题器必须保持可提取');

	const compiled = ts.transpileModule(
		'const unknownCXQuestionTypeNotified = ' +
			notified.initializer!.getText(ast) +
			';\n' +
			declarations.join('\n') +
			'\nconst __workOrExamWork = ' +
			workCallbacks[0] +
			';' +
			'\nconst __chapterWork = ' +
			workCallbacks[3] +
			';' +
			'\nconst __chapterTitle = ' +
			findDeclaration('chapterTestTaskQuestionTitleTransform') +
			';' +
			'\nconst __workOrExamTitle = ' +
			findDeclaration('workOrExamQuestionTitleTransform') +
			';' +
			'\nglobalThis.__evaluation = { settings: CommonProject.scripts.settings.cfg, getQuestionType, getEvaluationOptionEntries, isEvaluationQuestionRoot, getEvaluationSelectLimit, getEvaluationAnswerInput, isEvaluationOptionSelected, evaluationHandle, warnUnknownCXQuestionType, __workOrExamWork, __chapterWork, __chapterTitle, __workOrExamTitle };',
		{ compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }
	).outputText;

	const context: any = {
		$,
		$qs,
		$qsa,
		console,
		extractTextWithImages,
		extractCxAIContent,
		removeRedundantWords,
		StringUtils: sourceCore.StringUtils,
		splitAnswer: sourceCore.splitAnswer,
		resolveJudgement: sourceCore.resolveJudgement,
		getOrderByChar: sourceCore.getOrderByChar,
		readCXQuestionTypeCode,
		createDefaultQuestionResolver: sourceCore.createDefaultQuestionResolver,
		document,
		redundanceWordsText: '',
		$console: {
			log: (...args: any[]) => capturedLogs.push(args.join(' ')),
			warn: (...args: any[]) => capturedWarns.push(args.join(' ')),
			error: (...args: any[]) => capturedWarns.push(args.join(' '))
		},
		$message: { warn: (attrs: any) => capturedMessages.push(String(attrs?.content ?? attrs)) },
		CommonProject: { scripts: { settings: { cfg: { 'randomWork-choice': false } } } }
	};
	context.globalThis = context;
	vm.runInNewContext(compiled, context);
	return context.__evaluation as {
		settings: Record<string, any>;
		getQuestionType: (val: number) => string | undefined;
		getEvaluationOptionEntries: (root?: HTMLElement) => { letter: string; li: HTMLElement; clickTarget: HTMLElement }[];
		isEvaluationQuestionRoot: (root?: HTMLElement) => boolean;
		getEvaluationSelectLimit: (root?: HTMLElement) => number;
		getEvaluationAnswerInput: (root?: HTMLElement) => HTMLInputElement | null;
		isEvaluationOptionSelected: (entry: { li: HTMLElement }) => boolean;
		evaluationHandle: (infos: any[], root?: HTMLElement, ctx?: any) => Promise<{ finish: boolean; error?: string }>;
		warnUnknownCXQuestionType: (code: number) => void;
		__workOrExamWork: (ctx: any) => Promise<{ finish: boolean; error?: string }>;
		__chapterWork: (ctx: any) => Promise<{ finish: boolean; error?: string }>;
		__chapterTitle: (titles: (HTMLElement | undefined)[], root?: HTMLElement) => { text: string; images: string[] };
		__workOrExamTitle: (titles: (HTMLElement | undefined)[], forAI?: boolean) => { text: string; images: string[] };
	};
}

const $ = sourceCore.$;
const helpers = loadEvaluationSource();
let checks = 0;

async function test(name: string, run: () => void | Promise<void>) {
	await run();
	checks++;
	console.log('PASS ' + name);
}
function mountFixture(selectNum = 1, options = DEFAULT_OPTIONS, brokenWrite = false, id = '406677697') {
	const host = document.createElement('section');
	host.innerHTML = buildEvaluationFixture(id, selectNum, options);
	document.body.append(host);
	const page = installEvaluationPage(host, brokenWrite);
	const root = host.querySelector<HTMLElement>('.TiMu')!;
	return {
		host,
		root,
		page,
		answer: () => (host.querySelector<HTMLInputElement>('#answer' + id) as HTMLInputElement).value,
		selected: () =>
			Array.from(root.querySelectorAll<HTMLElement>('li'))
				.filter((li) => li.classList.contains('Hover'))
				.map((li) => li.querySelector<HTMLInputElement>('input[type="checkbox"]')!.value),
		elements: () => ({
			type: [root.querySelector<HTMLInputElement>('input[id^="answertype"]')!],
			options: Array.from(root.querySelectorAll<HTMLElement>('ul li .after'))
		}),
		cleanup: () => host.remove()
	};
}

function makeCtx(root: HTMLElement, elements: { type: HTMLInputElement[]; options: HTMLElement[] }, infos: any[]) {
	return {
		root,
		type: 'evaluation',
		answerSeparators: ['===', '#', '---', '###', '|', ';', '；'],
		elements,
		searchInfos: infos,
		waitUntilActive: async () => {},
		isClosed: () => false
	} as any;
}

const bankInfo = (answer: string) => ({ name: 'bank', results: [{ question: 'q', answer }] });
const aiInfo = (answers: string[]) => ({
	name: 'AI · test',
	results: [{ question: 'q', answer: answers.join('#'), extra_data: { ai: true, ai_native: true, answers } }]
});
async function main() {
	const originalSleep = sourceCore.$.sleep;
	sourceCore.$.sleep = async () => {};

	try {
		await test('题型码 21 映射为 evaluation，既有映射保持不变', () => {
			assert.equal(helpers.getQuestionType(21), 'evaluation');
			assert.equal(helpers.getQuestionType(0), 'single');
			assert.equal(helpers.getQuestionType(1), 'multiple');
			assert.equal(helpers.getQuestionType(3), 'judgement');
			assert.equal(helpers.getQuestionType(11), 'line');
			assert.equal(helpers.getQuestionType(14), 'fill');
			assert.equal(helpers.getQuestionType(15), 'reader');
			assert.equal(helpers.getQuestionType(19), 'listening');
			assert.equal(helpers.getQuestionType(20), 'common_options');
			assert.equal(helpers.getQuestionType(17), undefined);
		});

		await test('章节与整卷标题都剥离「最多选 N 项」', () => {
			const { root, cleanup } = mountFixture(1);
			try {
				const title = root.querySelector<HTMLElement>('.Zy_TItle .clearfix')!;
				const chapterText = helpers.__chapterTitle([title], root).text;
				const examText = helpers.__workOrExamTitle([title]).text;
				for (const text of [chapterText, examText]) {
					assert.ok(!text.includes('最多选'), '不得残留作答限制：' + text);
					assert.ok(text.includes('I set aside time for planning and scheduling'), '必须保留题干');
				}
			} finally {
				cleanup();
			}
		});

		await test('章节答题器把题型码 21 路由到测评题分支并真实写入隐藏答案框', async () => {
			const { root, elements, answer, cleanup } = mountFixture(1);
			try {
				const result = await helpers.__chapterWork(makeCtx(root, elements(), [bankInfo('B')]));
				assert.equal(result.finish, true);
				assert.equal(answer(), 'B');
			} finally {
				cleanup();
			}
		});

		await test('题库按选项文本匹配也能写入（不依赖字母）', async () => {
			const { root, elements, answer, cleanup } = mountFixture(1);
			try {
				const result = await helpers.__chapterWork(makeCtx(root, elements(), [bankInfo('Seldom')]));
				assert.equal(result.finish, true);
				assert.equal(answer(), 'C');
			} finally {
				cleanup();
			}
		});

		await test('AI 原生答案按字母写入', async () => {
			const { root, elements, answer, cleanup } = mountFixture(1);
			try {
				const result = await helpers.__chapterWork(makeCtx(root, elements(), [aiInfo(['D'])]));
				assert.equal(result.finish, true);
				assert.equal(answer(), 'D');
			} finally {
				cleanup();
			}
		});

		await test('限选 1 项时改选先清除旧选中，且不触发页面拦截', async () => {
			const { root, elements, answer, selected, page, cleanup } = mountFixture(1);
			try {
				assert.equal((await helpers.__chapterWork(makeCtx(root, elements(), [bankInfo('A')]))).finish, true);
				assert.deepEqual(selected(), ['A']);
				assert.equal((await helpers.__chapterWork(makeCtx(root, elements(), [bankInfo('C')]))).finish, true);
				assert.deepEqual(selected(), ['C'], '旧选项必须被清除');
				assert.equal(answer(), 'C');
				assert.equal(page.blocked, 0, '先取消再选中不得触发「最多选」拦截');
			} finally {
				cleanup();
			}
		});

		await test('重复运行同一答案不取消已选项', async () => {
			const { root, elements, answer, cleanup } = mountFixture(1);
			try {
				const ctx = () => makeCtx(root, elements(), [bankInfo('B')]);
				assert.equal((await helpers.__chapterWork(ctx())).finish, true);
				assert.equal((await helpers.__chapterWork(ctx())).finish, true);
				assert.equal(answer(), 'B');
			} finally {
				cleanup();
			}
		});

		await test('答案多于限选数时按 DOM 顺序截断到限选数', async () => {
			const { root, elements, selected, answer, page, cleanup } = mountFixture(2);
			try {
				const result = await helpers.__chapterWork(makeCtx(root, elements(), [bankInfo('BCE')]));
				assert.equal(result.finish, true, 'error=' + result.error);
				assert.deepEqual(selected(), ['B', 'C'], '3 个字母按 DOM 顺序截断到限选 2 项');
				assert.equal(page.blocked, 0);
			} finally {
				cleanup();
			}
		});

		await test('checked 属性过期但属性为 false 时判为未选', async () => {
			const { root, elements, answer, cleanup } = mountFixture(1);
			try {
				const stale = root.querySelector<HTMLInputElement>('input[value="C"]')!;
				stale.setAttribute('checked', 'checked');
				stale.checked = false;
				const result = await helpers.__chapterWork(makeCtx(root, elements(), [bankInfo('C')]));
				assert.equal(result.finish, true);
				assert.equal(answer(), 'C');
			} finally {
				cleanup();
			}
		});

		await test('只点击 a.after，不触发 label 的原生激活', async () => {
			const { root, elements, page, cleanup } = mountFixture(1);
			try {
				await helpers.__chapterWork(makeCtx(root, elements(), [bankInfo('A')]));
				assert.ok(page.afterClicks > 0, '必须点击选项文本载体');
				assert.equal(page.labelClicks, 0, '不得点击 label（会与页面 handler 双重切换）');
			} finally {
				cleanup();
			}
		});

		await test('页面写入失效时走显式同步兜底并仍校验通过', async () => {
			const { root, elements, answer, selected, cleanup } = mountFixture(1, DEFAULT_OPTIONS, true);
			capturedWarns.length = 0;
			try {
				const result = await helpers.__chapterWork(makeCtx(root, elements(), [bankInfo('D')]));
				assert.equal(result.finish, true);
				assert.deepEqual(selected(), ['D']);
				assert.equal(answer(), 'D');
				assert.ok(
					capturedWarns.some((line) => line.includes('显式同步兜底')),
					'必须留下兜底日志'
				);
			} finally {
				cleanup();
			}
		});

		await test('兜底后仍不一致则不报完成', async () => {
			const { root, elements, cleanup } = mountFixture(1, DEFAULT_OPTIONS, true);
			try {
				const broken = helpers.getEvaluationAnswerInput(root)!;
				Object.defineProperty(broken, 'value', {
					configurable: true,
					get: () => '',
					set: () => undefined
				});
				const result = await helpers.__chapterWork(makeCtx(root, elements(), [bankInfo('D')]));
				assert.equal(result.finish, false, '回读不一致不得误报完成');
			} finally {
				cleanup();
			}
		});
		await test('随机兜底受 randomWork-choice 约束，未开启时不作答', async () => {
			const { root, elements, answer, cleanup } = mountFixture(1);
			helpers.settings['randomWork-choice'] = false;
			try {
				const result = await helpers.__chapterWork(makeCtx(root, elements(), []));
				assert.equal(result.finish, false);
				assert.equal(answer(), '', '未开启随机选择时不得写入');
			} finally {
				cleanup();
			}
		});

		await test('随机兜底开启时只选 1 项、点击 a.after、答案与选中项一致', async () => {
			const { root, elements, answer, selected, page, cleanup } = mountFixture(1);
			helpers.settings['randomWork-choice'] = true;
			capturedLogs.length = 0;
			try {
				const result = await helpers.__chapterWork(makeCtx(root, elements(), []));
				assert.equal(result.finish, true);
				assert.equal(selected().length, 1, '限选 1 项时只能选中 1 项');
				assert.equal(answer(), selected()[0]);
				assert.equal(page.labelClicks, 0);
				assert.ok(capturedLogs.some((line) => line.includes('随机作答')));
			} finally {
				helpers.settings['randomWork-choice'] = false;
				cleanup();
			}
		});

		await test('未识别题型码显式告警且不点击任何选项', async () => {
			const { root, elements, answer, page, cleanup } = mountFixture(1);
			root.querySelector<HTMLInputElement>('input[id^="answertype"]')!.value = '17';
			capturedWarns.length = 0;
			try {
				const result = await helpers.__chapterWork(makeCtx(root, elements(), [bankInfo('A')]));
				assert.equal(result.finish, false);
				assert.equal(answer(), '');
				assert.equal(page.afterClicks + page.labelClicks, 0, '未识别题型不得点击页面');
				assert.ok(capturedWarns.some((line) => line.includes('未识别题型（answertype=17）')));
			} finally {
				cleanup();
			}
		});

		await test('同一未识别题型码只弹一次气泡，逐题仍写日志', async () => {
			const { root, elements, cleanup } = mountFixture(1);
			root.querySelector<HTMLInputElement>('input[id^="answertype"]')!.value = '24';
			capturedWarns.length = 0;
			capturedMessages.length = 0;
			try {
				await helpers.__chapterWork(makeCtx(root, elements(), []));
				await helpers.__chapterWork(makeCtx(root, elements(), []));
				assert.equal(
					capturedMessages.filter((line) => line.includes('answertype=24')).length,
					1,
					'同一题型码只弹一次气泡'
				);
				assert.equal(capturedWarns.filter((line) => line.includes('answertype=24')).length, 2, '逐题仍写日志');
			} finally {
				cleanup();
			}
		});

		await test('找不到题型字段时用独立文案，不显示 answertype=-1', async () => {
			capturedWarns.length = 0;
			helpers.warnUnknownCXQuestionType(-1);
			assert.ok(capturedWarns.some((line) => line.includes('未找到题型字段')));
			assert.ok(!capturedWarns.some((line) => line.includes('-1')));
		});

		await test('共用选项题未命中不再误报「未识别题型」', async () => {
			const { root, elements, cleanup } = mountFixture(1);
			root.querySelector<HTMLInputElement>('input[id^="answertype"]')!.value = '20';
			capturedWarns.length = 0;
			try {
				const ctx = makeCtx(root, elements(), [bankInfo('A')]);
				ctx.elements.commonOptionsSelectBoxs = [];
				const result = await helpers.__chapterWork(ctx);
				assert.equal(result.finish, false);
				assert.ok(!capturedWarns.some((line) => line.includes('未识别题型')), '共用选项题不得误报未识别');
			} finally {
				cleanup();
			}
		});

		await test('整卷路径：形态匹配才作答', async () => {
			const { root, elements, answer, cleanup } = mountFixture(1);
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [bankInfo('B')]));
				assert.equal(result.finish, true);
				assert.equal(answer(), 'B');
			} finally {
				cleanup();
			}
		});

		await test('整卷路径：形态不符只告警不点击', async () => {
			const { root, elements, answer, page, cleanup } = mountFixture(1);
			root.querySelectorAll('li').forEach((li) => li.removeAttribute('data'));
			capturedWarns.length = 0;
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [bankInfo('B')]));
				assert.equal(result.finish, false);
				assert.equal(answer(), '');
				assert.equal(page.afterClicks + page.labelClicks, 0);
				assert.ok(capturedWarns.some((line) => line.includes('形态与已采集结构不符')));
			} finally {
				cleanup();
			}
		});

		await test('反向验证：题型映射回退后测评题不再被识别，测试必须失败', async () => {
			const broken = loadEvaluationSource((source) =>
				source.replace(/val === 21(\r?\n)(\s*)\? 'evaluation'/, "val === 99$1$2? 'evaluation'")
			);
			assert.equal(broken.getQuestionType(21), undefined, '注入缺陷后 21 不得再被识别');
			const { root, elements, answer, cleanup } = mountFixture(1);
			try {
				const result = await broken.__chapterWork(makeCtx(root, elements(), [bankInfo('B')]));
				assert.equal(result.finish, false, '缺陷版本不得完成测评题');
				assert.equal(answer(), '', '缺陷版本不得写入答案');
			} finally {
				cleanup();
			}
		});
	} finally {
		sourceCore.$.sleep = originalSleep;
	}
	console.log(`CX evaluation: ${checks} scenarios passed.`);
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
