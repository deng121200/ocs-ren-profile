/* global unsafeWindow */
/**
 * 与其他 OCS 系脚本的共存保护
 *
 * 背景：OCS Ren 与 OCS Plus / 官方 OCS 的 @match 相同，装在同一个浏览器里时
 * 会在同一个页面同时运行。两个脚本都会挂面板、都会自动学习与答题，互相抢页面状态。
 * 存储（GM_*）按脚本隔离不会串数据，但页面行为会互相干扰。
 *
 * 检测信号：easy-us 的 `elementRegister` 脚本在 onstart 阶段（run-at: document-start）
 * 调用 `$.loadCustomElements([SearchInfosElement])`，把 `search-infos-element` 注册到
 * 页面的 customElements 注册表。官方 OCS 与 OCS Plus 都有这个脚本，且注册发生在
 * document-start，因此同为 document-start 的 OCS Ren 能在自己启动前读到它。
 *
 * 为什么不用 container-element：它由 CustomWindow 构造时注册，而面板要到
 * DOM interactive（readystatechange）才挂载，此时双方都已在运行，检测不到冲突。
 *
 * 只在顶层窗口检测：面板只在顶层窗口挂载，子帧不需要提示，也不弹窗打断用户。
 */

/**
 * 视为「已有 OCS 系脚本在运行」的自定义元素名。
 * 官方 OCS 5.x 与 OCS Plus 均在 document-start 注册该元素。
 */
export const COEXIST_MARKER_ELEMENT = 'search-infos-element';

/** 检测结果 */
export interface CoexistCheckResult {
	/** 是否检测到同页已有 OCS 系脚本 */
	conflict: boolean;
	/** 用户是否选择继续运行 OCS Ren */
	proceed: boolean;
}

/** 读取页面的 customElements 注册表（优先 unsafeWindow，回退 globalThis） */
function resolveCustomElements(): CustomElementRegistry | undefined {
	const scope = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : globalThis) as typeof globalThis;
	return (scope as { customElements?: CustomElementRegistry }).customElements;
}

/** 同页是否已有 OCS 系脚本注册过标记元素 */
export function hasOtherOcsScript(): boolean {
	try {
		const registry = resolveCustomElements();
		return !!registry && registry.get(COEXIST_MARKER_ELEMENT) !== undefined;
	} catch {
		// 跨域或被页面污染时读不到注册表：按未冲突处理，不阻断脚本启动
		return false;
	}
}

/** 是否处于顶层窗口（子帧不检测、不弹窗） */
function isTopWindow(): boolean {
	try {
		return self === top;
	} catch {
		// 跨域顶层访问被拒绝时视为顶层
		return true;
	}
}

/** 提示文案 */
export const COEXIST_MESSAGE =
	'检测到本页已运行 OCS Plus（或官方 OCS）。\n\n' +
	'同时运行两个网课脚本会互相干扰（重复挂面板、重复自动学习与答题）。\n' +
	'建议只在脚本管理器里启用其中一个。\n\n' +
	'点「确定」：本次只运行 OCS Ren（请先停用另一个脚本）\n' +
	'点「取消」：OCS Ren 本次不运行';

/**
 * 共存检查：发现冲突时用原生 confirm 询问用户。
 *
 * - 无冲突：直接放行
 * - 有冲突且用户确认：放行（由用户自行停用另一个脚本）
 * - 有冲突且用户取消：调用方不得执行 start()
 *
 * @param confirmFn 注入的确认函数（测试用；默认使用页面原生 confirm）
 */
export function checkCoexist(confirmFn?: (message: string) => boolean): CoexistCheckResult {
	if (!isTopWindow() || !hasOtherOcsScript()) {
		return { conflict: false, proceed: true };
	}
	const ask =
		confirmFn ??
		((message: string) => {
			const scope = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : globalThis) as typeof globalThis;
			return scope.confirm(message);
		});
	return { conflict: true, proceed: ask(COEXIST_MESSAGE) };
}
