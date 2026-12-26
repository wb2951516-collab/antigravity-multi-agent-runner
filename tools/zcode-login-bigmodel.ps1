#Requires -Version 7
[CmdletBinding()]
param(
    [string]$ZCodeCjs = $(if ($env:ZCODE_CJS_PATH) { $env:ZCODE_CJS_PATH } else { Join-Path $env:LOCALAPPDATA 'Programs\ZCode\resources\glm\zcode.cjs' }),
    [string]$BuiltinConfig = '',
    [string]$DataBaseDir = '',
    [string]$CredentialsFile = (Join-Path $HOME '.amr\zcode-credentials.json'),
    [string]$SecretFile = (Join-Path $HOME '.amr\zcode-credential.secret'),
    [switch]$NoBrowser
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($BuiltinConfig)) {
    $zDir = Split-Path -Parent $ZCodeCjs
    $resDir = Split-Path -Parent $zDir
    $BuiltinConfig = Join-Path $resDir 'config\provider\zcode-builtin.json'
}

if ([string]::IsNullOrWhiteSpace($DataBaseDir)) {
    $settingPath = Join-Path $HOME '.zcode\v2\setting.json'
    if (Test-Path -LiteralPath $settingPath) {
        try {
            $setting = Get-Content -LiteralPath $settingPath -Raw -Encoding utf8 | ConvertFrom-Json -ErrorAction Stop
            if ($setting.PSObject.Properties['dataBaseDir'] -and -not [string]::IsNullOrWhiteSpace($setting.dataBaseDir)) {
                $DataBaseDir = $setting.dataBaseDir
            }
        } catch {}
    }
    if ([string]::IsNullOrWhiteSpace($DataBaseDir)) {
        $DataBaseDir = $HOME
    }
}

# 确保独立于 ZCode 桌面端的 ~/.amr/ 凭证与加密密钥文件就绪（避免与桌面端 OS Keyring 冲突）
$credDir = Split-Path -Parent $CredentialsFile
$secDir = Split-Path -Parent $SecretFile
New-Item -ItemType Directory -Path $credDir -Force | Out-Null
New-Item -ItemType Directory -Path $secDir -Force | Out-Null

if (-not (Test-Path -LiteralPath $SecretFile)) {
    $bytes = [byte[]]::new(32)
    [System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
    $hex = ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
    [System.IO.File]::WriteAllText($SecretFile, $hex, [System.Text.UTF8Encoding]::new($false))
    Write-Output "[amr] 已生成本地独立凭证加密密钥: $SecretFile"
}

$env:ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = $BuiltinConfig
$env:ZCODE_DATA_BASE_DIR = $DataBaseDir
$env:ZCODE_CREDENTIALS_FILE = $CredentialsFile
$env:ZCODE_CREDENTIAL_SECRET_FILE = $SecretFile
Remove-Item Env:ZCODE_CREDENTIAL_SECRET -ErrorAction SilentlyContinue

Write-Output '=== ZCode Standalone CLI 登录 BigModel（解锁 GLM Coding Lite 套餐池）==='
Write-Output "ZCodeCjs        : $ZCodeCjs"
Write-Output "BuiltinConfig   : $BuiltinConfig"
Write-Output "DataBaseDir     : $DataBaseDir"
Write-Output "CredentialsFile : $CredentialsFile（独立文件，不影响 ZCode 桌面端）"
Write-Output "SecretFile      : $SecretFile"
Write-Output '即将启动智谱 OAuth 登录授权，完成后请运行 amr doctor 验证。'
Write-Output ''

$cliArgs = @($ZCodeCjs, 'login', 'bigmodel')
if ($NoBrowser) { $cliArgs += '--no-browser' }

& node @cliArgs
exit $LASTEXITCODE
