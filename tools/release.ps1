<#
.SYNOPSIS
	OCS Ren 发布准备：改版本号、构建、测试、生成校验和，并提示下一步。

.DESCRIPTION
	本脚本不做任何发布动作（不建标签、不推标签、不发 Release）。
	发布由人工完成：审核改动 → 打标签 → 推标签 → 在 GitHub Actions 手动触发 Release OCS Ren。

.PARAMETER Version
	要写入根 package.json 的版本号，例如 1.0.1 或 1.1.0-beta.1。不传则只做检查。

.EXAMPLE
	powershell -ExecutionPolicy Bypass -File tools\release.ps1 -Version 1.0.1
#>
[CmdletBinding()]
param(
	[string]$Version
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
Set-Location $repo

function Invoke-Step([string]$Name, [scriptblock]$Action) {
	Write-Host "`n=== $Name ===" -ForegroundColor Cyan
	& $Action
	if ($LASTEXITCODE -ne 0) {
		throw "$Name 失败（退出码 $LASTEXITCODE）"
	}
}

if ($Version) {
	if ($Version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') {
		throw "版本号格式应为 X.Y.Z 或 X.Y.Z-beta.N：$Version"
	}
	$pkgPath = Join-Path $repo 'package.json'
	$raw = Get-Content -Raw -Encoding UTF8 $pkgPath
	if ($raw -notmatch '"version":\s*"[^"]+"') {
		throw 'package.json 里找不到 version 字段'
	}
	$updated = [regex]::Replace($raw, '"version":\s*"[^"]+"', ('"version": "{0}"' -f $Version), 1)
	[System.IO.File]::WriteAllText($pkgPath, $updated, (New-Object System.Text.UTF8Encoding($false)))
	Write-Host "package.json 版本已改为 $Version" -ForegroundColor Green
}

$pkg = Get-Content -Raw -Encoding UTF8 (Join-Path $repo 'package.json') | ConvertFrom-Json
$repoConfig = Get-Content -Raw -Encoding UTF8 (Join-Path $repo 'packages\scripts\src\config\plus-repository.json') | ConvertFrom-Json

Invoke-Step '构建' { npm run build }
Invoke-Step '测试' { npm test }
Invoke-Step '规范检查' { npx --yes pnpm@10.30.3 check }
Invoke-Step '资源校验（离线）' { node tools/verify-assets.mjs --offline }

$dist = Join-Path $repo 'dist'
$sums = @()
foreach ($name in @('ocs.user.js', 'ocs.meta.js')) {
	$file = Join-Path $dist $name
	if (-not (Test-Path $file)) { throw "缺少构建产物 $file" }
	$sums += ('{0}  {1}' -f (Get-FileHash -Algorithm SHA256 $file).Hash.ToLower(), $name)
}
$sums | Set-Content -Encoding ascii (Join-Path $dist 'SHA256SUMS.txt')

Write-Host "`n=== 准备完成 ===" -ForegroundColor Green
Write-Host "版本：$($pkg.version)"
Write-Host "更新源：$($repoConfig.repository)"
Write-Host "产物：$dist\ocs.user.js、ocs.meta.js、SHA256SUMS.txt"
Write-Host ''
Write-Host '下一步（人工执行，本脚本不会发布）：' -ForegroundColor Yellow
Write-Host '  0. 发布属于对外操作，需要维护者明确授权后再继续'
Write-Host "  1. 审核 git diff，提交本次改动"
Write-Host "  2. git tag v$($pkg.version)；git push origin v$($pkg.version)"
Write-Host "  3. 在 GitHub Actions 手动触发 Release OCS Ren，标签填 v$($pkg.version)"
Write-Host '  4. 发布后确认 Release 附件与 Latest 状态；需要备份时手动执行 git push mirror main --tags'
