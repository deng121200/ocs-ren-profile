import assert from 'node:assert/strict';
import {
	COEXIST_MARKER_ELEMENT,
	COEXIST_MESSAGE,
	checkCoexist,
	hasOtherOcsScript
} from '../packages/scripts/src/utils/coexist';

/**
 * 共存守卫测试
 *
 * 用最小的 customElements 替身验证判定逻辑：官方 OCS / OCS Plus 在 document-start
 * 注册 search-infos-element，OCS Ren 启动前读到它即判定冲突。
 */

let checks = 0;
function test(name: string, action: () => void) {
	action();
	checks++;
	console.log('PASS ' + name);
}

/** 安装一个可查询的 customElements 替身 */
function withRegistry(registered: string[], run: () => void) {
	const scope = globalThis as any;
	const previous = scope.customElements;
	const previousUnsafe = scope.unsafeWindow;
	scope.customElements = { get: (name: string) => (registered.includes(name) ? class {} : undefined) };
	scope.unsafeWindow = scope;
	try {
		run();
	} finally {
		scope.customElements = previous;
		scope.unsafeWindow = previousUnsafe;
	}
}

test('marker element name matches the element registered by official OCS and OCS Plus', () => {
	assert.equal(COEXIST_MARKER_ELEMENT, 'search-infos-element');
});

test('a clean page without the marker element is not a conflict', () => {
	withRegistry([], () => {
		assert.equal(hasOtherOcsScript(), false);
		const asked: string[] = [];
		const result = checkCoexist((message) => {
			asked.push(message);
			return false;
		});
		assert.deepEqual(result, { conflict: false, proceed: true });
		assert.deepEqual(asked, [], '无冲突时不得弹窗');
	});
});

test('a page where another OCS script registered the marker is a conflict', () => {
	withRegistry([COEXIST_MARKER_ELEMENT], () => {
		assert.equal(hasOtherOcsScript(), true);
		const result = checkCoexist(() => true);
		assert.deepEqual(result, { conflict: true, proceed: true });
	});
});

test('cancelling the prompt stops OCS Ren for this page', () => {
	withRegistry([COEXIST_MARKER_ELEMENT], () => {
		const asked: string[] = [];
		const result = checkCoexist((message) => {
			asked.push(message);
			return false;
		});
		assert.deepEqual(result, { conflict: true, proceed: false });
		assert.deepEqual(asked, [COEXIST_MESSAGE]);
	});
});

test('an unrelated custom element never counts as a conflict', () => {
	withRegistry(['container-element', 'script-panel-element', 'modal-element'], () => {
		assert.equal(hasOtherOcsScript(), false);
		assert.deepEqual(
			checkCoexist(() => false),
			{ conflict: false, proceed: true }
		);
	});
});

test('a missing custom element registry never blocks startup', () => {
	const scope = globalThis as any;
	const previous = scope.customElements;
	const previousUnsafe = scope.unsafeWindow;
	scope.customElements = undefined;
	scope.unsafeWindow = scope;
	try {
		assert.equal(hasOtherOcsScript(), false);
		assert.deepEqual(
			checkCoexist(() => false),
			{ conflict: false, proceed: true }
		);
	} finally {
		scope.customElements = previous;
		scope.unsafeWindow = previousUnsafe;
	}
});

test('a registry that throws on access never blocks startup', () => {
	const scope = globalThis as any;
	const previous = scope.customElements;
	const previousUnsafe = scope.unsafeWindow;
	scope.customElements = {
		get() {
			throw new Error('cross-origin');
		}
	};
	scope.unsafeWindow = scope;
	try {
		assert.equal(hasOtherOcsScript(), false);
		assert.deepEqual(
			checkCoexist(() => false),
			{ conflict: false, proceed: true }
		);
	} finally {
		scope.customElements = previous;
		scope.unsafeWindow = previousUnsafe;
	}
});

test('the prompt names both choices so the user knows what cancel does', () => {
	assert.match(COEXIST_MESSAGE, /OCS Plus/);
	assert.match(COEXIST_MESSAGE, /OCS Ren/);
	assert.match(COEXIST_MESSAGE, /确定/);
	assert.match(COEXIST_MESSAGE, /取消/);
});

console.log(`Coexist guard checks passed: ${checks} scenarios.`);
