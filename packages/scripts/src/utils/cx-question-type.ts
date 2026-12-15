/** Read the same current DOM value for querying, filling and retrying a CX question. */
export function readCXQuestionTypeCode(inputs: HTMLInputElement[] = []): number {
	const named = inputs.filter((input) => /^type\d+$/.test(input.name));
	const identified = inputs.filter((input) => /^answertype/.test(input.id));
	const candidates = named.length ? named : identified.length ? identified : inputs.length === 1 ? inputs : [];
	if (!candidates.length) return -1;
	const codes = candidates.map((input) => (/^\d+$/.test(input.value.trim()) ? Number(input.value.trim()) : -1));
	return codes.every((code) => code >= 0 && code === codes[0]) ? codes[0] : -1;
}

/**
 * cx 题目类型码表（仅供查阅，实际映射在 projects/cx.ts 的 getQuestionType）：
 * 0 单选题 / 1 多选题 / 2 简答题 / 3 判断题 / 4 填空题 / 5 名词解释 / 6 论述题
 * 7 计算题 / 8 其他题(大概率是填空题) / 9 分录题 / 10 资料题 / 11 连线题
 * 14 完形填空 / 15 阅读理解 / 20 共用选项题
 * 15 阅读理解：章节答题器已有题组分支，子题位于 .readComprehensionQues 内
 * 19 听力题：题组结构与阅读理解一致，子题位于 .readComprehensionQues 内
 */
