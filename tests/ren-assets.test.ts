import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assets from '../packages/scripts/src/config/ren-assets.json';
import {
	fontRefTableUrls,
	iconUrl,
	noticeUrls,
	popupBlockedGuideUrl,
	selfHostedUrl,
	upstreamUrl
} from '../packages/scripts/src/utils/ren-assets';

/**
 * 自托管资源测试（离线）
 *
 * 只校验「地址拼装正确」与「仓库里的文件与 SHA256SUMS.txt 一致」；
 * 网络可达性由 tools/verify-assets.ps1 单独验证，不在单元测试里联网。
 */

let checks = 0;
function test(name: string, action: () => void) {
	action();
	checks++;
	console.log('PASS ' + name);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(root, 'public');

test('font table urls put the self-hosted source first and upstream second', () => {
	const [self, upstream] = fontRefTableUrls('cx');
	assert.equal(self, 'https://raw.githubusercontent.com/deng121200/ocs-ren-profile/main/public/font_ref_cx.bin');
	assert.equal(upstream, 'https://cdn.ocsjs.com/resources/font/font_ref_cx.bin');

	const [yktSelf, yktUpstream] = fontRefTableUrls('yuketang');
	assert.equal(
		yktSelf,
		'https://raw.githubusercontent.com/deng121200/ocs-ren-profile/main/public/font_ref_yuketang.bin'
	);
	assert.equal(yktUpstream, 'https://cdn.ocsjs.com/resources/font/font_ref_yuketang.bin');
});

test('notice urls put the self-hosted source first and upstream second', () => {
	const [self, upstream] = noticeUrls();
	assert.equal(self, 'https://raw.githubusercontent.com/deng121200/ocs-ren-profile/main/public/ocs-notices.json');
	assert.equal(upstream, 'https://cdn.ocsjs.com/api/ocs-notices.json');
});

test('the icon is self-hosted only', () => {
	assert.equal(iconUrl(), 'https://raw.githubusercontent.com/deng121200/ocs-ren-profile/main/public/logo.png');
});

test('the popup guide image stays on upstream (too large for raw hosting)', () => {
	assert.equal(popupBlockedGuideUrl(), 'https://cdn.ocsjs.com/public/images/cx_jfk_dialog_enable_guide.gif');
});

test('url helpers strip leading slashes instead of producing double slashes', () => {
	assert.equal(selfHostedUrl('/a/b.bin'), assets.selfHostedBase + '/a/b.bin');
	assert.equal(upstreamUrl('/a/b.bin'), assets.upstreamBase + '/a/b.bin');
});

test('every self-hosted file listed in the manifest exists and matches its checksum', () => {
	const manifest = join(publicDir, 'SHA256SUMS.txt');
	assert.ok(existsSync(manifest), 'public/SHA256SUMS.txt 不存在');
	const lines = readFileSync(manifest, 'utf8')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	assert.ok(lines.length >= 4, '清单至少包含两个字体表、图标与通知文件');

	const expected = new Set<string>();
	for (const line of lines) {
		const match = /^([0-9a-f]{64})\s+(.+)$/.exec(line);
		assert.ok(match, '清单行格式应为 "<sha256>  <filename>"：' + line);
		expected.add(match![2]);
		const file = join(publicDir, match![2]);
		assert.ok(existsSync(file), '清单里的文件不存在：' + match![2]);
		const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
		assert.equal(digest, match![1], '校验和不一致：' + match![2]);
	}

	for (const name of ['font_ref_cx.bin', 'font_ref_yuketang.bin', 'logo.png', 'ocs-notices.json']) {
		assert.ok(expected.has(name), '清单缺少文件：' + name);
	}
});

test('the self-hosted notice file is an empty JSON array', () => {
	const text = readFileSync(join(publicDir, 'ocs-notices.json'), 'utf8');
	assert.deepEqual(JSON.parse(text), []);
});

test('configured self-hosted paths resolve to files that exist in public/', () => {
	const paths = [assets.fontRefTable.cx.self, assets.fontRefTable.yuketang.self, assets.notices.self, assets.icon.self];
	for (const path of paths) {
		assert.ok(existsSync(join(publicDir, path)), 'public/' + path + ' 不存在');
		assert.equal(selfHostedUrl(path), assets.selfHostedBase + '/' + path);
	}
});

console.log(`Self-hosted asset checks passed: ${checks} scenarios.`);
