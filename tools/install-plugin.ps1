#Requires -Version 7
[CmdletBinding()]
param(
    [switch]$ForceConfig
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$PluginDir = Join-Path $HOME '.gemini\config\plugins\amr'
$AmrConfigDir = Join-Path $HOME '.amr'
$AmrConfigPath = Join-Path $AmrConfigDir 'executors.yaml'

New-Item -ItemType Directory -Path $PluginDir -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $PluginDir 'assets') -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $PluginDir 'skills\amr') -Force | Out-Null

Copy-Item -LiteralPath (Join-Path $RepoRoot 'plugin.json') -Destination (Join-Path $PluginDir 'plugin.json') -Force
Copy-Item -LiteralPath (Join-Path $RepoRoot 'README.md') -Destination (Join-Path $PluginDir 'README.md') -Force
Copy-Item -LiteralPath (Join-Path $RepoRoot 'assets\logo.svg') -Destination (Join-Path $PluginDir 'assets\logo.svg') -Force
Copy-Item -LiteralPath (Join-Path $RepoRoot 'skills\amr\SKILL.md') -Destination (Join-Path $PluginDir 'skills\amr\SKILL.md') -Force

Write-Output "[amr] 已同步 Antigravity 插件至: $PluginDir"

New-Item -ItemType Directory -Path $AmrConfigDir -Force | Out-Null
if (-not (Test-Path -LiteralPath $AmrConfigPath) -or $ForceConfig) {
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'config\executors.example.yaml') -Destination $AmrConfigPath -Force
    Write-Output "[amr] 已写入执行端配置: $AmrConfigPath"
} else {
    Write-Output "[amr] 已保留现有配置: $AmrConfigPath（如需覆盖请加 -ForceConfig）"
}

Push-Location $RepoRoot
try {
    npm link
    if ($LASTEXITCODE -ne 0) {
        throw "npm link 失败 (exit=$LASTEXITCODE)"
    }
} finally {
    Pop-Location
}

Write-Output '[amr] 全局 CLI 与插件安装完成。请运行 amr doctor 验证。'
