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
 * 随堂练习（mobilelearn）题型识别离线验证。
 *
 * 原实现只看题根 classList（single-choice / multiple-choice / 选项数），听力题/阅读理解/
 * 连线题/测评题一律被错判成单选/多选/判断/填空。本次改为题型码优先、class 仅作回退。
 *
 * 注意：本页未采集到真实 DOM（.question-item / .option-result 无任何样本佐证），
 * 因此只验证「题型判定」这一层，不验证具体作答写入协议。
 */

const capturedLogs: string[] = [];

const MOBILE_DEPS = ['getQuestionType'];

function loadMobileType(mutate?: (source: string) => string) {
	const filename = path.resolve(__dirname, '../packages/scripts/src/projects/cx.ts');
	const source = mutate ? mutate(fs.readFileSync(filename, 'utf8')) : fs.readFileSync(filename, 'utf8');
	const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);

	const declarations = ast.statements
		.filter(
			(node): node is ts.FunctionDeclaration =>
				ts.isFunctionDeclaration(node) && MOBILE_DEPS.includes(node.name?.text || '')
		)
		.map((node) => node.getText(ast));
	assert.equal(declarations.length, MOBILE_DEPS.length, '题型映射必须保留为顶层函数');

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
	const mobileWork = workCallbacks[1];
	/** 反向验证会故意注入缺陷（删掉题型码判定），此时跳过结构断言 */
	if (!mutate) {
		assert.match(mobileWork, /readCXQuestionTypeCode/, '随堂练习必须按题型码判定');
		assert.match(mobileWork, /single-choice/, '随堂练习必须保留题根 class 回退');
	}

	const compiled = ts.transpileModule(
		declarations.join('\n') +
			'\nconst __mobileType = ' +
			mobileWork +
			'.type;\nglobalThis.__mobile = { getQuestionType, __mobileType };',
		{ compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }
	).outputText;

	const context: any = {
		$,
		$qs,
		$qsa,
		console,
		document,
		readCXQuestionTypeCode,
		$console: { log: (...args: any[]) => capturedLogs.push(args.join(' ')) }
	};
	context.globalThis = context;
	vm.runInNewContext(compiled, context);
	return context.__mobile as {
		getQuestionType: (val: number) => string | undefined;
		__mobileType: (ctx: any) => string;
	};
}
const $ = sourceCore.$;
const helpers = loadMobileType();
let checks = 0;

async function test(name: string, run: () => void | Promise<void>) {
	await run();
	checks++;
	console.log('PASS ' + name);
}

/** 随堂练习题根 fixture：题根 class + 可选题型码字段 */
function buildMobileRoot(className: string, typeCode?: string, optionCount = 3) {
	const host = document.createElement('section');
	const options = Array.from(
		{ length: optionCount },
		(_, index) => '<div class="option-result">选项 ' + (index + 1) + '</div>'
	).join('');
	host.innerHTML =
		'<div class="question-item ' +
		className +
		'">' +
		'<div class="question-name"><div class="html-content-box">题干</div></div>' +
		options +
		(typeCode === undefined
			? ''
			: '<input type="hidden" id="answertype1" name="answertype1" value="' + typeCode + '">') +
		'</div>';
	document.body.append(host);
	const root = host.querySelector<HTMLElement>('.question-item')!;
	return {
		root,
		host,
		ctx: () => ({
			root,
			elements: {
				options: Array.from(root.querySelectorAll<HTMLElement>('.option-result')),
				type: Array.from(root.querySelectorAll<HTMLInputElement>('input[id^="answertype"]'))
			}
		}),
		cleanup: () => host.remove()
	};
}

async function main() {
	/* ── 题型码优先 ── */
	await test('页面带题型码时以题型码为准（单选）', () => {
		const f = buildMobileRoot('single-choice', '0');
		try {
			assert.equal(helpers.__mobileType(f.ctx()), 'single');
		} finally {
			f.cleanup();
		}
	});

	await test('题型码优先于题根 class（class 说单选、题型码说多选）', () => {
		const f = buildMobileRoot('single-choice', '1');
		try {
			assert.equal(helpers.__mobileType(f.ctx()), 'multiple', '题型码必须优先');
		} finally {
			f.cleanup();
		}
	});

	await test('题型码判定判断题与填空题', () => {
		const judgement = buildMobileRoot('single-choice', '3', 2);
		const blank = buildMobileRoot('single-choice', '4', 1);
		try {
			assert.equal(helpers.__mobileType(judgement.ctx()), 'judgement');
			assert.equal(helpers.__mobileType(blank.ctx()), 'completion');
		} finally {
			judgement.cleanup();
			blank.cleanup();
		}
	});

	/* ── class 回退（既有行为不变） ── */
	await test('无题型码时回退题根 class（single-choice → single）', () => {
		const f = buildMobileRoot('single-choice');
		try {
			assert.equal(helpers.__mobileType(f.ctx()), 'single');
		} finally {
			f.cleanup();
		}
	});

	await test('无题型码时回退题根 class（multiple-choice → multiple）', () => {
		const f = buildMobileRoot('multiple-choice');
		try {
			assert.equal(helpers.__mobileType(f.ctx()), 'multiple');
		} finally {
			f.cleanup();
		}
	});

	await test('无题型码、无 class 时按选项数判定（2 个 → judgement）', () => {
		const f = buildMobileRoot('', undefined, 2);
		try {
			assert.equal(helpers.__mobileType(f.ctx()), 'judgement');
		} finally {
			f.cleanup();
		}
	});

	await test('无题型码、无 class、选项数非 2 时按填空处理（既有行为）', () => {
		const f = buildMobileRoot('', undefined, 3);
		try {
			assert.equal(helpers.__mobileType(f.ctx()), 'completion');
		} finally {
			f.cleanup();
		}
	});

	await test('题型码读不出（非法值）时回退题根 class', () => {
		const f = buildMobileRoot('multiple-choice', 'not-a-number');
		try {
			assert.equal(helpers.__mobileType(f.ctx()), 'multiple');
		} finally {
			f.cleanup();
		}
	});

	await test('题型码指向本页不支持的题型时回退题根 class，不误判', () => {
		const f = buildMobileRoot('single-choice', '19');
		try {
			assert.equal(helpers.__mobileType(f.ctx()), 'single', '听力题本页未实现作答，按 class 回退而非错判');
		} finally {
			f.cleanup();
		}
	});

	/* ── 反向验证 ── */
	await test('反向验证：去掉题型码判定后，题型码与 class 冲突时必须判错', () => {
		const broken = loadMobileType((source) =>
			source.replace(
				'const code = readCXQuestionTypeCode((ctx.elements.type ?? []) as HTMLInputElement[]);',
				'const code = -1;'
			)
		);
		const f = buildMobileRoot('single-choice', '1');
		try {
			assert.equal(broken.__mobileType(f.ctx()), 'single', '缺陷版本只看 class，必然判成单选');
		} finally {
			f.cleanup();
		}
	});

	console.log('CX mobilelearn: ' + checks + ' scenarios passed.');
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
