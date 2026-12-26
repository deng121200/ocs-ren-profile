import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import ts from 'typescript';
import { $qs, $qsa } from 'easy-us';
import { readCXQuestionTypeCode } from '../packages/scripts/src/utils/cx-question-type';
import * as sourceCore from '../packages/core/src';
import { extractTextWithImages } from '../packages/scripts/src/utils/work';

/**
 * 作业/考试整卷（新版骨架）离线验证。
 *
 * DOM 结构取自 2026-12-15 真机采集的整卷「做作业」页（addStudentWorkNewWeb，
 * .scratch/probe-workApi.html）：题根为 div.singleQuesId > div.TiMu[data]，
 * 旧版选择器（.questionLi / .answerBg / .line_answer / .reading_answer）在该页命中数全部为 0。
 *
 * 页面行为按采集到的页面脚本等价实现：
 *   addChoice(obj)           单选：清空同题其他项后选中；写 #answer<qid>
 *   addMultipleChoice(obj)   多选：只切换自身；写 #answer<qid>
 *   addcheck(id)             测评题：延迟把已选 checkbox 值写入 #answer<id>
 *   setConnLineAnswer()      按 li.lineOption[index] 排序收集 select 的值
 */

const capturedLogs: string[] = [];
const capturedWarns: string[] = [];
const capturedMessages: string[] = [];

const WORK_EXAM_DEPS = [
	'getQuestionType',
	'getCxExamChoiceOptions',
	'isCxExamOptionSelected',
	'getCxExamBlankFields',
	'isCxExamBlankFilled',
	'cxExamChoiceHandle',
	'cxExamBlankHandle',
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
	'buildGroupOptionsText',
	'getCxLineScope',
	'getCxLineSelects',
	'resolveCxLineAnswer',
	'collectCxLineAnswerGroups',
	'writeCxLineSelection',
	'verifyCxLineSelection',
	'isCxLineRowConsistent',
	'isCxLineDefaultSelection',
	'lineHandle',
	'getEvaluationOptionEntries',
	'isEvaluationQuestionRoot',
	'getEvaluationSelectLimit',
	'getEvaluationAnswerInput',
	'isEvaluationOptionSelected',
	'evaluationHandle',
	'warnUnknownCXQuestionType'
];

/** 提取整卷答题器真实的 work 回调与全部模块级实现 */
function loadWorkExamSource(mutate?: (source: string) => string) {
	const filename = path.resolve(__dirname, '../packages/scripts/src/projects/cx.ts');
	const source = mutate ? mutate(fs.readFileSync(filename, 'utf8')) : fs.readFileSync(filename, 'utf8');
	const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);

	const declarations = ast.statements
		.filter(
			(node): node is ts.FunctionDeclaration =>
				ts.isFunctionDeclaration(node) && WORK_EXAM_DEPS.includes(node.name?.text || '')
		)
		.map((node) => node.getText(ast).replace(/^export\s+/, ''));
	assert.equal(declarations.length, WORK_EXAM_DEPS.length, '整卷实现必须全部保留为顶层函数');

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

	const moduleConsts = ast.statements
		.filter(ts.isVariableStatement)
		.flatMap((statement) => [...statement.declarationList.declarations])
		.filter((declaration) =>
			['unknownCXQuestionTypeNotified', 'cxLineConfirmedSelects'].includes(declaration.name.getText(ast))
		)
		.map(
			(declaration) => 'const ' + declaration.name.getText(ast) + ' = ' + declaration.initializer!.getText(ast) + ';'
		);
	assert.equal(moduleConsts.length, 2, '未识别题型集合与连线已确认集合必须保留为模块级常量');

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
	const workOrExamWork = workCallbacks[0];
	assert.match(workOrExamWork, /cxExamChoiceHandle/, '整卷答题器必须保留新版客观题分支');
	assert.match(workOrExamWork, /cxExamBlankHandle/, '整卷答题器必须保留新版填空题分支');
	assert.match(workOrExamWork, /groupHandle/, '整卷答题器必须保留题组分支');
	assert.match(workOrExamWork, /lineHandle/, '整卷答题器必须保留连线题分支');

	const compiled = ts.transpileModule(
		moduleConsts.join('\n') +
			'\n' +
			kindLabels.join('\n') +
			'\n' +
			declarations.join('\n') +
			'\nconst __workOrExamWork = ' +
			workOrExamWork +
			';\nglobalThis.__workExam = { getQuestionType, getCxExamChoiceOptions, isCxExamOptionSelected, getCxExamBlankFields, isCxExamBlankFilled, cxExamChoiceHandle, cxExamBlankHandle, groupHandle, lineHandle, evaluationHandle, isEvaluationQuestionRoot, warnUnknownCXQuestionType, __workOrExamWork };',
		{ compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }
	).outputText;

	const context: any = {
		$,
		$qs,
		$qsa,
		console,
		document,
		extractTextWithImages,
		splitAnswer: sourceCore.splitAnswer,
		resolveJudgement: sourceCore.resolveJudgement,
		getOrderByChar: sourceCore.getOrderByChar,
		readCXQuestionTypeCode,
		createDefaultQuestionResolver: sourceCore.createDefaultQuestionResolver,
		$console: {
			log: (...args: any[]) => capturedLogs.push(args.join(' ')),
			warn: (...args: any[]) => capturedWarns.push(args.join(' ')),
			error: (...args: any[]) => capturedWarns.push(args.join(' '))
		},
		$message: { warn: (attrs: any) => capturedMessages.push(String(attrs?.content ?? attrs)) },
		CommonProject: {
			scripts: {
				settings: {
					cfg: { 'randomWork-choice': false, 'randomWork-completeTexts-textarea': '随机文案一\n随机文案二' }
				}
			}
		}
	};
	context.globalThis = context;
	vm.runInNewContext(compiled, context);
	return context.__workExam as {
		getQuestionType: (val: number) => string | undefined;
		getCxExamChoiceOptions: (root?: HTMLElement) => { letter: string; li: HTMLElement; text: string }[];
		isCxExamOptionSelected: (li?: HTMLElement) => boolean;
		getCxExamBlankFields: (root?: HTMLElement) => { textarea?: HTMLTextAreaElement; editorBody?: HTMLElement }[];
		isCxExamBlankFilled: (field: any) => boolean;
		cxExamChoiceHandle: (infos: any[], root: any, ctx: any, type: string) => Promise<any>;
		cxExamBlankHandle: (infos: any[], root: any, ctx: any) => Promise<any>;
		groupHandle: (infos: any[], items: HTMLElement[], separators?: string[], kind?: string) => Promise<any>;
		lineHandle: (infos: any[], ctx: any) => Promise<any>;
		evaluationHandle: (infos: any[], root?: HTMLElement, ctx?: any) => Promise<any>;
		isEvaluationQuestionRoot: (root?: HTMLElement) => boolean;
		warnUnknownCXQuestionType: (code: number) => void;
		__workOrExamWork: (ctx: any) => Promise<{ finish: boolean; error?: string }>;
	};
}
/* ───────────────────────── fixtures ───────────────────────── */

/** 客观题选项 li（新版整卷形态：li[onclick] > label > span.num_option[data] + a.after） */
function choiceLis(id: string, options: string[], multiple = false) {
	return options
		.map((text, index) => {
			const letter = String.fromCharCode(65 + index);
			return (
				'<li onclick="' +
				(multiple ? 'addMultipleChoice(this);' : 'addChoice(this);') +
				'" qid="' +
				id +
				'" qtype="' +
				(multiple ? '1' : '0') +
				'" questionId="' +
				id +
				'">' +
				'<label class="fl before"><span data="' +
				letter +
				'" class="num_option' +
				(multiple ? '_dx' : '') +
				' choice' +
				id +
				'">' +
				letter +
				'</span></label>' +
				'<a href="javascript:void(0);" class="fl after"><p><span>' +
				text +
				'</span></p></a>' +
				'</li>'
			);
		})
		.join('');
}

/** 单选/多选题 */
function buildChoiceFixture(id: string, typeCode: string, options: string[]) {
	const multiple = typeCode === '1';
	return (
		'<div class="singleQuesId" id="question' +
		id +
		'" data="' +
		id +
		'">' +
		'<div class="TiMu newTiMu" data="' +
		typeCode +
		'">' +
		'<div class="Zy_TItle clearfix"><i class="fl">1</i>' +
		'<div class="clearfix font-cxsecret fontLabel"><span class="newZy_TItle">' +
		(multiple ? '【多选题】' : '【单选题】') +
		'</span><p><span>Choose the best answer.</span></p></div></div>' +
		'<div class="clearfix"><ul class="Zy_ulTop w-top fl">' +
		choiceLis(id, options, multiple) +
		'</ul>' +
		'<input type="hidden" name="answer' +
		id +
		'" id="answer' +
		id +
		'" value="">' +
		'<input type="hidden" id="answertype' +
		id +
		'" name="answertype' +
		id +
		'" data="' +
		id +
		'" value="' +
		typeCode +
		'">' +
		'</div></div></div>'
	);
}

/** 判断题：选项字母是 A/B，data 是 true/false 语义锚点 */
function buildJudgementFixture(id: string) {
	const li = (letter: string, data: string, text: string) =>
		'<li onclick="addChoice(this);" qid="' +
		id +
		'" qtype="3" questionId="' +
		id +
		'">' +
		'<label class="fl before"><span data="' +
		data +
		'" class="num_option choice' +
		id +
		'">' +
		letter +
		'</span></label>' +
		'<a href="javascript:void(0);" class="fl after"><p><span>' +
		text +
		'</span></p></a>' +
		'</li>';
	return (
		'<div class="singleQuesId" id="question' +
		id +
		'" data="' +
		id +
		'">' +
		'<div class="TiMu newTiMu" data="3">' +
		'<div class="Zy_TItle clearfix"><i class="fl">1</i>' +
		'<div class="clearfix fontLabel"><span class="newZy_TItle">【判断题】</span><p><span>Judge the statement.</span></p></div></div>' +
		'<div class="clearfix"><ul class="Zy_ulTop w-top fl">' +
		li('A', 'true', '对') +
		li('B', 'false', '错') +
		'</ul>' +
		'<input type="hidden" name="answer' +
		id +
		'" id="answer' +
		id +
		'" value="">' +
		'<input type="hidden" id="answertype' +
		id +
		'" name="answertype' +
		id +
		'" data="' +
		id +
		'" value="3">' +
		'</div></div></div>'
	);
}

/** 填空题：整卷形态为可写输入框（提交时页面按 answerEditor 收集） */
function buildBlankFixture(id: string, blanks = 2) {
	const fields = Array.from({ length: blanks }, (_, index) => {
		return (
			'<div class="eidtDiv"><textarea id="answerEditor' +
			id +
			(index + 1) +
			'" name="answerEditor' +
			id +
			(index + 1) +
			'"></textarea></div>'
		);
	}).join('');
	return (
		'<div class="singleQuesId" id="question' +
		id +
		'" data="' +
		id +
		'">' +
		'<div class="TiMu newTiMu" data="4">' +
		'<div class="Zy_TItle clearfix"><i class="fl">1</i>' +
		'<div class="clearfix fontLabel"><span class="newZy_TItle">【填空题】</span><p><span>Fill in the blanks.</span></p></div></div>' +
		'<div class="clearfix">' +
		fields +
		'<input type="hidden" name="answer' +
		id +
		'" id="answer' +
		id +
		'" value="">' +
		'<input type="hidden" id="answertype' +
		id +
		'" name="answertype' +
		id +
		'" data="' +
		id +
		'" value="4">' +
		'</div></div></div>'
	);
}

/** 听力题组（与章节测验同构的真机采集结构） */
function buildGroupFixture(id: string, subQuestions: { stem: string; options: string[] }[]) {
	const items = subQuestions
		.map((sub, index) => {
			const qid = id + 'item' + index;
			return (
				'<div class="readCompreHensionItem">' +
				'<input type="hidden" name="readCompreHension-childType" value="0" />' +
				'<input type="hidden" name="readCompreHension-childId" value="item' +
				index +
				'" />' +
				'<div class="clear"><i class="index">(' +
				(index + 1) +
				') [单选题]</i>' +
				'<div class="clearfix"><p><span>' +
				sub.stem +
				'</span></p></div></div>' +
				'<input type="hidden" id="answer' +
				qid +
				'" name="answer' +
				qid +
				'" value="" data="' +
				id +
				'" />' +
				'<ul class="Cy_ulTop choice Zy_ulTop readingItem' +
				id +
				'" itemId="item' +
				index +
				'" data="' +
				qid +
				'" qtype="0">' +
				choiceLis(qid, sub.options) +
				'</ul></div>'
			);
		})
		.join('');
	return (
		'<div class="singleQuesId" id="question' +
		id +
		'" data="' +
		id +
		'">' +
		'<div class="TiMu newTiMu" data="19">' +
		'<div class="Zy_TItle clearfix"><i class="fl">1</i>' +
		'<div class="clearfix fontLabel"><span class="newZy_TItle">【听力题】</span>' +
		'<p><span>Listen and choose.</span></p></div></div>' +
		'<div class="clearfix"><div class="readComprehensionQues" data="' +
		id +
		'"><div class="readcomprehension_content">' +
		items +
		'</div></div></div>' +
		'<input type="hidden" id="answertype' +
		id +
		'" name="answertype' +
		id +
		'" data="' +
		id +
		'" value="19">' +
		'</div></div>'
	);
}

/** 连线题（与章节测验同构的真机结构） */
function buildLineFixture(id: string, rows: number, rowLetters: string[]) {
	const firstItems = Array.from(
		{ length: rows },
		(_, index) =>
			'<li><i class="fl">' + (index + 1) + '、</i><div><a><p><span>第一组 ' + (index + 1) + '</span></p></a></div></li>'
	).join('');
	const secondItems = rowLetters
		.map(
			(letter, index) =>
				'<li><i class="fl">' + letter + '、</i><div><a><p><span>第二组 ' + (index + 1) + '</span></p></a></div></li>'
		)
		.join('');
	const rowItems = Array.from({ length: rows }, (_, index) => {
		const options = rowLetters
			.map((letter, optionIndex) =>
				optionIndex === 0
					? '<option value="' + letter + '" selected="">' + letter + '</option>'
					: '<option value="' + letter + '">' + letter + '</option>'
			)
			.join('');
		return (
			'<li index="' +
			(index + 1) +
			'" class="lineOption">' +
			'<span class="matchNum">' +
			(index + 1) +
			'</span><span class="matchLine"></span>' +
			'<span class="matchSelect fl"><select id="select_' +
			(index + 1) +
			'" name="dept" class="dept_select" style="display: none;">' +
			options +
			'</select>' +
			'<div class="chosen-container chosen-container-single"><a class="chosen-single"><span></span><div><b></b></div></a></div>' +
			'</span></li>'
		);
	}).join('');
	return (
		'<div class="singleQuesId" id="question' +
		id +
		'" data="' +
		id +
		'">' +
		'<div class="TiMu newTiMu" data="11">' +
		'<div class="Zy_TItle clearfix"><i class="fl">1</i><div class="clearfix fontLabel"><span class="newZy_TItle">【连线题】</span><p><span>Match the items.</span></p></div></div>' +
		'<div id="connLine_' +
		id +
		'" class="matching beautiSelect">' +
		'<ul class="ulTop firstUlList"><li class="groupTitile">第一组数据</li>' +
		firstItems +
		'</ul>' +
		'<ul class="ulTop secondUlList"><li class="groupTitile">第二组数据</li>' +
		secondItems +
		'</ul>' +
		'<ul class="ulTop thirdUlList"><li class="groupTitile">连线答案</li>' +
		rowItems +
		'</ul>' +
		'</div>' +
		'<input type="hidden" name="answer' +
		id +
		'" id="answer' +
		id +
		'" value="">' +
		'<input type="hidden" id="answertype' +
		id +
		'" name="answertype' +
		id +
		'" data="' +
		id +
		'" value="11">' +
		'</div></div>'
	);
}

/** 测评题（21） */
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
				'<a href="javascript:void(0);" class="fl after"><p><span>' +
				text +
				'</span></p></a>' +
				'<div class="clear"></div></li>'
			);
		})
		.join('');
	return (
		'<div class="singleQuesId" id="question' +
		id +
		'" data="' +
		id +
		'">' +
		'<div class="TiMu newTiMu" data="21">' +
		'<div class="Zy_TItle clearfix"><i class="fl">1</i><div class="clearfix fontLabel"><span class="newZy_TItle">【测评题】</span><span class="spanYellow">最多选 ' +
		selectNum +
		' 项 </span><p><span>Self assessment.</span></p></div></div>' +
		'<div class="clearfix"><ul class="Zy_ulTop w-top fl">' +
		lis +
		'</ul>' +
		'<input type="hidden" name="answer' +
		id +
		'" id="answer' +
		id +
		'" value="">' +
		'<input type="hidden" id="answertype' +
		id +
		'" name="answertype' +
		id +
		'" data="' +
		id +
		'" value="21">' +
		'<input type="hidden" id="selectNum' +
		id +
		'" value="' +
		selectNum +
		'">' +
		'</div></div></div>'
	);
}
/* ───────────────────────── 页面行为等价实现 ───────────────────────── */

interface PageState {
	blocked: number;
	afterClicks: number;
}

/** 整卷页 addChoice / addMultipleChoice / addcheck / setConnLineAnswer 等价实现 */
function installExamPage(host: HTMLElement): PageState {
	const doc = host.ownerDocument;
	const win = doc.defaultView as any;
	const state: PageState = { blocked: 0, afterClicks: 0 };

	win.addChoice = (li: HTMLElement) => {
		const qid = li.getAttribute('qid')!;
		const marker = li.querySelector<HTMLElement>('.num_option')!;
		const siblings = Array.from(host.querySelectorAll<HTMLElement>('li[qid="' + qid + '"] .num_option'));
		if (marker.classList.contains('check_answer')) {
			marker.classList.remove('check_answer');
		} else {
			siblings.forEach((el) => el.classList.remove('check_answer'));
			marker.classList.add('check_answer');
		}
		const answerInput = host.querySelector<HTMLInputElement>('#answer' + qid);
		if (answerInput) {
			answerInput.value = siblings
				.filter((el) => el.classList.contains('check_answer'))
				.map((el) => el.getAttribute('data'))
				.join('');
		}
	};

	win.addMultipleChoice = (li: HTMLElement) => {
		const qid = li.getAttribute('qid')!;
		const marker = li.querySelector<HTMLElement>('.num_option_dx')!;
		marker.classList.toggle('check_answer_dx');
		const siblings = Array.from(host.querySelectorAll<HTMLElement>('li[qid="' + qid + '"] .num_option_dx'));
		const answerInput = host.querySelector<HTMLInputElement>('#answer' + qid);
		if (answerInput) {
			answerInput.value = siblings
				.filter((el) => el.classList.contains('check_answer_dx'))
				.map((el) => el.getAttribute('data'))
				.join('');
		}
	};

	win.checkEvaluationSelectNum = (el: HTMLElement) => {
		const li = el.closest('li')!;
		const wtop = el.closest('.w-top') as HTMLElement;
		const quesId = li.getAttribute('data')!;
		const checkedNum = wtop.querySelectorAll('li.Hover').length;
		const selectNum = parseInt((doc.getElementById('selectNum' + quesId) as HTMLInputElement).value || '0', 10);
		if (checkedNum >= selectNum && !li.classList.contains('Hover')) {
			state.blocked++;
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

	const syncHover = (ul: HTMLElement) => {
		Array.from(ul.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).forEach((input) => {
			input.closest('li')!.classList.toggle('Hover', input.checked);
		});
	};

	/** 测评题：li 点击先跑 prefunction，再切换 checkbox 并触发 addcheck */
	Array.from(host.querySelectorAll<HTMLElement>('li[prefunction]')).forEach((li) => {
		li.addEventListener('click', (event) => {
			const target = event.target as HTMLElement;
			const prefunction = li.getAttribute('prefunction') || '';
			if (prefunction && !win[prefunction](target)) return;
			state.afterClicks++;
			const input = li.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
			input.checked = !input.checked;
			syncHover(li.closest('ul')!);
			win.addcheck(li.getAttribute('data')!);
		});
	});

	host.addEventListener('click', (event) => {
		const li = (event.target as HTMLElement).closest?.('li[qid]') as HTMLElement | null;
		if (!li || !host.contains(li) || li.hasAttribute('prefunction')) return;
		const onclick = li.getAttribute('onclick') || '';
		if (onclick.includes('addMultipleChoice')) win.addMultipleChoice(li);
		else if (onclick.includes('addChoice')) win.addChoice(li);
	});

	/** chosen 初始化：按 option[selected] 属性同步 option.selected 与显示文本 */
	Array.from(host.querySelectorAll<HTMLSelectElement>('select.dept_select')).forEach((select) => {
		const selected = Array.from(select.options).find((option) => option.selected);
		const label = select.parentElement?.querySelector('.chosen-single span');
		if (label) label.textContent = selected?.value ?? '';
		select.style.display = 'none';
	});

	/** 连线题提交收集：按 li.lineOption[index] 排序读 select 的值（页面读 attr('value')，等价于当前值） */
	win.setConnLineAnswer = () => {
		const input = host.querySelector<HTMLInputElement>('input[name^="answertype"][value="11"]');
		if (!input) return '';
		const selects = Array.from(input.parentElement!.querySelectorAll<HTMLSelectElement>('.thirdUlList select'));
		const answer = selects
			.map((select) => ({
				name: select.closest('.lineOption')?.getAttribute('index'),
				content: select.getAttribute('value') ?? select.value
			}))
			.sort((a, b) => Number(a.name) - Number(b.name));
		const target = input.previousElementSibling as HTMLInputElement;
		target.value = JSON.stringify(answer);
		return target.value;
	};

	return state;
}

/* ───────────────────────── 测试工具 ───────────────────────── */

const $ = sourceCore.$;
const helpers = loadWorkExamSource();
let checks = 0;

async function test(name: string, run: () => void | Promise<void>) {
	await run();
	checks++;
	console.log('PASS ' + name);
}

function mount(html: string, id: string) {
	const host = document.createElement('section');
	host.innerHTML = html;
	document.body.append(host);
	const page = installExamPage(host);
	const root = host.querySelector<HTMLElement>('.TiMu')!;
	return {
		host,
		root,
		page,
		answer: () => (host.querySelector<HTMLInputElement>('#answer' + id) as HTMLInputElement)?.value ?? '',
		answerOf: (qid: string) => (host.querySelector<HTMLInputElement>('#answer' + qid) as HTMLInputElement)?.value ?? '',
		selectedLetters: () =>
			Array.from(root.querySelectorAll<HTMLElement>('li[qid="' + id + '"]'))
				.filter((li) =>
					Array.from(li.querySelectorAll('.num_option, .num_option_dx')).some(
						(el) => el.classList.contains('check_answer') || el.classList.contains('check_answer_dx')
					)
				)
				.map((li) => li.querySelector<HTMLElement>('.num_option, .num_option_dx')!.getAttribute('data')),
		elements: () => ({
			type: Array.from(root.querySelectorAll<HTMLInputElement>('input[id^="answertype"]')),
			options: Array.from(root.querySelectorAll<HTMLElement>('ul li .after')),
			listeningItems: Array.from(root.querySelectorAll<HTMLElement>('.readComprehensionQues .readCompreHensionItem'))
		}),
		cleanup: () => host.remove()
	};
}

function makeCtx(root: HTMLElement, elements: any, infos: any[], type = 'single') {
	return {
		root,
		type,
		answerSeparators: ['===', '#', '---', '###', '|', ';', '；'],
		elements,
		searchInfos: infos,
		waitUntilActive: async () => {},
		isClosed: () => false
	} as any;
}

/**
 * 按旧版整卷 worker 的真实选择器取元素。
 *
 * 新版整卷页里 `.answerBg .answer_p` / `.textDIV` / `.eidtDiv` 命中数全部为 0
 * （2026-12-15 真机采集），旧版分支拿不到任何选项——这正是本次要修的缺陷。
 */
function legacyElements(root: HTMLElement) {
	return {
		type: Array.from(root.querySelectorAll<HTMLInputElement>('input[id^="answertype"]')),
		options: Array.from(root.querySelectorAll<HTMLElement>('.answerBg .answer_p, .textDIV, .eidtDiv')),
		lineAnswerInput: Array.from(root.querySelectorAll<HTMLInputElement>('.line_answer input[name^=answer]')),
		lineSelectBox: Array.from(root.querySelectorAll<HTMLElement>('.line_answer_ct .selectBox')),
		reading: Array.from(root.querySelectorAll<HTMLElement>('.reading_answer')),
		filling: Array.from(root.querySelectorAll<HTMLElement>('.filling_answer'))
	};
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
		/* ── 客观题 ── */
		await test('单选题：整卷答题器路由到新版分支并真实写入隐藏答案框', async () => {
			const { root, elements, answer, selectedLetters, cleanup } = mount(
				buildChoiceFixture('101', '0', ['Never', 'Often']),
				'101'
			);
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [bankInfo('B')]));
				assert.equal(result.finish, true, 'error=' + result.error);
				assert.equal(answer(), 'B');
				assert.deepEqual(selectedLetters(), ['B']);
			} finally {
				cleanup();
			}
		});

		await test('单选题：题库按选项文本匹配也能写入（不依赖字母）', async () => {
			const { root, elements, answer, cleanup } = mount(buildChoiceFixture('102', '0', ['Never', 'Often']), '102');
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [bankInfo('Often')]));
				assert.equal(result.finish, true, 'error=' + result.error);
				assert.equal(answer(), 'B');
			} finally {
				cleanup();
			}
		});

		await test('多选题：AI 原生多字母答案逐项写入', async () => {
			const { root, elements, answer, cleanup } = mount(buildChoiceFixture('103', '1', ['甲', '乙', '丙']), '103');
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [aiInfo(['A', 'C'])], 'multiple'));
				assert.equal(result.finish, true, 'error=' + result.error);
				assert.equal(answer(), 'AC');
			} finally {
				cleanup();
			}
		});

		await test('判断题：按语义锚点写入（data=true/false，文本为 对/错）', async () => {
			const { root, elements, answer, cleanup } = mount(buildJudgementFixture('104'), '104');
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [bankInfo('正确')], 'judgement'));
				assert.equal(result.finish, true, 'error=' + result.error);
				assert.equal(answer(), 'true');
			} finally {
				cleanup();
			}
		});

		await test('客观题选项形态不符时只告警不点击', async () => {
			const host = document.createElement('section');
			host.innerHTML =
				'<div class="singleQuesId"><div class="TiMu newTiMu" data="0">' +
				'<div class="Zy_TItle clearfix"><div class="clearfix fontLabel"><span>【单选题】</span></div></div>' +
				'<div class="clearfix"><div class="answerBg"><p class="answer_p">旧版选项</p></div></div>' +
				'<input type="hidden" id="answertype105" value="0"></div></div>';
			document.body.append(host);
			const root = host.querySelector<HTMLElement>('.TiMu')!;
			capturedWarns.length = 0;
			capturedMessages.length = 0;
			try {
				const elements = { type: Array.from(root.querySelectorAll<HTMLInputElement>('input[id^="answertype"]')) };
				const result = await helpers.__workOrExamWork(makeCtx(root, elements, [bankInfo('A')]));
				assert.equal(result.finish, false);
				assert.ok(
					capturedWarns.some((line) => line.includes('形态与已采集结构不符')),
					'必须告警'
				);
				assert.ok(capturedMessages.length > 0, '必须弹气泡');
			} finally {
				host.remove();
			}
		});

		/* ── 强制随机兜底 ── */
		await test('整卷强制随机兜底：未搜到答案时仍作答，不受随机选择开关约束', async () => {
			const { root, elements, answer, selectedLetters, cleanup } = mount(
				buildChoiceFixture('106', '0', ['甲', '乙', '丙']),
				'106'
			);
			capturedLogs.length = 0;
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), []));
				assert.equal(result.finish, true, '整卷留空会卡提交，必须随机兜底');
				assert.equal(selectedLetters().length, 1);
				assert.equal(answer(), selectedLetters()[0]);
				assert.ok(capturedLogs.some((line) => line.includes('随机作答')));
			} finally {
				cleanup();
			}
		});

		await test('强制随机兜底不顶替已有答案（重复运行幂等）', async () => {
			const { root, elements, answer, cleanup } = mount(buildChoiceFixture('107', '0', ['甲', '乙', '丙']), '107');
			try {
				assert.equal((await helpers.__workOrExamWork(makeCtx(root, elements(), [bankInfo('C')]))).finish, true);
				assert.equal(answer(), 'C');
				const second = await helpers.__workOrExamWork(makeCtx(root, elements(), []));
				assert.equal(second.finish, true);
				assert.equal(answer(), 'C', '已有答案不得被随机覆盖');
			} finally {
				cleanup();
			}
		});

		/* ── 填空题 ── */
		await test('填空题：AI 原生答案逐空写入输入框', async () => {
			const { root, elements, cleanup } = mount(buildBlankFixture('108', 2), '108');
			try {
				const result = await helpers.__workOrExamWork(
					makeCtx(root, elements(), [aiInfo(['答案一', '答案二'])], 'completion')
				);
				assert.equal(result.finish, true, 'error=' + result.error);
				const areas = Array.from(root.querySelectorAll<HTMLTextAreaElement>('textarea')).map((t) => t.value);
				assert.deepEqual(areas, ['答案一', '答案二']);
			} finally {
				cleanup();
			}
		});

		await test('填空题：未搜到答案时按随机文案兜底', async () => {
			const { root, elements, cleanup } = mount(buildBlankFixture('109', 2), '109');
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [], 'completion'));
				assert.equal(result.finish, true, 'error=' + result.error);
				for (const textarea of Array.from(root.querySelectorAll<HTMLTextAreaElement>('textarea'))) {
					assert.ok(['随机文案一', '随机文案二'].includes(textarea.value), '必须填入随机文案');
				}
			} finally {
				cleanup();
			}
		});

		/* ── 题组 ── */
		await test('听力题组：整卷答题器路由到 groupHandle 并逐子题写入', async () => {
			const subs = [
				{ stem: 'Why was Tom absent?', options: ['Because he was ill.', 'Because he missed the bus.'] },
				{ stem: 'What did the woman do?', options: ['Playing a game.', 'Answering a question.'] }
			];
			const { root, elements, answerOf, cleanup } = mount(buildGroupFixture('110', subs), '110');
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [bankInfo('A#B')], 'listening'));
				assert.equal(result.finish, true, 'error=' + result.error);
				assert.equal(answerOf('110item0'), 'A');
				assert.equal(answerOf('110item1'), 'B');
			} finally {
				cleanup();
			}
		});

		await test('题组无答案时随机兜底，每个子题都必须有答案', async () => {
			const subs = [
				{ stem: 'Q1', options: ['甲', '乙'] },
				{ stem: 'Q2', options: ['丙', '丁'] }
			];
			const { root, elements, answerOf, cleanup } = mount(buildGroupFixture('111', subs), '111');
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [], 'listening'));
				assert.equal(result.finish, true, 'error=' + result.error);
				assert.ok(['A', 'B'].includes(answerOf('111item0')), '子题 1 必须有答案');
				assert.ok(['A', 'B'].includes(answerOf('111item1')), '子题 2 必须有答案');
			} finally {
				cleanup();
			}
		});

		/* ── 连线题 ── */
		await test('连线题：整卷答题器路由到 lineHandle 并写入下拉框', async () => {
			const { host, root, elements, cleanup } = mount(buildLineFixture('112', 3, ['A', 'B', 'C']), '112');
			try {
				const titles = [
					root.querySelector<HTMLElement>('.Zy_TItle .clearfix'),
					root.querySelector<HTMLElement>('.firstUlList'),
					root.querySelector<HTMLElement>('.secondUlList')
				];
				const ctx = makeCtx(root, { ...elements(), title: titles }, [bankInfo('B#C#A')], 'line');
				const result = await helpers.__workOrExamWork(ctx);
				assert.equal(result.finish, true, 'error=' + result.error);
				const collected = JSON.parse((host.ownerDocument.defaultView as any).setConnLineAnswer());
				assert.deepEqual(
					collected.map((i: any) => i.content),
					['B', 'C', 'A']
				);
			} finally {
				cleanup();
			}
		});

		await test('连线题：整卷提交要求每行非空，无答案时强制随机', async () => {
			const { host, root, elements, cleanup } = mount(buildLineFixture('113', 3, ['A', 'B', 'C']), '113');
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [], 'line'));
				assert.equal(result.finish, true, 'error=' + result.error);
				const collected = JSON.parse((host.ownerDocument.defaultView as any).setConnLineAnswer());
				assert.equal(collected.length, 3);
				for (const item of collected) assert.ok(item.content, '整卷连线题每行 content 不得为空');
			} finally {
				cleanup();
			}
		});

		/* ── 测评题 ── */
		await test('测评题：整卷新版骨架按已采集协议作答', async () => {
			const { root, elements, answer, cleanup } = mount(buildEvaluationFixture('114', 1, ['Never', 'Often']), '114');
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [bankInfo('B')], 'evaluation'));
				assert.equal(result.finish, true, 'error=' + result.error);
				assert.equal(answer(), 'B');
			} finally {
				cleanup();
			}
		});

		/* ── 题型码回退与未识别题型 ── */
		await test('隐藏题型框读不出时回退题根 .TiMu[data]', async () => {
			const { root, elements, answer, cleanup } = mount(buildChoiceFixture('115', '0', ['甲', '乙']), '115');
			try {
				for (const input of elements().type) input.value = '';
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [bankInfo('B')]));
				assert.equal(result.finish, true, 'error=' + result.error);
				assert.equal(answer(), 'B');
			} finally {
				cleanup();
			}
		});

		await test('未识别题型码显式告警且不点击任何选项', async () => {
			const { root, elements, answer, selectedLetters, cleanup } = mount(
				buildChoiceFixture('116', '0', ['甲', '乙']),
				'116'
			);
			for (const input of elements().type) input.value = '26';
			root.setAttribute('data', '26');
			capturedWarns.length = 0;
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [bankInfo('A')]));
				assert.equal(result.finish, false);
				assert.equal(answer(), '');
				assert.deepEqual(selectedLetters(), [], '未识别题型不得点击页面');
				assert.ok(capturedWarns.some((line) => line.includes('未识别题型（answertype=26）')));
			} finally {
				cleanup();
			}
		});

		await test('共用选项题（20）未采集形态：只告警不点击', async () => {
			const { root, elements, answer, selectedLetters, cleanup } = mount(
				buildChoiceFixture('117', '0', ['甲', '乙']),
				'117'
			);
			for (const input of elements().type) input.value = '20';
			root.setAttribute('data', '20');
			capturedWarns.length = 0;
			try {
				const result = await helpers.__workOrExamWork(makeCtx(root, elements(), [bankInfo('A')]));
				assert.equal(result.finish, false);
				assert.equal(answer(), '');
				assert.deepEqual(selectedLetters(), [], '未采集形态不得点击');
				assert.ok(capturedWarns.some((line) => line.includes('共用选项题形态未采集')));
			} finally {
				cleanup();
			}
		});

		/* ── 反向验证 ── */
		await test('反向验证：整卷答题器去掉新版分支后，新版页面不得完成、不得写入', async () => {
			const broken = loadWorkExamSource((source) =>
				source.replace(
					/const isModern = !!ctx\.root\?\.classList\?\.contains\('TiMu'\) && !ctx\.root\.classList\.contains\('questionLi'\);/,
					'const isModern = false;'
				)
			);
			const { root, answer, cleanup } = mount(buildChoiceFixture('118', '0', ['甲', '乙']), '118');
			try {
				const legacy = legacyElements(root);
				assert.equal(legacy.options.length, 0, '新版页面上旧版选项选择器必须命中 0 个');
				const result = await broken.__workOrExamWork(makeCtx(root, legacy, [bankInfo('B')]));
				assert.equal(result.finish, false, '缺陷版本不得完成新版整卷题');
				assert.equal(answer(), '', '缺陷版本不得写入答案');
			} finally {
				cleanup();
			}
		});
	} finally {
		sourceCore.$.sleep = originalSleep;
	}
	console.log('CX work/exam: ' + checks + ' scenarios passed.');
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
