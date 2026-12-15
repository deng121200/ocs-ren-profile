// 为 AI 自优化循环收集候选任务，输出去重后的 JSON。
//
// 三类来源：
//   1. 本仓库 open Issue（排除 ai-generated 自身产出）
//   2. 官方 OCS 与 OCS Plus 近期 Release 说明中的「修复」条目
//      （上游的新功能与平台适配走 tools/sync-upstream.ps1 按需同步，不由 AI 循环改）
//   3. 上一轮 CI 失败记录（由工作流通过 --ci-failure 传入文件路径）
//
// 用法：node tools/collect-ai-tasks.mjs [--limit 3] [--ci-failure <file>] [--out <file>]
//
// 只做收集与去重，不调用模型、不改代码。

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
	const index = args.indexOf(name);
	return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const limit = Number(argValue('--limit', '3'));
const ciFailureFile = argValue('--ci-failure', '');
const outFile = argValue('--out', '');

const REPO = process.env.GITHUB_REPOSITORY || 'deng121200/ocs-ren-profile';
const token = process.env.GITHUB_TOKEN || '';
const headers = {
	Accept: 'application/vnd.github+json',
	'User-Agent': 'ocs-ren-ai-loop',
	...(token ? { Authorization: 'Bearer ' + token } : {})
};

async function getJson(url) {
	try {
		const res = await fetch(url, { headers });
		if (!res.ok) {
			console.error('跳过 ' + url + '：HTTP ' + res.status);
			return undefined;
		}
		return await res.json();
	} catch (error) {
		console.error('跳过 ' + url + '：' + (error && error.message ? error.message : error));
		return undefined;
	}
}

const tasks = [];

// ---------- 1. 本仓库 Issue ----------
const issues = await getJson('https://api.github.com/repos/' + REPO + '/issues?state=open&per_page=20');
if (Array.isArray(issues)) {
	for (const issue of issues) {
		if (issue.pull_request) continue;
		const labels = (issue.labels || []).map((label) => (typeof label === 'string' ? label : label.name));
		if (labels.includes('ai-generated')) continue;
		tasks.push({
			source: 'issue',
			id: 'issue-' + issue.number,
			title: issue.title,
			detail: (issue.body || '').slice(0, 1500),
			url: issue.html_url
		});
	}
}

// ---------- 2. 上游 Release 说明 ----------
for (const upstream of ['ocsjs/ocsjs', 'broken-star1999/ocsjs-plus']) {
	const releases = await getJson('https://api.github.com/repos/' + upstream + '/releases?per_page=3');
	if (!Array.isArray(releases)) continue;
	for (const release of releases) {
		const body = release.body || '';
		// 只取「修复」小节里的条目：上游的新功能与平台适配属于同步范畴，
		// 交给 AI 自行实现既超出小改动约束，也会与按需同步的流程重复。
		const lines = body.split(/\r?\n/);
		let inFixSection = false;
		for (const line of lines) {
			const heading = /^\s{0,3}#{1,6}\s*(.+?)\s*$/.exec(line);
			if (heading) {
				inFixSection = /修复|fix|bug/i.test(heading[1]);
				continue;
			}
			if (!inFixSection) continue;
			if (!/^\s*[-*]\s+/.test(line)) continue;
			const text = line.replace(/^\s*[-*]\s+/, '').trim();
			if (!text) continue;
			tasks.push({
				source: 'upstream-release',
				id: upstream + '-' + release.tag_name + '-' + text.slice(0, 40),
				title: '[' + upstream + ' ' + release.tag_name + '] ' + text.slice(0, 80),
				// 本仓库 fork 自 OCS Plus，上游已修复的问题很可能已经包含在代码里；
				// 提示词要求先核实，已存在则 NO_CHANGE，避免重复实现。
				detail: text + '\n\n注意：本仓库 fork 自 OCS Plus（上游为官方 OCS），该修复可能已经包含在当前代码中。' +
					'动手前先在仓库里核实，若已存在则输出 NO_CHANGE。',
				url: release.html_url
			});
		}
	}
}

// ---------- 3. 上一轮 CI 失败 ----------
if (ciFailureFile && existsSync(ciFailureFile)) {
	const text = readFileSync(ciFailureFile, 'utf8').trim();
	if (text) {
		tasks.push({
			source: 'ci-failure',
			id: 'ci-failure-' + text.slice(0, 40),
			title: '修复上一轮 CI 失败',
			detail: text.slice(0, 4000)
		});
	}
}

// ---------- 去重与截断 ----------
const seen = new Set();
const unique = [];
for (const task of tasks) {
	const key = task.title.replace(/\s+/g, ' ').toLowerCase();
	if (seen.has(key)) continue;
	seen.add(key);
	unique.push(task);
}
const selected = unique.slice(0, limit);

const summary = {
	repository: REPO,
	collected: unique.length,
	selected: selected.length,
	tasks: selected
};

console.log('收集到 ' + unique.length + ' 个候选任务，选取 ' + selected.length + ' 个');
for (const task of selected) console.log(' - [' + task.source + '] ' + task.title);

if (outFile) writeFileSync(outFile, JSON.stringify(summary, null, 2) + '\n');
else console.log(JSON.stringify(summary, null, 2));
