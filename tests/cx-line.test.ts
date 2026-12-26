import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { $qs, $qsa } from 'easy-us';
import { readCXQuestionTypeCode } from '../packages/scripts/src/utils/cx-question-type';
import * as sourceCore from '../packages/core/src';
import { extractTextWithImages } from '../packages/scripts/src/utils/work';

/**
 * 连线题（answertype=11，章节测验新版下拉连线题）离线验证。
 *
 * DOM 结构取自 2026-12-16 真机只读采集的章节测验页（frame_content，chapterId=1195655487）：
 *   .TiMu[data=11] > div#connLine_<id>.matching
 *     > ul.firstUlList / ul.secondUlList / ul.thirdUlList
 *       > li.lineOption[index] > span.matchSelect > select.dept_select（chosen 隐藏原 select）
 * 页面行为按采集到的 setConnLineAnswer / getOneConnLineAnswer 等价实现：
 * 提交时按 `$(select).attr('value')` 读取每行提交值（等价于 select 的当前值）。
 */

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];

/** 构建与真机一致的连线题 fixture（题干 + 三组 ul + 隐藏答案框 + 题型框） */
function buildLineFixture(options: {
	id?: string;
	rows: number;
	first: ('text' | 'image')[];
	second: ('text' | 'image')[];
	rowLetters: string[];
}) {
	const { id = '406673750', rows, first, second, rowLetters } = options;
	const groupItem = (letter: string, kind: 'text' | 'image', index: number) =>
		kind === 'image'
			? `<li><i class="fl">${letter}、</i><div><a href="javascript:;"><p><img src="https://p.ananas.chaoxing.com/star3/origin/${id}-second-${
					index + 1
			  }.png" class="ans-ued-img"></p></a></div></li>`
			: `<li><i class="fl">${letter}、</i><div><a href="javascript:;"><p><span>${letter} 选项 ${
					index + 1
			  }</span></p></a></div></li>`;

	const firstItems = Array.from({ length: rows }, (_, index) => {
		const kind = first[index] ?? 'text';
		return kind === 'image'
			? `<li><i class="fl">${
					index + 1
			  }、</i><div><a href="javascript:;"><p><img src="https://p.ananas.chaoxing.com/star3/origin/${id}-first-${
					index + 1
			  }.png" class="ans-ued-img"></p></a></div></li>`
			: `<li><i class="fl">${index + 1}、</i><div><a href="javascript:;"><p><span>第一组 ${
					index + 1
			  }</span></p></a></div></li>`;
	}).join('');

	const secondItems = second.map((kind, index) => groupItem(LETTERS[index], kind, index)).join('');

	const rowItems = Array.from({ length: rows }, (_, index) => {
		const options = rowLetters
			.map((letter, optionIndex) =>
				optionIndex === 0
					? `<option value="${letter}" selected="">${letter}</option>`
					: `<option value="${letter}">${letter}</option>`
			)
			.join('');
		return (
			`<li index="${index + 1}" class="lineOption">` +
			`<span class="matchNum">${index + 1}</span><span class="matchLine"></span>` +
			`<span class="matchSelect fl">` +
			`<select id="select_${
				index + 1
			}" name="dept" data-placeholder=" " class="dept_select" style="display: none;">${options}</select>` +
			`<div class="chosen-container chosen-container-single"><a class="chosen-single"><span></span><div><b></b></div></a></div>` +
			`</span></li>`
		);
	}).join('');

	return (
		`<div class="TiMu newTiMu" data="11">` +
		`<div class="Zy_TItle clearfix"><i class="fl">1</i>` +
		`<div class="clearfix fontLabel"><span class="newZy_TItle">【连线题】</span><p><span>Match the means of communication.</span></p></div></div>` +
		`<div id="connLine_${id}" class="matching beautiSelect">` +
		`<ul class="ulTop firstUlList"><li class="groupTitile"> 第一组数据</li>${firstItems}</ul>` +
		`<ul class="ulTop secondUlList"><li class="groupTitile"> 第二组数据</li>${secondItems}</ul>` +
		`<ul class="ulTop thirdUlList"><li class="groupTitile"> 连线答案</li>` +
		`<span class="tip">提示：请在下拉框中选择第一组数据对应的正确答案</span>${rowItems}</ul>` +
		`</div>` +
		`<input type="hidden" name="answer${id}" id="answer${id}">` +
		`<input type="hidden" id="answertype${id}" name="answertype${id}" value="11">` +
		`</div>`
	);
}

/**
 * 页面行为等价实现（依据采集到的 setConnLineAnswer / getOneConnLineAnswer）：
 * - chosen 初始化：按 option[selected] 属性同步 option.selected 与显示文本；
 * - 提交时逐行读取 `select` 的当前值，按 li.lineOption[index] 排序写入隐藏答案框；
 * - 真实页面 jQuery attr('value') 在加载 migrate 时返回 select 当前值，等价于 select.value。
 */
function installLinePage(root: HTMLElement) {
	const doc = root.ownerDocument;
	const win = doc.defaultView as any;

	const syncChosen = () => {
		Array.from(root.querySelectorAll<HTMLSelectElement>('select.dept_select')).forEach((select) => {
			const selected = Array.from(select.options).find((option) => option.selected);
			const label = select.parentElement?.querySelector('.chosen-single span');
			if (label) label.textContent = selected?.value ?? '';
			select.style.display = 'none';
		});
	};

	/** 模拟页面 chosen result_select：用户点选后只改 option.selected（属性不变） */
	win.userPick = (rowIndex: number, letter: string) => {
		const select = Array.from(root.querySelectorAll<HTMLSelectElement>('select.dept_select'))[rowIndex];
		assert.ok(select, 'row must exist');
		Array.from(select.options).forEach((option) => {
			option.selected = option.value === letter;
		});
		const label = select.parentElement?.querySelector('.chosen-single span');
		if (label) label.textContent = letter;
	};

	/** 等价于页面收集器：按行号排序后写入隐藏答案框 */
	win.setConnLineAnswer = () => {
		const typeInput = root.querySelector<HTMLInputElement>('input[id^="answertype"]')!;
		const hidden = typeInput.previousElementSibling as HTMLInputElement;
		const rows = Array.from(root.querySelectorAll<HTMLSelectElement>('select.dept_select')).map((select) => ({
			name: Number(select.closest('.lineOption')!.getAttribute('index')),
			content: readSubmittedValue(select)
		}));
		rows.sort((a, b) => a.name - b.name);
		hidden.value = JSON.stringify(rows);
		return rows.map((row) => row.content);
	};

	syncChosen();
	return { syncChosen };
}

/**
 * 页面收集器取值语义：`$(select).attr('value')` 在加载 jquery-migrate 时返回 select 的当前值，
 * 未加载时返回 value 属性。两种形态都必须覆盖，否则「显示对、提交没变」。
 */
let migrateLoaded = true;
function readSubmittedValue(select: HTMLSelectElement): string {
	return migrateLoaded ? select.value : select.getAttribute('value') ?? '';
}

/** 缺陷版本：仅写 option 的 selected 属性 + chosen 文本（修复前的实现） */
function legacyAttributeOnlyWrite(root: HTMLElement, letters: string[]) {
	Array.from(root.querySelectorAll<HTMLSelectElement>('select.dept_select')).forEach((select, index) => {
		const target = letters[index];
		if (!target) return;
		select.querySelector('option[selected]')?.removeAttribute('selected');
		select.querySelector(`option[value="${target}"]`)?.setAttribute('selected', '');
		const label = select.parentElement?.querySelector('.chosen-single span');
		if (label) label.textContent = target;
	});
}

const capturedLogs: string[] = [];
const capturedWarns: string[] = [];
const capturedMessages: string[] = [];

const LINE_DEPS = [
	'getQuestionType',
	'getCxLineScope',
	'getCxLineSelects',
	'resolveCxLineAnswer',
	'collectCxLineAnswerGroups',
	'writeCxLineSelection',
	'verifyCxLineSelection',
	'isCxLineRowConsistent',
	'isCxLineDefaultSelection',
	'lineHandle'
];

function loadLineSource(mutate?: (source: string) => string) {
	const filename = path.resolve(__dirname, '../packages/scripts/src/projects/cx.ts');
	const source = mutate ? mutate(fs.readFileSync(filename, 'utf8')) : fs.readFileSync(filename, 'utf8');
	const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);

	const declarations = ast.statements
		.filter(
			(node): node is ts.FunctionDeclaration =>
				ts.isFunctionDeclaration(node) && LINE_DEPS.includes(node.name?.text || '')
		)
		.map((node) => node.getText(ast).replace(/^export\s+/, ''));
	assert.equal(declarations.length, LINE_DEPS.length, '连线题实现必须全部保留为顶层函数');

	const confirmed = ast.statements
		.filter(ts.isVariableStatement)
		.flatMap((statement) => [...statement.declarationList.declarations])
		.find((declaration) => declaration.name.getText(ast) === 'cxLineConfirmedSelects');
	assert.ok(confirmed, '已确认写入集合必须保留为模块级常量');

	const workCallbacks: string[] = [];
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
	const chapterWork = workCallbacks[3];
	assert.match(chapterWork, /lineHandle/, '章节答题器必须保留连线题分支');

	const compiled = ts.transpileModule(
		'const cxLineConfirmedSelects = ' +
			confirmed.initializer!.getText(ast) +
			';\n' +
			declarations.join('\n') +
			'\nconst __chapterWork = ' +
			chapterWork +
			';\n' +
			'globalThis.__line = { getQuestionType, getCxLineScope, getCxLineSelects, resolveCxLineAnswer, collectCxLineAnswerGroups, writeCxLineSelection, verifyCxLineSelection, isCxLineRowConsistent, isCxLineDefaultSelection, lineHandle, __chapterWork };',
		{ compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }
	).outputText;

	const context: any = {
		$,
		$qs,
		$qsa,
		console,
		extractTextWithImages,
		splitAnswer: sourceCore.splitAnswer,
		readCXQuestionTypeCode,
		createDefaultQuestionResolver: sourceCore.createDefaultQuestionResolver,
		getOrderByChar: sourceCore.getOrderByChar,
		warnUnknownCXQuestionType: () => {},
		$console: {
			log: (...args: any[]) => capturedLogs.push(args.join(' ')),
			warn: (...args: any[]) => capturedWarns.push(args.join(' ')),
			error: (...args: any[]) => capturedWarns.push(args.join(' '))
		},
		$message: { warn: (attrs: any) => capturedMessages.push(String(attrs?.content ?? attrs)) }
	};
	context.globalThis = context;
	require('node:vm').runInNewContext(compiled, context);
	return context.__line as {
		getQuestionType: (val: number) => string | undefined;
		getCxLineScope: (root?: HTMLElement) => HTMLElement | undefined;
		getCxLineSelects: (scope?: HTMLElement) => HTMLSelectElement[];
		resolveCxLineAnswer: (
			titles: (HTMLElement | null | undefined)[] | undefined,
			secondGroupImages: string[],
			raw: string
		) => string | undefined;
		collectCxLineAnswerGroups: (info: any, count: number, separators?: string[]) => string[][];
		writeCxLineSelection: (box: HTMLSelectElement, letter: string) => boolean;
		verifyCxLineSelection: (box: HTMLSelectElement, letter: string) => boolean;
		isCxLineRowConsistent: (box: HTMLSelectElement) => boolean;
		isCxLineDefaultSelection: (box: HTMLSelectElement) => boolean;
		lineHandle: (infos: any[], ctx: any) => Promise<{ finish: boolean; error?: string }>;
		__chapterWork: (ctx: any) => Promise<{ finish: boolean; error?: string }>;
	};
}

const $ = sourceCore.$;
const helpers = loadLineSource();
let checks = 0;

async function test(name: string, run: () => void | Promise<void>) {
	await run();
	checks++;
	console.log('PASS ' + name);
}

function mountFixture(options?: Partial<Parameters<typeof buildLineFixture>[0]>) {
	const host = document.createElement('section');
	host.innerHTML = buildLineFixture({
		rows: 4,
		first: ['text', 'text', 'text', 'text'],
		second: ['text', 'text', 'text', 'text'],
		rowLetters: ['A', 'B', 'C', 'D'],
		...options
	});
	document.body.append(host);
	const root = host.querySelector<HTMLElement>('.TiMu')!;
	const page = installLinePage(root);
	const selects = () => Array.from(root.querySelectorAll<HTMLSelectElement>('select.dept_select'));
	const titles = () => [
		root.querySelector<HTMLElement>('.Zy_TItle .clearfix'),
		root.querySelector<HTMLElement>('.firstUlList'),
		root.querySelector<HTMLElement>('.secondUlList')
	];
	return {
		host,
		root,
		page,
		selects,
		titles,
		values: () => selects().map((select) => select.value),
		labels: () => selects().map((select) => select.parentElement!.querySelector('.chosen-single span')!.textContent),
		collected: () => (host.ownerDocument.defaultView as any).setConnLineAnswer(),
		cleanup: () => host.remove()
	};
}

function makeCtx(root: HTMLElement, titles: (HTMLElement | null)[], infos: any[], elements?: Record<string, any>) {
	return {
		root,
		answerSeparators: ['===', '#', '---', '###', '|', ';', '；'],
		elements: { title: titles, type: [root.querySelector<HTMLInputElement>('input[id^="answertype"]')!], ...elements },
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
		await test('题型码 11 映射为 line，既有映射保持不变', () => {
			assert.equal(helpers.getQuestionType(11), 'line');
			assert.equal(helpers.getQuestionType(0), 'single');
			assert.equal(helpers.getQuestionType(15), 'reader');
			assert.equal(helpers.getQuestionType(19), 'listening');
			assert.equal(helpers.getQuestionType(21), 'evaluation');
		});

		await test('作用域与下拉框按真机结构定位', () => {
			const { root, selects, cleanup } = mountFixture();
			try {
				const scope = helpers.getCxLineScope(root);
				assert.ok(scope && scope.id.startsWith('connLine_'));
				assert.equal(helpers.getCxLineSelects(scope).length, 4);
				assert.equal(selects().length, 4);
				assert.equal(helpers.getCxLineScope(undefined), undefined);
				assert.equal(helpers.getCxLineSelects(undefined).length, 0);
			} finally {
				cleanup();
			}
		});

		await test('答案解析：纯字母 / 行号前缀 / 全角字母', () => {
			assert.equal(helpers.resolveCxLineAnswer([], [], 'B'), 'B');
			assert.equal(helpers.resolveCxLineAnswer([], [], '1-B'), 'B');
			assert.equal(helpers.resolveCxLineAnswer([], [], '3、D'), 'D');
			assert.equal(helpers.resolveCxLineAnswer([], [], '2. c'), 'C');
			assert.equal(helpers.resolveCxLineAnswer([], [], ' 4 - E '), 'E');
			assert.equal(helpers.resolveCxLineAnswer([], [], ''), undefined);
			assert.equal(helpers.resolveCxLineAnswer([], [], 'AB'), undefined);
			assert.equal(helpers.resolveCxLineAnswer([], [], '选项文本'), undefined);
		});

		await test('答案解析：[图片N] 与图片 URL 映射为第二组字母', () => {
			const { root, titles, cleanup } = mountFixture({
				rows: 2,
				first: ['image', 'image'],
				second: ['image', 'image', 'text'],
				rowLetters: ['A', 'B', 'C']
			});
			try {
				const secondImages = $qsa<HTMLImageElement>(root, '.secondUlList img').map((img) => img.src);
				assert.equal(secondImages.length, 2);
				/** titles 顺序：题干 → 第一组 → 第二组；[图片N] 编号按该顺序 */
				const t = titles();
				assert.equal(helpers.resolveCxLineAnswer(t, secondImages, '1-[图片3]'), 'A');
				assert.equal(helpers.resolveCxLineAnswer(t, secondImages, '2-[图片4]'), 'B');
				/** 第二组没有的图片无法映射 */
				assert.equal(helpers.resolveCxLineAnswer(t, secondImages, '1-[图片1]'), undefined);
				assert.equal(helpers.resolveCxLineAnswer(t, secondImages, '1-[图片9]'), undefined);
				/** 答案直接给图片 URL */
				assert.equal(helpers.resolveCxLineAnswer(t, secondImages, secondImages[1]), 'B');
			} finally {
				cleanup();
			}
		});

		await test('候选组：AI 原生数组 / 分隔符 / JSON / 合并字母串 / 空白分隔', () => {
			const info = (results: any[]) => ({ name: 'n', results });
			const answerOf = (i: any) =>
				[...helpers.collectCxLineAnswerGroups(i, 3, ['===', '#', '---', '###', '|', ';', '；'])].map((group) => [
					...group
				]);
			assert.deepEqual(answerOf(aiInfo(['B', 'A', 'D']))[0], ['B', 'A', 'D']);
			assert.ok(answerOf(bankInfo('B#A#D')).some((g) => g.join(',') === 'B,A,D'));
			assert.ok(answerOf(bankInfo('["B","A","D"]')).some((g) => g.join(',') === 'B,A,D'));
			assert.ok(answerOf(bankInfo('BAD')).some((g) => g.join(',') === 'B,A,D'));
			assert.ok(answerOf(bankInfo('1-B 2-A 3-D')).some((g) => g.join(',') === '1-B,2-A,3-D'));
			/** 数量不符的候选被丢弃 */
			assert.deepEqual(answerOf(bankInfo('B#A')), []);
			assert.deepEqual(answerOf(bankInfo('')), []);
			/** 多结果逐条对应 */
			assert.ok(
				answerOf(
					info([
						{ question: 'q', answer: 'B' },
						{ question: 'q', answer: 'A' },
						{ question: 'q', answer: 'D' }
					])
				).some((g) => g.join(',') === 'B,A,D')
			);
		});

		await test('干净态：完整写入后 select 值、选中态、chosen 文本三态一致', () => {
			const { root, selects, labels, values, cleanup } = mountFixture();
			try {
				selects().forEach((select, index) =>
					assert.ok(helpers.writeCxLineSelection(select, ['B', 'A', 'D', 'C'][index]))
				);
				assert.deepEqual(values(), ['B', 'A', 'D', 'C']);
				assert.deepEqual(labels(), ['B', 'A', 'D', 'C']);
				selects().forEach((select, index) =>
					assert.ok(helpers.verifyCxLineSelection(select, ['B', 'A', 'D', 'C'][index]))
				);
				selects().forEach((select) => {
					const selected = Array.from(select.options).filter((option) => option.selected);
					assert.equal(selected.length, 1);
					assert.ok(selected[0].hasAttribute('selected'));
					assert.equal(select.getAttribute('value'), selected[0].value);
				});
			} finally {
				cleanup();
			}
		});

		await test('写入派发 change 事件（取自元素所在文档，跨 realm 安全）', () => {
			const { selects, cleanup } = mountFixture();
			try {
				let events = 0;
				selects()[0].addEventListener('change', () => events++);
				helpers.writeCxLineSelection(selects()[0], 'C');
				assert.equal(events, 1);
			} finally {
				cleanup();
			}
		});

		await test('写入不存在的字母返回 false，且不改动下拉框', () => {
			const { selects, values, cleanup } = mountFixture();
			try {
				const before = values();
				assert.equal(helpers.writeCxLineSelection(selects()[0], 'Z'), false);
				assert.deepEqual(values(), before);
			} finally {
				cleanup();
			}
		});

		await test('反向验证：选中态变脏后仅写属性不改变提交值（修复前的缺陷）', () => {
			const { root, selects, labels, values, collected, cleanup } = mountFixture();
			try {
				/** 用户点选过第 1 行（chosen 只改 option.selected，属性保持 A） */
				(root.ownerDocument.defaultView as any).userPick(0, 'B');
				legacyAttributeOnlyWrite(root, ['C', 'C', 'C', 'C']);
				/** 文本显示新字母，但 select 提交值仍是旧值 —— 这正是「显示对、提交没变」 */
				assert.deepEqual(labels(), ['C', 'C', 'C', 'C']);
				assert.equal(values()[0], 'B', '已变脏的行仅写属性不改变提交值');
				assert.deepEqual([...collected()], ['B', 'C', 'C', 'C'], '页面收集器读到的仍是旧值');
				/** 修复后的写入方式必须真正改变提交值 */
				selects().forEach((select) => helpers.writeCxLineSelection(select, 'C'));
				assert.deepEqual(values(), ['C', 'C', 'C', 'C']);
				assert.deepEqual(collected(), ['C', 'C', 'C', 'C']);
			} finally {
				cleanup();
			}
		});

		await test('回读校验：chosen 文本被改回旧值时判为未生效', () => {
			const { selects, cleanup } = mountFixture();
			try {
				const select = selects()[0];
				helpers.writeCxLineSelection(select, 'B');
				assert.ok(helpers.verifyCxLineSelection(select, 'B'));
				select.parentElement!.querySelector('.chosen-single span')!.textContent = 'A';
				assert.equal(helpers.verifyCxLineSelection(select, 'B'), false);
				assert.equal(helpers.isCxLineRowConsistent(select), false);
			} finally {
				cleanup();
			}
		});

		await test('默认态判定：未作答行选中首项，已选择行不算默认态', () => {
			const { root, selects, cleanup } = mountFixture();
			try {
				assert.ok(helpers.isCxLineDefaultSelection(selects()[0]));
				(root.ownerDocument.defaultView as any).userPick(0, 'C');
				assert.equal(helpers.isCxLineDefaultSelection(selects()[0]), false);
			} finally {
				cleanup();
			}
		});

		await test('章节答题器把题型码 11 路由到连线题分支并真实写入', async () => {
			const { root, titles, values, collected, cleanup } = mountFixture();
			try {
				const result = await helpers.__chapterWork(makeCtx(root, titles(), [bankInfo('B#A#D#C')]));
				assert.equal(result.finish, true);
				assert.deepEqual(values(), ['B', 'A', 'D', 'C']);
				assert.deepEqual(collected(), ['B', 'A', 'D', 'C']);
			} finally {
				cleanup();
			}
		});

		await test('脏态下章节答题器仍能写入并被页面收集器正确收集', async () => {
			const { root, titles, collected, cleanup } = mountFixture();
			try {
				(root.ownerDocument.defaultView as any).userPick(0, 'D');
				const result = await helpers.__chapterWork(makeCtx(root, titles(), [bankInfo('B#A#D#C')]));
				assert.equal(result.finish, true);
				assert.deepEqual(collected(), ['B', 'A', 'D', 'C']);
			} finally {
				cleanup();
			}
		});

		await test('行号前缀答案（1-B 2-A 3-D 4-C）可解析并写入', async () => {
			const { root, titles, collected, cleanup } = mountFixture();
			try {
				const result = await helpers.__chapterWork(makeCtx(root, titles(), [bankInfo('1-B 2-A 3-D 4-C')]));
				assert.equal(result.finish, true);
				assert.deepEqual(collected(), ['B', 'A', 'D', 'C']);
			} finally {
				cleanup();
			}
		});

		await test('AI 原生答案数组按行写入', async () => {
			const { root, titles, collected, cleanup } = mountFixture();
			try {
				const result = await helpers.__chapterWork(makeCtx(root, titles(), [aiInfo(['C', 'D', 'A', 'B'])]));
				assert.equal(result.finish, true);
				assert.deepEqual(collected(), ['C', 'D', 'A', 'B']);
			} finally {
				cleanup();
			}
		});

		await test('图片连线题：[图片N] 答案映射到第二组字母后写入', async () => {
			const { root, titles, collected, cleanup } = mountFixture({
				rows: 2,
				first: ['image', 'image'],
				second: ['image', 'image'],
				rowLetters: ['A', 'B']
			});
			try {
				/** titles 顺序：题干 → 第一组 → 第二组；[图片3]、[图片4] 是第二组的两张图 */
				const result = await helpers.__chapterWork(makeCtx(root, titles(), [aiInfo(['1-[图片4]', '2-[图片3]'])]));
				assert.equal(result.finish, true);
				assert.deepEqual(collected(), ['B', 'A']);
			} finally {
				cleanup();
			}
		});

		await test('答案数量与行数不符时不写入，交给随机兜底', async () => {
			const { root, titles, collected, cleanup } = mountFixture();
			try {
				const before = collected();
				const result = await helpers.__chapterWork(makeCtx(root, titles(), [bankInfo('B#A')]));
				assert.equal(result.finish, true, '随机兜底应保证本题可完成');
				assert.equal(collected().length, 4);
				assert.ok(collected().every((letter: string) => ['A', 'B', 'C', 'D'].includes(letter)));
				assert.ok(capturedLogs.some((line) => line.includes('连线题') && line.includes('随机作答')));
				assert.ok(before.length === 4);
			} finally {
				cleanup();
			}
		});

		await test('答案字母不在该行真实选项内时不写入，交给随机兜底', async () => {
			const { root, titles, collected, cleanup } = mountFixture();
			try {
				const result = await helpers.__chapterWork(makeCtx(root, titles(), [bankInfo('Z#Y#X#W')]));
				assert.equal(result.finish, true);
				assert.ok(collected().every((letter: string) => ['A', 'B', 'C', 'D'].includes(letter)));
			} finally {
				cleanup();
			}
		});

		await test('无可解析答案时随机兜底只补默认态行，不顶替已有答案', async () => {
			const { root, titles, collected, cleanup } = mountFixture();
			try {
				/** 用户已手动选择第 2 行为 C */
				(root.ownerDocument.defaultView as any).userPick(1, 'C');
				const result = await helpers.__chapterWork(makeCtx(root, titles(), []));
				assert.equal(result.finish, true);
				assert.equal(collected()[1], 'C', '已有答案的行不得被随机覆盖');
			} finally {
				cleanup();
			}
		});

		await test('重复运行不顶替已由脚本确认写入的行', async () => {
			const { root, titles, collected, cleanup } = mountFixture();
			try {
				const ctx = makeCtx(root, titles(), [bankInfo('B#A#D#C')]);
				assert.equal((await helpers.__chapterWork(ctx)).finish, true);
				assert.deepEqual(collected(), ['B', 'A', 'D', 'C']);
				/** 第二次运行题库不可用：已确认行不得被随机顶替 */
				const again = makeCtx(root, titles(), []);
				assert.equal((await helpers.__chapterWork(again)).finish, true);
				assert.deepEqual(collected(), ['B', 'A', 'D', 'C']);
			} finally {
				cleanup();
			}
		});

		await test('回读不一致时返回 finish:false 并告警，不误报完成', async () => {
			const { root, titles, cleanup } = mountFixture();
			try {
				capturedWarns.length = 0;
				capturedMessages.length = 0;
				/** 页面在写入后把 chosen 文本改回旧值，模拟显示层被覆盖 */
				const scope = helpers.getCxLineScope(root)!;
				const boxes = helpers.getCxLineSelects(scope);
				const observers: (() => void)[] = [];
				boxes.forEach((box) => {
					const observer = () => {
						box.parentElement!.querySelector('.chosen-single span')!.textContent = 'A';
					};
					observers.push(observer);
					box.addEventListener('change', observer);
				});
				try {
					const result = await helpers.__chapterWork(makeCtx(root, titles(), [bankInfo('B#A#D#C')]));
					assert.equal(result.finish, false);
					assert.ok(result.error?.includes('回读不一致'));
					assert.ok(capturedMessages.some((line) => line.includes('回读不一致')));
				} finally {
					boxes.forEach((box, index) => box.removeEventListener('change', observers[index]));
				}
			} finally {
				cleanup();
			}
		});

		await test('形态不符（无下拉框）只告警不写入', async () => {
			const host = document.createElement('section');
			host.innerHTML =
				'<div class="TiMu newTiMu" data="11"><div class="Zy_TItle clearfix"><i>1</i></div>' +
				'<input type="hidden" name="answer1" id="answer1">' +
				'<input type="hidden" id="answertype1" name="answertype1" value="11"></div>';
			document.body.append(host);
			const root = host.querySelector<HTMLElement>('.TiMu')!;
			try {
				capturedWarns.length = 0;
				capturedMessages.length = 0;
				const result = await helpers.__chapterWork(makeCtx(root, [], [bankInfo('B#A#D#C')]));
				assert.equal(result.finish, false);
				assert.ok(result.error?.includes('形态与已采集结构不符'));
				assert.ok(capturedMessages.some((line) => line.includes('形态与已采集结构不符')));
			} finally {
				host.remove();
			}
		});

		await test('题型码读不出时回退题根 data 属性（防御性兜底）', async () => {
			const { root, titles, collected, cleanup } = mountFixture();
			try {
				/** 隐藏题型框值被清空，题根 data 仍为 11 */
				root.querySelector<HTMLInputElement>('input[id^="answertype"]')!.value = '';
				const result = await helpers.__chapterWork(makeCtx(root, titles(), [bankInfo('B#A#D#C')]));
				assert.equal(result.finish, true);
				assert.deepEqual(collected(), ['B', 'A', 'D', 'C']);
			} finally {
				cleanup();
			}
		});

		await test('修复版在两种 jQuery 形态下都能正确提交（含脏态行）', async () => {
			for (const migrate of [true, false]) {
				migrateLoaded = migrate;
				const { root, titles, collected, cleanup } = mountFixture();
				try {
					(root.ownerDocument.defaultView as any).userPick(0, 'D');
					const result = await helpers.__chapterWork(makeCtx(root, titles(), [bankInfo('B#A#D#C')]));
					assert.equal(result.finish, true, `修复版必须完成连线题（migrate=${migrate}）`);
					assert.deepEqual([...collected()], ['B', 'A', 'D', 'C'], `提交值必须等于答案（migrate=${migrate}）`);
				} finally {
					cleanup();
				}
			}
			migrateLoaded = true;
		});

		await test('反向验证：注入「仅属性写入」缺陷后，脏态下不得完成连线题', async () => {
			const broken = loadLineSource((source) => {
				const legacy = [
					'\tconst option = Array.from(box.options).find((item) => item.value === letter);',
					'\tif (!option) return false;',
					"\tbox.querySelector('option[selected]')?.removeAttribute('selected');",
					"\toption.setAttribute('selected', '');",
					"\tconst label = box.parentElement?.querySelector('.chosen-single span');",
					'\tif (label) label.textContent = letter;',
					'\treturn true;',
					'}'
				];
				/** 按行定位，兼容 CRLF / LF 两种换行符 */
				const lines = source.split(/\r?\n/);
				const start = lines.findIndex((line) => line.startsWith('function writeCxLineSelection('));
				const end = lines.findIndex((line, index) => index > start && line === '}');
				if (start < 0 || end < 0) throw new Error('writeCxLineSelection 未找到，无法注入缺陷');
				return [...lines.slice(0, start + 1), ...legacy, ...lines.slice(end)].join('\n');
			});
			for (const migrate of [true, false]) {
				migrateLoaded = migrate;
				const { root, titles, collected, cleanup } = mountFixture();
				try {
					(root.ownerDocument.defaultView as any).userPick(0, 'D');
					const result = await broken.__chapterWork(makeCtx(root, titles(), [bankInfo('B#A#D#C')]));
					assert.equal(result.finish, false, `缺陷版本不得完成连线题（migrate=${migrate}）`);
					assert.notEqual(collected()[0], 'B', `缺陷版本不得把答案写进提交值（migrate=${migrate}）`);
				} finally {
					cleanup();
				}
			}
			migrateLoaded = true;
		});
	} finally {
		sourceCore.$.sleep = originalSleep;
	}
	console.log(`CX line: ${checks} scenarios passed.`);
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
