<#
.SYNOPSIS
	从官方 OCS 同步平台适配：建同步分支、合并 upstream/5.0、跑全量验证、输出 PR 描述草稿。

.DESCRIPTION
	按需同步，不自动合入 main。同步只影响 codex/sync-<版本> 分支，
	最终由人工审核 PR 后合并。版本号不变，只在 CHANGELOG 记录对应的官方 OCS 基线。

.PARAMETER Ref
	要同步的 upstream 分支或标签，默认 5.0。

.EXAMPLE
	powershell -ExecutionPolicy Bypass -File tools\sync-upstream.ps1
#>
[CmdletBinding()]
param(
	[string]$Ref = '5.0'
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

# 构建会重写 packages/scripts/assets/css/style.css（内容与索引一致，仅行尾差异），
# 这类「内容无变化」的修改不算未提交改动，避免同步脚本被构建产物卡住。
$status = git status --short | Where-Object { $_ -notmatch 'packages/scripts/assets/css/style\.css$' }
if ($status) {
	throw "工作区有未提交改动，先提交或暂存后再同步：`n$($status -join "`n")"
}
if (-not (git diff --quiet --ignore-cr-at-eol)) {
	throw '工作区有实质性改动（git diff 非空），先提交或暂存后再同步'
}

$upstreamUrl = (git remote get-url upstream 2>$null)
if (-not $upstreamUrl) {
	throw '没有 upstream 远端。先执行：git remote add upstream https://github.com/ocsjs/ocsjs.git'
}

git fetch upstream $Ref
if ($LASTEXITCODE -ne 0) { throw "获取 upstream/$Ref 失败" }

$upstreamVersion = (git show "upstream/$Ref`:package.json" | Select-String -Pattern '"version"' | Select-Object -First 1) -replace '.*"version":\s*"([^"]+)".*', '$1'
$upstreamCommit = (git rev-parse --short "upstream/$Ref")
$branch = "codex/sync-upstream-$upstreamVersion"

if (git rev-parse --verify $branch 2>$null) {
	throw "分支 $branch 已存在，换一个基线版本或先删除旧同步分支"
}

git switch -c $branch
if ($LASTEXITCODE -ne 0) { throw "创建分支 $branch 失败" }

$mergeOutput = git merge "upstream/$Ref" --no-ff --no-edit 2>&1
$conflicts = git diff --name-only --diff-filter=U
$mergeExit = $LASTEXITCODE

$report = @()
$report += "# 同步官方 OCS $upstreamVersion（upstream/$Ref @ $upstreamCommit）"
$report += ''
$report += "同步分支：``$branch``"
$report += ''
if ($mergeExit -ne 0 -or $conflicts) {
	$report += '## 合并状态：存在冲突，需要人工解决'
	$report += ''
	$report += '冲突文件：'
	foreach ($file in $conflicts) { $report += "- ``$file``" }
	$report += ''
	$report += '解决原则：平台适配、字体解密、通用提取优先采用上游实现；'
	$report += '保留 OCS Ren 的身份、资源地址、共存守卫与 AI 相关改动；不以整文件覆盖处理冲突。'
} else {
	$report += '## 合并状态：无冲突'
}
$report += ''
$report += '## 验证'
$report += ''
$report += '以下验证由脚本自动执行，结果见本文件末尾的「验证输出」。'

$reportPath = Join-Path $repo 'sync-report.md'
$report | Set-Content -Encoding UTF8 $reportPath
Write-Host "同步说明草稿：$reportPath" -ForegroundColor Green

if ($mergeExit -ne 0 -or $conflicts) {
	Write-Host "`n存在冲突，已停止自动验证。解决冲突后手动运行：" -ForegroundColor Yellow
	Write-Host '  npm run build; npm test; npx --yes pnpm@10.30.3 check'
	exit 2
}

$results = @()
foreach ($step in @(
	@{ Name = '构建'; Cmd = 'npm run build' },
	@{ Name = '测试'; Cmd = 'npm test' },
	@{ Name = '规范检查'; Cmd = 'npx --yes pnpm@10.30.3 check' }
)) {
	Write-Host "`n=== $($step.Name) ===" -ForegroundColor Cyan
	$out = Invoke-Expression $step.Cmd 2>&1 | Out-String
	$results += "### $($step.Name)`n`n退出码：$LASTEXITCODE`n"
	if ($LASTEXITCODE -ne 0) {
		$results += '```'
		$results += ($out -split "`n" | Select-Object -Last 40)
		$results += '```'
		Add-Content -Encoding UTF8 -Path $reportPath -Value ($results -join "`n")
		Write-Host "$($step.Name) 失败，详见 $reportPath" -ForegroundColor Red
		exit 1
	}
}

Add-Content -Encoding UTF8 -Path $reportPath -Value "`n## 验证输出`n`n构建、测试、规范检查全部通过。"
Write-Host "`n同步分支已就绪：$branch" -ForegroundColor Green
Write-Host '下一步：审核 diff，提交后推送并创建 PR 到 main（人工审核后合并）。'
