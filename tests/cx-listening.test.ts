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

/** 真实页面行为：点击 li 切换选中，并把字母写入隐藏答案框。 */
function installPageAddChoice(root: HTMLElement) {
	(root.ownerDocument.defaultView as any).addChoice = (li: HTMLElement) => {
		const qid = li.getAttribute('qid')!;
		const marker = li.querySelector<HTMLElement>('.num_option')!;
		const siblings = Array.from(root.querySelectorAll<HTMLElement>(`li[qid="${qid}"] .num_option`));
		if (marker.classList.contains('check_answer')) {
			marker.classList.remove('check_answer');
		} else {
			siblings.forEach((el) => el.classList.remove('check_answer'));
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
function loadListeningHelpers() {
	const filename = path.resolve(__dirname, '../packages/scripts/src/projects/cx.ts');
	const source = fs.readFileSync(filename, 'utf8');
	const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
	const wanted = [
		'getQuestionType',
		'collectGroupSubQuestionStems',
		'buildGroupOptionsText',
		'getGroupItemOptions',
		'getGroupOptionLetters',
		'listeningHandle'
	];
	const declarations = ast.statements
		.filter(
			(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && wanted.includes(node.name?.text || '')
		)
		.map((node) => node.getText(ast));
	assert.equal(declarations.length, wanted.length, '所有听力题实现必须保留为顶层函数');
	const compiled = ts.transpileModule(
		declarations.join('\n') +
			'\nglobalThis.__listening = { getQuestionType, collectGroupSubQuestionStems, buildGroupOptionsText, getGroupItemOptions, getGroupOptionLetters, listeningHandle };',
		{
			compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None }
		}
	).outputText;
	const context: any = { $, $qs, $qsa, extractTextWithImages, splitAnswer: sourceCore.splitAnswer, console };
	context.globalThis = context;
	require('node:vm').runInNewContext(compiled, context);
	return context.__listening as {
		getQuestionType: (val: number) => string | undefined;
		collectGroupSubQuestionStems: (root: HTMLElement, images: string[]) => string;
		buildGroupOptionsText: (items: HTMLElement[], images: string[]) => string;
		getGroupItemOptions: (item?: HTMLElement) => {
			list?: HTMLElement;
			qtype: string;
			options: Map<string, HTMLElement>;
		};
		getGroupOptionLetters: (answer: string) => string[];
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
	assert.match(chapterWork, /listeningHandle/, '章节答题器必须保留听力题分支');

	const deps = [
		'getQuestionType',
		'getCXSharedOption',
		'getGroupItemOptions',
		'getGroupOptionLetters',
		'listeningHandle',
		'collectGroupSubQuestionStems',
		'buildGroupOptionsText'
	];
	const declarations = ast.statements
		.filter(
			(node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && deps.includes(node.name?.text || '')
		)
		.map((node) => node.getText(ast));
	assert.equal(declarations.length, deps.length, '章节回调依赖的模块级函数必须全部存在');

	const compiled = ts.transpileModule(
		declarations.join('\n') + '\nconst __work = ' + chapterWork + ';\nglobalThis.__chapterWork = __work;',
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
const helpers = loadListeningHelpers();
let checks = 0;

async function test(name: string, run: () => void | Promise<void>) {
	await run();
	checks++;
	console.log('PASS ' + name);
}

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
			const result = await helpers.listeningHandle(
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
			const result = await helpers.listeningHandle(
				[{ name: 'bank', results: [{ question: 'q', answer: 'A###B' }] }],
				items,
				['===', '#', '---', '###', '|', ';', '；']
			);
			assert.equal(result.finish, true);
			assert.deepEqual(answers(), ['A', 'B']);
		});

		await test('题库多条结果逐条对应子题', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.listeningHandle(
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
			const result = await helpers.listeningHandle(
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

		await test('合并字母串与子题数量不一致时不填写', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.listeningHandle(
				[{ name: 'bank', results: [{ question: 'q', answer: 'BAA' }] }],
				items,
				['#']
			);
			assert.equal(result.finish, false);
			assert.deepEqual(answers(), ['', '']);
		});

		await test('合并字母串在子题中无对应选项时不填写', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.listeningHandle(
				[{ name: 'bank', results: [{ question: 'q', answer: 'AZ' }] }],
				items,
				['#']
			);
			assert.equal(result.finish, false);
			assert.deepEqual(answers(), ['', '']);
		});

		await test('答案数量与子题数量不符时不填写', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.listeningHandle(
				[{ name: 'bank', results: [{ question: 'q', answer: 'A' }] }],
				items,
				['#']
			);
			assert.equal(result.finish, false);
			assert.deepEqual(answers(), ['', '']);
		});

		await test('答案字母在子题中不存在时不填写', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.listeningHandle(
				[{ name: 'bank', results: [{ question: 'q', answer: 'A#D' }] }],
				items,
				['#']
			);
			assert.equal(result.finish, false);
			assert.deepEqual(answers(), ['', '']);
		});

		await test('答案非纯字母时不填写', async () => {
			const { items, answers } = mountFixture();
			const result = await helpers.listeningHandle(
				[{ name: 'bank', results: [{ question: 'q', answer: 'Because he was ill.#She is playing a game.' }] }],
				items,
				['#']
			);
			assert.equal(result.finish, false);
			assert.deepEqual(answers(), ['', '']);
		});

		await test('重复运行不会取消已选中的选项', async () => {
			const { items, answers } = mountFixture();
			const infos = [{ name: 'bank', results: [{ question: 'q', answer: 'A#B' }] }];
			assert.equal((await helpers.listeningHandle(infos, items, ['#'])).finish, true);
			assert.equal((await helpers.listeningHandle(infos, items, ['#'])).finish, true);
			assert.deepEqual(answers(), ['A', 'B']);
		});

		await test('非选项型子题（填空/判断等）不填写，保持未作答', async () => {
			const { host, items } = mountFixture();
			items[1].querySelector('ul')!.setAttribute('qtype', '2');
			const result = await helpers.listeningHandle(
				[{ name: 'bank', results: [{ question: 'q', answer: 'A#B' }] }],
				items,
				['#']
			);
			assert.equal(result.finish, false);
			host.remove();
		});

		await test('缺少选项组的子题不填写', async () => {
			const { items } = mountFixture();
			items[0].querySelector('ul')!.remove();
			const result = await helpers.listeningHandle(
				[{ name: 'bank', results: [{ question: 'q', answer: 'A#B' }] }],
				items,
				['#']
			);
			assert.equal(result.finish, false);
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
