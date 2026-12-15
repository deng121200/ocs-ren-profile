// 校验自托管资源：
//   1. public/ 下的文件与 public/SHA256SUMS.txt 一致
//   2. 仓库里的自托管地址可达，且返回 Access-Control-Allow-Origin: *（页面 fetch 必需）
//   3. 上游回退地址可达
//
// 用法：node tools/verify-assets.mjs [--offline]
//   --offline  只做本地校验和检查，不联网（默认会联网验证可达性与 CORS）

import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = join(root, 'public');
const assets = JSON.parse(readFileSync(join(root, 'packages/scripts/src/config/ren-assets.json'), 'utf8'));
const offline = process.argv.includes('--offline');

let failures = 0;
const fail = (message) => {
	failures++;
	console.error('FAIL ' + message);
};
const pass = (message) => console.log('PASS ' + message);

// ---------- 1. 本地校验和 ----------
const manifestPath = join(publicDir, 'SHA256SUMS.txt');
if (!existsSync(manifestPath)) {
	fail('public/SHA256SUMS.txt 不存在');
} else {
	const lines = readFileSync(manifestPath, 'utf8')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const listed = new Set();
	for (const line of lines) {
		const match = /^([0-9a-f]{64})\s+(.+)$/.exec(line);
		if (!match) {
			fail('清单行格式错误：' + line);
			continue;
		}
		const [, expected, name] = match;
		listed.add(name);
		const file = join(publicDir, name);
		if (!existsSync(file)) {
			fail('清单里的文件不存在：' + name);
			continue;
		}
		const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
		if (digest !== expected) fail('校验和不一致：' + name);
		else pass('校验和一致：' + name);
	}
	for (const name of [assets.fontRefTable.cx.self, assets.fontRefTable.yuketang.self, assets.notices.self, assets.icon.self]) {
		if (!listed.has(name)) fail('清单缺少文件：' + name);
	}
}

// ---------- 2. 网络可达性与 CORS ----------
const self = (path) => assets.selfHostedBase + '/' + path.replace(/^\/+/, '');
const upstream = (path) => assets.upstreamBase + '/' + path.replace(/^\/+/, '');

const checks = [
	{ label: '超星字体表（自托管）', url: self(assets.fontRefTable.cx.self), cors: true },
	{ label: '雨课堂字体表（自托管）', url: self(assets.fontRefTable.yuketang.self), cors: true },
	{ label: '通知（自托管）', url: self(assets.notices.self), cors: true },
	{ label: '图标（自托管）', url: self(assets.icon.self), cors: false },
	{ label: '超星字体表（上游回退）', url: upstream(assets.fontRefTable.cx.upstream), cors: true },
	{ label: '雨课堂字体表（上游回退）', url: upstream(assets.fontRefTable.yuketang.upstream), cors: true },
	{ label: '通知（上游回退）', url: upstream(assets.notices.upstream), cors: true }
];

if (offline) {
	console.log('SKIP 网络检查（--offline）');
} else {
	for (const check of checks) {
		try {
			const res = await fetch(check.url, { method: 'HEAD', headers: { Origin: 'https://mooc1-1.chaoxing.com' } });
			if (res.status !== 200) {
				fail(check.label + ' 返回 HTTP ' + res.status + '：' + check.url);
				continue;
			}
			if (check.cors) {
				const allow = res.headers.get('access-control-allow-origin');
				if (allow !== '*') {
					fail(check.label + ' 缺少 Access-Control-Allow-Origin: *（实际 ' + allow + '）：' + check.url);
					continue;
				}
			}
			pass(check.label + ' 可达' + (check.cors ? ' 且允许跨域' : ''));
		} catch (error) {
			fail(check.label + ' 请求失败：' + (error && error.message ? error.message : error));
		}
	}
}

if (failures > 0) {
	console.error(`\n资源校验失败：${failures} 项`);
	process.exit(1);
}
console.log('\n资源校验通过');
