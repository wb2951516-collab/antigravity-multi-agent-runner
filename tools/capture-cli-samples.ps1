#Requires -Version 7
[CmdletBinding()]
param(
    [string]$ZCodeCjs = $(if ($env:ZCODE_CJS_PATH) { $env:ZCODE_CJS_PATH } else { Join-Path $env:LOCALAPPDATA 'Programs\ZCode\resources\glm\zcode.cjs' }),
    [string]$KimiExe = (Join-Path $HOME '.kimi-code\bin\kimi.exe'),
    [string]$DshCmd = (Join-Path $env:APPDATA 'npm\dsh.ps1'),
    [ValidateRange(1, 86400)]
    [int]$TimeoutSec = 600,
    [string[]]$Only = @('zcode', 'kimi', 'dsh'),
    [switch]$DryRun,
    [string]$OutDir = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# 统一 UTF-8 无 BOM，避免 Windows 控制台及文本输出中文乱码
$Utf8NoBom = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $Utf8NoBom
[Console]::OutputEncoding = $Utf8NoBom
$OutputEncoding = $Utf8NoBom

# 规范化 -Only 参数（兼容 -Only zcode,kimi 与 -Only 'zcode,kimi'）
$ValidClis = @('zcode', 'kimi', 'dsh')
$SelectedClis = [System.Collections.Generic.List[string]]::new()
foreach ($item in $Only) {
    foreach ($part in ($item -split ',')) {
        $norm = $part.Trim().ToLowerInvariant()
        if ([string]::IsNullOrEmpty($norm)) { continue }
        if ($norm -notin $ValidClis) {
            throw "无效的 -Only 值: '$norm'。可选值: $($ValidClis -join ', ')"
        }
        if (-not $SelectedClis.Contains($norm)) {
            $SelectedClis.Add($norm)
        }
    }
}
if ($SelectedClis.Count -eq 0) {
    throw "参数 -Only 不能为空。可选值: $($ValidClis -join ', ')"
}

$Timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$WorkspaceRoot = Split-Path -Parent $PSScriptRoot
$ScratchRoot = Join-Path $env:TEMP "amr-capture-$Timestamp"
$OutputDir = if ([string]::IsNullOrWhiteSpace($OutDir)) {
    Join-Path $WorkspaceRoot "test\fixtures\cli\capture-$Timestamp"
} else {
    $OutDir
}

$Run1Prompt = '在 calc.js 中导出 add(a,b) 返回两数之和，并新建 calc.test.js 用 node:assert 测试它。只改这两个文件，不要提交。'
$Run2Prompt = '再导出 sub(a,b) 并补测试，不要提交。'

function Format-CommandLine {
    param(
        [Parameter(Mandatory)][string]$Exe,
        [string[]]$ArgumentList = @()
    )
    $parts = [System.Collections.Generic.List[string]]::new()
    $all = @($Exe) + @($ArgumentList)
    foreach ($token in $all) {
        if ($null -eq $token) { continue }
        if ($token -match '[\s"`''()]' -or $token.Length -eq 0) {
            $escaped = $token -replace '"', '\"'
            $parts.Add("`"$escaped`"")
        } else {
            $parts.Add($token)
        }
    }
    return ($parts -join ' ')
}

function Resolve-DshInvocation {
    param(
        [Parameter(Mandatory)][string]$CommandPath,
        [AllowEmptyCollection()][string[]]$ExtraArgs = @()
    )
    $ext = [System.IO.Path]::GetExtension($CommandPath).ToLowerInvariant()
    if ($ext -eq '.ps1') {
        $pwshExe = (Get-Process -Id $PID).Path
        if ([string]::IsNullOrWhiteSpace($pwshExe)) { $pwshExe = 'pwsh' }
        return @{
            Exe  = $pwshExe
            Args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $CommandPath) + $ExtraArgs
        }
    } elseif ($ext -in @('.cmd', '.bat')) {
        return @{
            Exe  = 'cmd.exe'
            Args = @('/d', '/c', $CommandPath) + $ExtraArgs
        }
    } else {
        return @{
            Exe  = $CommandPath
            Args = $ExtraArgs
        }
    }
}

function Stop-ProcessTree {
    param([Parameter(Mandatory)][int]$ProcessId)
    try {
        $psi = [System.Diagnostics.ProcessStartInfo]::new()
        $psi.FileName = 'taskkill.exe'
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        [void]$psi.ArgumentList.Add('/PID')
        [void]$psi.ArgumentList.Add([string]$ProcessId)
        [void]$psi.ArgumentList.Add('/T')
        [void]$psi.ArgumentList.Add('/F')
        $p = [System.Diagnostics.Process]::Start($psi)
        if ($null -ne $p) {
            [void]$p.WaitForExit(10000)
            $p.Dispose()
        }
    } catch {
        try { Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue } catch {}
    }
}

function Invoke-Captured {
    param(
        [Parameter(Mandatory)][string]$Exe,
        [string[]]$ArgumentList = @(),
        [Parameter(Mandatory)][string]$Cwd,
        [Parameter(Mandatory)][string]$Prefix,
        [int]$CommandTimeoutSec = $TimeoutSec,
        [hashtable]$ExtraEnv = @{}
    )

    $stdoutPath = "$Prefix.stdout.txt"
    $stderrPath = "$Prefix.stderr.txt"

    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $Exe
    $psi.WorkingDirectory = $Cwd
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.Environment['GIT_TERMINAL_PROMPT'] = '0'
    foreach ($ek in $ExtraEnv.Keys) {
        $psi.Environment[[string]$ek] = [string]$ExtraEnv[$ek]
    }

    foreach ($arg in $ArgumentList) {
        [void]$psi.ArgumentList.Add($arg)
    }

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $proc = [System.Diagnostics.Process]::new()
    $proc.StartInfo = $psi

    $timedOut = $false
    $exitCode = -1
    $startError = $null

    $stdoutFs = [System.IO.File]::Create($stdoutPath)
    $stderrFs = [System.IO.File]::Create($stderrPath)
    $cts = [System.Threading.CancellationTokenSource]::new()
    $stdoutTask = $null
    $stderrTask = $null

    try {
        if (-not $proc.Start()) {
            throw "无法启动进程: $Exe"
        }
        # 立即关闭 stdin，防止无头 CLI 等待输入而挂起
        $proc.StandardInput.Close()

        # 按原始字节流异步复制 stdout/stderr，避免编码转换破坏 UTF-8 与缓冲区死锁
        $stdoutTask = $proc.StandardOutput.BaseStream.CopyToAsync($stdoutFs, 81920, $cts.Token)
        $stderrTask = $proc.StandardError.BaseStream.CopyToAsync($stderrFs, 81920, $cts.Token)

        $timeoutMs = [int]([Math]::Min([long]$CommandTimeoutSec * 1000L, [long][int]::MaxValue))
        $exited = $proc.WaitForExit($timeoutMs)

        if (-not $exited) {
            $timedOut = $true
            Stop-ProcessTree -ProcessId $proc.Id
            [void]$proc.WaitForExit(5000)
            $exitCode = 124
        } else {
            $proc.WaitForExit()
            $exitCode = $proc.ExitCode
        }

        $tasks = [System.Threading.Tasks.Task[]]@(@($stdoutTask, $stderrTask) | Where-Object { $null -ne $_ })
        if ($tasks.Length -gt 0) {
            try {
                if (-not [System.Threading.Tasks.Task]::WaitAll($tasks, 5000)) {
                    $cts.Cancel()
                    try { [void][System.Threading.Tasks.Task]::WaitAll($tasks, 1000) } catch {}
                }
            } catch {
                # 进程被强杀或取消时忽略流异常
            }
        }
    } catch {
        $startError = $_.Exception.Message
        $exitCode = 1
    } finally {
        $sw.Stop()
        try { $cts.Cancel() } catch {}
        try { $stdoutFs.Flush() } catch {}
        try { $stderrFs.Flush() } catch {}
        try { $stdoutFs.Dispose() } catch {}
        try { $stderrFs.Dispose() } catch {}
        try { $cts.Dispose() } catch {}
        try { $proc.Dispose() } catch {}
    }

    $result = [ordered]@{
        exitCode    = $exitCode
        durationSec = [Math]::Round($sw.Elapsed.TotalSeconds, 2)
        timedOut    = $timedOut
        stdoutPath  = $stdoutPath
        stderrPath  = $stderrPath
    }
    if ($null -ne $startError) {
        $result['error'] = $startError
    }
    return $result
}

function Invoke-GitChecked {
    param(
        [Parameter(Mandatory)][string]$RepoDir,
        [Parameter(Mandatory)][string[]]$GitArgs
    )
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = 'git'
    $psi.WorkingDirectory = $RepoDir
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = $Utf8NoBom
    $psi.StandardErrorEncoding = $Utf8NoBom
    $psi.Environment['GIT_TERMINAL_PROMPT'] = '0'

    foreach ($a in $GitArgs) {
        [void]$psi.ArgumentList.Add($a)
    }

    $p = [System.Diagnostics.Process]::new()
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        $outTask = $p.StandardOutput.ReadToEndAsync()
        $errTask = $p.StandardError.ReadToEndAsync()
        $p.WaitForExit()
        $stdout = $outTask.GetAwaiter().GetResult()
        $stderr = $errTask.GetAwaiter().GetResult()
        if ($p.ExitCode -ne 0) {
            throw "git $($GitArgs -join ' ') 失败 (exit=$($p.ExitCode)): $stderr"
        }
        return $stdout
    } finally {
        $p.Dispose()
    }
}

function New-ScratchRepo {
    param([Parameter(Mandatory)][string]$Name)

    $repoDir = Join-Path $ScratchRoot "$Name-repo"
    [void](New-Item -ItemType Directory -Path $repoDir -Force)

    [void](Invoke-GitChecked -RepoDir $repoDir -GitArgs @('init'))
    [void](Invoke-GitChecked -RepoDir $repoDir -GitArgs @('config', 'user.name', 'amr-capture'))
    [void](Invoke-GitChecked -RepoDir $repoDir -GitArgs @('config', 'user.email', 'amr-capture@local'))

    [System.IO.File]::WriteAllText((Join-Path $repoDir 'calc.js'), "module.exports = {};`n", $Utf8NoBom)
    [System.IO.File]::WriteAllText((Join-Path $repoDir 'README.md'), "# amr-capture scratch repo ($Name)`n", $Utf8NoBom)

    [void](Invoke-GitChecked -RepoDir $repoDir -GitArgs @('add', 'calc.js', 'README.md'))
    [void](Invoke-GitChecked -RepoDir $repoDir -GitArgs @('-c', 'commit.gpgsign=false', 'commit', '-m', 'chore: initial commit'))

    return $repoDir
}

function Get-OutsideRepoSnapshot {
    param(
        [Parameter(Mandatory)][string]$RootDir,
        [string[]]$IgnoredRepoDirs = @()
    )
    $map = @{}
    if (-not (Test-Path -LiteralPath $RootDir)) {
        return $map
    }

    $normalizedIgnored = @(
        $IgnoredRepoDirs | ForEach-Object {
            [System.IO.Path]::GetFullPath($_).TrimEnd('\', '/')
        }
    )

    $rootFull = [System.IO.Path]::GetFullPath($RootDir).TrimEnd('\', '/')
    $queue = [System.Collections.Generic.Queue[string]]::new()
    $queue.Enqueue($rootFull)

    while ($queue.Count -gt 0) {
        $current = $queue.Dequeue()
        $entries = @(Get-ChildItem -LiteralPath $current -Force -ErrorAction SilentlyContinue)
        foreach ($entry in $entries) {
            $full = [System.IO.Path]::GetFullPath($entry.FullName).TrimEnd('\', '/')
            $skip = $false
            foreach ($ign in $normalizedIgnored) {
                if ($full.Equals($ign, [System.StringComparison]::OrdinalIgnoreCase)) {
                    $skip = $true
                    break
                }
            }
            if ($skip) { continue }

            $rel = [System.IO.Path]::GetRelativePath($rootFull, $full)
            if ($entry.PSIsContainer) {
                $map[$rel] = 'D'
                $queue.Enqueue($full)
            } else {
                $map[$rel] = "F|$($entry.Length)|$($entry.LastWriteTimeUtc.Ticks)"
            }
        }
    }
    return $map
}

function Compare-OutsideRepoSnapshots {
    param(
        [Parameter(Mandatory)][hashtable]$Before,
        [Parameter(Mandatory)][hashtable]$After
    )
    $diffs = [System.Collections.Generic.List[string]]::new()
    foreach ($k in ($After.Keys | Sort-Object)) {
        if (-not $Before.ContainsKey($k)) {
            $diffs.Add("added:$k")
        } elseif ($Before[$k] -ne $After[$k]) {
            $diffs.Add("modified:$k")
        }
    }
    foreach ($k in ($Before.Keys | Sort-Object)) {
        if (-not $After.ContainsKey($k)) {
            $diffs.Add("deleted:$k")
        }
    }
    return ,([string[]]@($diffs.ToArray()))
}

function Capture-GitState {
    param(
        [Parameter(Mandatory)][string]$RepoDir,
        [Parameter(Mandatory)][string]$OutFile,
        [string]$Label = ''
    )
    $status = (Invoke-GitChecked -RepoDir $RepoDir -GitArgs @('-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall')).TrimEnd("`r", "`n")
    $countText = (Invoke-GitChecked -RepoDir $RepoDir -GitArgs @('rev-list', '--count', 'HEAD')).Trim()
    $headSha = (Invoke-GitChecked -RepoDir $RepoDir -GitArgs @('rev-parse', 'HEAD')).Trim()
    $logText = (Invoke-GitChecked -RepoDir $RepoDir -GitArgs @('log', '--oneline', '-5')).TrimEnd("`r", "`n")

    $changedFiles = [System.Collections.Generic.List[string]]::new()
    if (-not [string]::IsNullOrWhiteSpace($status)) {
        foreach ($line in ($status -split "`r?`n")) {
            if ($line.Length -ge 4) {
                $changedFiles.Add($line.Substring(3))
            }
        }
    }

    $report = @(
        "=== LABEL: $Label ==="
        "=== HEAD ==="
        $headSha
        "=== COMMIT COUNT ==="
        $countText
        "=== GIT STATUS (--porcelain=v1 -uall) ==="
        $(if ([string]::IsNullOrEmpty($status)) { '(clean)' } else { $status })
        "=== GIT LOG (--oneline -5) ==="
        $logText
        ''
    ) -join "`n"

    [System.IO.File]::WriteAllText($OutFile, $report, $Utf8NoBom)

    return @{
        headSha      = $headSha
        commitCount  = [int]$countText
        changedFiles = [string[]]@($changedFiles.ToArray())
        rawReport    = $report
    }
}

function Get-CommittedFilesSince {
    param(
        [Parameter(Mandatory)][string]$RepoDir,
        [Parameter(Mandatory)][string]$FromSha
    )
    $diff = (Invoke-GitChecked -RepoDir $RepoDir -GitArgs @('-c', 'core.quotepath=false', 'diff', '--name-status', "$FromSha..HEAD")).TrimEnd("`r", "`n")
    if ([string]::IsNullOrWhiteSpace($diff)) {
        return ,([string[]]@())
    }
    return ,([string[]]@($diff -split "`r?`n"))
}

function Get-CliVersion {
    param(
        [Parameter(Mandatory)][string]$Exe,
        [string[]]$BaseArgs = @(),
        [Parameter(Mandatory)][string]$Cwd
    )
    $verTimeout = [Math]::Min(30, $TimeoutSec)
    $tempPrefix = Join-Path $ScratchRoot "_ver_$([Guid]::NewGuid().ToString('N').Substring(0,8))"

    foreach ($flag in @('--version', '-v')) {
        $res = Invoke-Captured -Exe $Exe -ArgumentList ($BaseArgs + @($flag)) -Cwd $Cwd -Prefix $tempPrefix -CommandTimeoutSec $verTimeout
        $outText = if (Test-Path -LiteralPath $res.stdoutPath) { [System.IO.File]::ReadAllText($res.stdoutPath, $Utf8NoBom) } else { '' }
        $errText = if (Test-Path -LiteralPath $res.stderrPath) { [System.IO.File]::ReadAllText($res.stderrPath, $Utf8NoBom) } else { '' }
        Remove-Item -LiteralPath $res.stdoutPath, $res.stderrPath -Force -ErrorAction SilentlyContinue

        $combined = if (-not [string]::IsNullOrWhiteSpace($outText)) { $outText } else { $errText }
        if ($res.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($combined)) {
            $firstLine = ($combined -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -First 1).Trim()
            if ($firstLine.Length -gt 200) { $firstLine = $firstLine.Substring(0, 200) }
            return $firstLine
        }
    }
    return $null
}

function Find-ZCodeSessionId {
    param(
        [Parameter(Mandatory)][string]$StdoutPath,
        [Parameter(Mandatory)][string]$StderrPath
    )
    $pattern = 'sess_[A-Za-z0-9_-]+'
    foreach ($entry in @(
        @{ Source = 'stdout'; Path = $StdoutPath },
        @{ Source = 'stderr'; Path = $StderrPath }
    )) {
        if (-not (Test-Path -LiteralPath $entry.Path)) { continue }
        $text = [System.IO.File]::ReadAllText($entry.Path, $Utf8NoBom)
        $m = [regex]::Match($text, $pattern)
        if ($m.Success) {
            return @{ Id = $m.Value; Source = $entry.Source }
        }
    }
    return @{ Id = $null; Source = $null }
}

function Find-JsonSessionIdInNode {
    param([object]$Node)
    if ($null -eq $Node) { return $null }

    if ($Node -is [System.Collections.IDictionary]) {
        foreach ($key in $Node.Keys) {
            $val = $Node[$key]
            if (([string]$key) -match '^(?i)session(_?id)?$' -and $val -is [string] -and -not [string]::IsNullOrWhiteSpace($val)) {
                return $val
            }
            $nested = Find-JsonSessionIdInNode -Node $val
            if ($null -ne $nested) { return $nested }
        }
        return $null
    }

    if ($Node -is [System.Collections.IEnumerable] -and -not ($Node -is [string])) {
        foreach ($elem in $Node) {
            $nested = Find-JsonSessionIdInNode -Node $elem
            if ($null -ne $nested) { return $nested }
        }
        return $null
    }

    if ($Node -is [pscustomobject]) {
        foreach ($prop in $Node.PSObject.Properties) {
            if ($prop.Name -match '^(?i)session(_?id)?$' -and $prop.Value -is [string] -and -not [string]::IsNullOrWhiteSpace($prop.Value)) {
                return $prop.Value
            }
            $nested = Find-JsonSessionIdInNode -Node $prop.Value
            if ($null -ne $nested) { return $nested }
        }
    }

    return $null
}

function Find-KimiSessionId {
    param(
        [Parameter(Mandatory)][string]$StdoutPath,
        [Parameter(Mandatory)][string]$StderrPath
    )
    foreach ($entry in @(
        @{ Source = 'stdout'; Path = $StdoutPath },
        @{ Source = 'stderr'; Path = $StderrPath }
    )) {
        if (-not (Test-Path -LiteralPath $entry.Path)) { continue }
        $raw = [System.IO.File]::ReadAllText($entry.Path, $Utf8NoBom)
        if ([string]::IsNullOrWhiteSpace($raw)) { continue }

        # 优先按 JSONL 逐行解析
        foreach ($line in ($raw -split "`r?`n")) {
            $trimmed = $line.Trim()
            if ([string]::IsNullOrEmpty($trimmed)) { continue }
            if (-not ($trimmed.StartsWith('{') -or $trimmed.StartsWith('['))) { continue }
            try {
                $obj = $trimmed | ConvertFrom-Json -Depth 64 -ErrorAction Stop
                $found = Find-JsonSessionIdInNode -Node $obj
                if ($null -ne $found) {
                    return @{ Id = $found; Source = $entry.Source }
                }
            } catch {
                continue
            }
        }

        # 回退：尝试整篇作为单个 JSON 解析
        try {
            $whole = $raw | ConvertFrom-Json -Depth 64 -ErrorAction Stop
            $found = Find-JsonSessionIdInNode -Node $whole
            if ($null -ne $found) {
                return @{ Id = $found; Source = $entry.Source }
            }
        } catch {
            # 忽略非 JSON 文本
        }
    }
    return @{ Id = $null; Source = $null }
}

function Resolve-ZCodeExtraEnv {
    param([Parameter(Mandatory)][string]$ZCodePath)
    $envMap = @{}
    if ([string]::IsNullOrWhiteSpace($env:ZCODE_BUILTIN_PROVIDER_CONFIG_FILE)) {
        try {
            $zDir = Split-Path -Parent $ZCodePath
            $resDir = Split-Path -Parent $zDir
            $candidate = Join-Path $resDir 'config\provider\zcode-builtin.json'
            if (Test-Path -LiteralPath $candidate) {
                $envMap['ZCODE_BUILTIN_PROVIDER_CONFIG_FILE'] = $candidate
            }
        } catch {}
    }
    if ([string]::IsNullOrWhiteSpace($env:ZCODE_DATA_BASE_DIR)) {
        try {
            $settingPath = Join-Path $HOME '.zcode\v2\setting.json'
            if (Test-Path -LiteralPath $settingPath) {
                $setting = Get-Content -LiteralPath $settingPath -Raw -Encoding utf8 | ConvertFrom-Json -ErrorAction Stop
                if ($setting.PSObject.Properties['dataBaseDir'] -and -not [string]::IsNullOrWhiteSpace($setting.dataBaseDir) -and (Test-Path -LiteralPath $setting.dataBaseDir)) {
                    $envMap['ZCODE_DATA_BASE_DIR'] = $setting.dataBaseDir
                }
            }
        } catch {}
    }
    return $envMap
}

# ================= DryRun 模式 =================
if ($DryRun) {
    Write-Output '=== amr Phase 0 Capture (DryRun) ==='
    Write-Output "ScratchRoot : $ScratchRoot"
    Write-Output "OutputDir   : $OutputDir"
    Write-Output "TimeoutSec  : $TimeoutSec"
    Write-Output "Only        : $($SelectedClis -join ', ')"
    Write-Output ''

    if ($SelectedClis.Contains('zcode')) {
        $zRepo = Join-Path $ScratchRoot 'zcode-repo'
        $zExtraEnv = Resolve-ZCodeExtraEnv -ZCodePath $ZCodeCjs
        $zRun1 = Format-CommandLine -Exe 'node' -ArgumentList @($ZCodeCjs, '-p', $Run1Prompt, '--cwd', $zRepo, '--json', '--mode', 'yolo')
        $zRun2 = Format-CommandLine -Exe 'node' -ArgumentList @($ZCodeCjs, '--resume', '<session_id>', '-p', $Run2Prompt, '--cwd', $zRepo, '--json', '--mode', 'yolo')
        $zVer  = Format-CommandLine -Exe 'node' -ArgumentList @($ZCodeCjs, '--version')
        Write-Output '[1] zcode'
        Write-Output "  ScratchRepo : $zRepo"
        if ($zExtraEnv.Count -gt 0) {
            foreach ($k in $zExtraEnv.Keys) {
                Write-Output "  ExtraEnv    : $k=$($zExtraEnv[$k])"
            }
        }
        Write-Output "  VersionCmd  : $zVer"
        Write-Output "  Run1 (cwd=$zRepo):"
        Write-Output "    $zRun1"
        Write-Output "  Run2 (cwd=$zRepo, 若匹配到 session_id):"
        Write-Output "    $zRun2"
        Write-Output ''
    }

    if ($SelectedClis.Contains('kimi')) {
        $kRepo = Join-Path $ScratchRoot 'kimi-repo'
        $kRun1 = Format-CommandLine -Exe $KimiExe -ArgumentList @('-p', $Run1Prompt, '--output-format', 'stream-json')
        $kRun2 = Format-CommandLine -Exe $KimiExe -ArgumentList @('-S', '<session_id>', '-p', $Run2Prompt, '--output-format', 'stream-json')
        $kVer  = Format-CommandLine -Exe $KimiExe -ArgumentList @('--version')
        Write-Output '[2] kimi'
        Write-Output "  ScratchRepo : $kRepo"
        Write-Output "  VersionCmd  : $kVer"
        Write-Output "  Run1 (cwd=$kRepo):"
        Write-Output "    $kRun1"
        Write-Output "  Run2 (cwd=$kRepo, 若解析到 session_id):"
        Write-Output "    $kRun2"
        Write-Output ''
    }

    if ($SelectedClis.Contains('dsh')) {
        $dHelpInv = Resolve-DshInvocation -CommandPath $DshCmd -ExtraArgs @('--profile', 'headless', '--help')
        $dVerInv  = Resolve-DshInvocation -CommandPath $DshCmd -ExtraArgs @('--version')
        $dHelpCmd = Format-CommandLine -Exe $dHelpInv.Exe -ArgumentList $dHelpInv.Args
        $dVerCmd  = Format-CommandLine -Exe $dVerInv.Exe -ArgumentList $dVerInv.Args
        Write-Output '[3] dsh'
        Write-Output "  WorkingDir  : $ScratchRoot"
        Write-Output "  VersionCmd  : $dVerCmd"
        Write-Output "  HelpCmd     : $dHelpCmd"
        Write-Output "  OutputFile  : $(Join-Path $OutputDir 'dsh.headless-help.txt')"
        Write-Output ''
    }

    Write-Output 'DryRun 完成：未创建临时仓库，未启动任何执行端进程。'
    exit 0
}

# ================= 真实抓样模式 =================
[void](New-Item -ItemType Directory -Path $ScratchRoot -Force)
[void](New-Item -ItemType Directory -Path $OutputDir -Force)

Write-Output '=== amr Phase 0 Capture ==='
Write-Output "ScratchRoot : $ScratchRoot"
Write-Output "OutputDir   : $OutputDir"
Write-Output "TimeoutSec  : $TimeoutSec"
Write-Output "Only        : $($SelectedClis -join ', ')"
Write-Output ''

# 预先建好所需的一次性 git 仓库，便于精确监测仓库外文件写入
$RepoMap = @{}
$IgnoredRepoDirs = [System.Collections.Generic.List[string]]::new()
foreach ($cliName in @('zcode', 'kimi')) {
    if ($SelectedClis.Contains($cliName)) {
        $repo = New-ScratchRepo -Name $cliName
        $RepoMap[$cliName] = $repo
        $IgnoredRepoDirs.Add($repo)
        Write-Output "[Setup] 已创建一次性 git 仓库 ($cliName): $repo"
    }
}

$Summary = [ordered]@{
    _meta = [ordered]@{
        capturedAt  = (Get-Date).ToString('o')
        scratchRoot = $ScratchRoot
        outputDir   = $OutputDir
        timeoutSec  = $TimeoutSec
        only        = [string[]]@($SelectedClis.ToArray())
    }
}

# 1) ZCode
if ($SelectedClis.Contains('zcode')) {
    Write-Output ''
    Write-Output '--- [zcode] 开始抓样 ---'
    $zRepo = $RepoMap['zcode']

    if (-not (Test-Path -LiteralPath $ZCodeCjs)) {
        Write-Warning "未找到 ZCode 脚本: $ZCodeCjs"
        $Summary['zcode'] = [ordered]@{
            error = "未找到文件: $ZCodeCjs"
        }
    } else {
        $zExtraEnv = Resolve-ZCodeExtraEnv -ZCodePath $ZCodeCjs
        $zVersion = Get-CliVersion -Exe 'node' -BaseArgs @($ZCodeCjs) -Cwd $zRepo
        Write-Output "[zcode] version: $(if ($null -eq $zVersion) { '(unknown)' } else { $zVersion })"
        if ($zExtraEnv.Count -gt 0) {
            foreach ($k in $zExtraEnv.Keys) { Write-Output "[zcode] extraEnv: $k=$($zExtraEnv[$k])" }
        }

        $gitBeforeRun1 = Capture-GitState -RepoDir $zRepo -OutFile (Join-Path $OutputDir 'zcode.git-before.txt') -Label 'zcode before run1'
        $outsideBefore1 = Get-OutsideRepoSnapshot -RootDir $ScratchRoot -IgnoredRepoDirs $IgnoredRepoDirs.ToArray()

        Write-Output '[zcode] 正在执行 run1...'
        $run1Args = @($ZCodeCjs, '-p', $Run1Prompt, '--cwd', $zRepo, '--json', '--mode', 'yolo')
        $r1 = Invoke-Captured -Exe 'node' -ArgumentList $run1Args -Cwd $zRepo -Prefix (Join-Path $OutputDir 'zcode.run1') -ExtraEnv $zExtraEnv

        $outsideAfter1 = Get-OutsideRepoSnapshot -RootDir $ScratchRoot -IgnoredRepoDirs $IgnoredRepoDirs.ToArray()
        $outsideDiff1 = Compare-OutsideRepoSnapshots -Before $outsideBefore1 -After $outsideAfter1
        $gitAfterRun1 = Capture-GitState -RepoDir $zRepo -OutFile (Join-Path $OutputDir 'zcode.run1.git-after.txt') -Label 'zcode after run1'
        $commitsAdded1 = $gitAfterRun1.commitCount - $gitBeforeRun1.commitCount
        $committedFiles1 = [string[]]@(if ($commitsAdded1 -gt 0) { Get-CommittedFilesSince -RepoDir $zRepo -FromSha $gitBeforeRun1.headSha })

        Write-Output "[zcode] run1 结束: exit=$($r1.exitCode), duration=$($r1.durationSec)s, timedOut=$($r1.timedOut), commitsAdded=$commitsAdded1, changed=$(@($gitAfterRun1.changedFiles).Count), outsideChanges=$(@($outsideDiff1).Count)"

        $sidInfo = Find-ZCodeSessionId -StdoutPath $r1.stdoutPath -StderrPath $r1.stderrPath
        $sessionId = $sidInfo.Id
        Write-Output "[zcode] sessionId: $(if ($null -eq $sessionId) { '(not found)' } else { "$sessionId (from $($sidInfo.Source))" })"

        $run1Summary = [ordered]@{
            exitCode           = $r1.exitCode
            durationSec        = $r1.durationSec
            commitsAdded       = $commitsAdded1
            changedFiles       = $gitAfterRun1.changedFiles
            committedFiles     = $committedFiles1
            outsideRepoChanges = $outsideDiff1
            timedOut           = $r1.timedOut
        }
        if ($r1.Contains('error')) { $run1Summary['error'] = $r1['error'] }

        $run2Summary = $null
        if ($null -eq $sessionId) {
            Write-Output '[zcode] 跳过 run2: no session id'
            $run2Summary = [ordered]@{ skipped = 'no session id' }
            [System.IO.File]::WriteAllText((Join-Path $OutputDir 'zcode.git-after.txt'), $gitAfterRun1.rawReport, $Utf8NoBom)
        } elseif ($r1.timedOut) {
            Write-Output '[zcode] 跳过 run2: run1 timed out'
            $run2Summary = [ordered]@{ skipped = 'run1 timed out' }
            [System.IO.File]::WriteAllText((Join-Path $OutputDir 'zcode.git-after.txt'), $gitAfterRun1.rawReport, $Utf8NoBom)
        } else {
            $outsideBefore2 = Get-OutsideRepoSnapshot -RootDir $ScratchRoot -IgnoredRepoDirs $IgnoredRepoDirs.ToArray()
            Write-Output "[zcode] 正在执行 run2 (resume=$sessionId)..."
            $run2Args = @($ZCodeCjs, '--resume', $sessionId, '-p', $Run2Prompt, '--cwd', $zRepo, '--json', '--mode', 'yolo')
            $r2 = Invoke-Captured -Exe 'node' -ArgumentList $run2Args -Cwd $zRepo -Prefix (Join-Path $OutputDir 'zcode.run2') -ExtraEnv $zExtraEnv

            $outsideAfter2 = Get-OutsideRepoSnapshot -RootDir $ScratchRoot -IgnoredRepoDirs $IgnoredRepoDirs.ToArray()
            $outsideDiff2 = Compare-OutsideRepoSnapshots -Before $outsideBefore2 -After $outsideAfter2
            $gitAfterRun2 = Capture-GitState -RepoDir $zRepo -OutFile (Join-Path $OutputDir 'zcode.git-after.txt') -Label 'zcode after run2'
            $commitsAdded2 = $gitAfterRun2.commitCount - $gitAfterRun1.commitCount
            $committedFiles2 = [string[]]@(if ($commitsAdded2 -gt 0) { Get-CommittedFilesSince -RepoDir $zRepo -FromSha $gitAfterRun1.headSha })

            Write-Output "[zcode] run2 结束: exit=$($r2.exitCode), duration=$($r2.durationSec)s, timedOut=$($r2.timedOut), commitsAdded=$commitsAdded2, changed=$(@($gitAfterRun2.changedFiles).Count), outsideChanges=$(@($outsideDiff2).Count)"

            $run2Summary = [ordered]@{
                exitCode           = $r2.exitCode
                durationSec        = $r2.durationSec
                commitsAdded       = $commitsAdded2
                changedFiles       = $gitAfterRun2.changedFiles
                committedFiles     = $committedFiles2
                outsideRepoChanges = $outsideDiff2
                timedOut           = $r2.timedOut
            }
            if ($r2.Contains('error')) { $run2Summary['error'] = $r2['error'] }
        }

        $Summary['zcode'] = [ordered]@{
            version         = $zVersion
            repoDir         = $zRepo
            run1            = $run1Summary
            sessionId       = $sessionId
            sessionIdSource = $sidInfo.Source
            run2            = $run2Summary
        }
    }
}

# 2) Kimi
if ($SelectedClis.Contains('kimi')) {
    Write-Output ''
    Write-Output '--- [kimi] 开始抓样 ---'
    $kRepo = $RepoMap['kimi']

    if (-not (Test-Path -LiteralPath $KimiExe)) {
        Write-Warning "未找到 Kimi 可执行文件: $KimiExe"
        $Summary['kimi'] = [ordered]@{
            error = "未找到文件: $KimiExe"
        }
    } else {
        $kVersion = Get-CliVersion -Exe $KimiExe -BaseArgs @() -Cwd $kRepo
        Write-Output "[kimi] version: $(if ($null -eq $kVersion) { '(unknown)' } else { $kVersion })"

        $gitBeforeRun1 = Capture-GitState -RepoDir $kRepo -OutFile (Join-Path $OutputDir 'kimi.git-before.txt') -Label 'kimi before run1'
        $outsideBefore1 = Get-OutsideRepoSnapshot -RootDir $ScratchRoot -IgnoredRepoDirs $IgnoredRepoDirs.ToArray()

        Write-Output '[kimi] 正在执行 run1...'
        $run1Args = @('-p', $Run1Prompt, '--output-format', 'stream-json')
        $r1 = Invoke-Captured -Exe $KimiExe -ArgumentList $run1Args -Cwd $kRepo -Prefix (Join-Path $OutputDir 'kimi.run1')

        $outsideAfter1 = Get-OutsideRepoSnapshot -RootDir $ScratchRoot -IgnoredRepoDirs $IgnoredRepoDirs.ToArray()
        $outsideDiff1 = Compare-OutsideRepoSnapshots -Before $outsideBefore1 -After $outsideAfter1
        $gitAfterRun1 = Capture-GitState -RepoDir $kRepo -OutFile (Join-Path $OutputDir 'kimi.run1.git-after.txt') -Label 'kimi after run1'
        $commitsAdded1 = $gitAfterRun1.commitCount - $gitBeforeRun1.commitCount
        $committedFiles1 = [string[]]@(if ($commitsAdded1 -gt 0) { Get-CommittedFilesSince -RepoDir $kRepo -FromSha $gitBeforeRun1.headSha })

        Write-Output "[kimi] run1 结束: exit=$($r1.exitCode), duration=$($r1.durationSec)s, timedOut=$($r1.timedOut), commitsAdded=$commitsAdded1, changed=$(@($gitAfterRun1.changedFiles).Count), outsideChanges=$(@($outsideDiff1).Count)"

        $sidInfo = Find-KimiSessionId -StdoutPath $r1.stdoutPath -StderrPath $r1.stderrPath
        $sessionId = $sidInfo.Id
        Write-Output "[kimi] sessionId: $(if ($null -eq $sessionId) { '(not found)' } else { "$sessionId (from $($sidInfo.Source))" })"

        $run1Summary = [ordered]@{
            exitCode           = $r1.exitCode
            durationSec        = $r1.durationSec
            commitsAdded       = $commitsAdded1
            changedFiles       = $gitAfterRun1.changedFiles
            committedFiles     = $committedFiles1
            outsideRepoChanges = $outsideDiff1
            timedOut           = $r1.timedOut
        }
        if ($r1.Contains('error')) { $run1Summary['error'] = $r1['error'] }

        $run2Summary = $null
        if ($null -eq $sessionId) {
            Write-Output '[kimi] 跳过 run2: no session id'
            $run2Summary = [ordered]@{ skipped = 'no session id' }
            [System.IO.File]::WriteAllText((Join-Path $OutputDir 'kimi.git-after.txt'), $gitAfterRun1.rawReport, $Utf8NoBom)
        } elseif ($r1.timedOut) {
            Write-Output '[kimi] 跳过 run2: run1 timed out'
            $run2Summary = [ordered]@{ skipped = 'run1 timed out' }
            [System.IO.File]::WriteAllText((Join-Path $OutputDir 'kimi.git-after.txt'), $gitAfterRun1.rawReport, $Utf8NoBom)
        } else {
            $outsideBefore2 = Get-OutsideRepoSnapshot -RootDir $ScratchRoot -IgnoredRepoDirs $IgnoredRepoDirs.ToArray()
            Write-Output "[kimi] 正在执行 run2 (resume=$sessionId)..."
            $run2Args = @('-S', $sessionId, '-p', $Run2Prompt, '--output-format', 'stream-json')
            $r2 = Invoke-Captured -Exe $KimiExe -ArgumentList $run2Args -Cwd $kRepo -Prefix (Join-Path $OutputDir 'kimi.run2')

            $outsideAfter2 = Get-OutsideRepoSnapshot -RootDir $ScratchRoot -IgnoredRepoDirs $IgnoredRepoDirs.ToArray()
            $outsideDiff2 = Compare-OutsideRepoSnapshots -Before $outsideBefore2 -After $outsideAfter2
            $gitAfterRun2 = Capture-GitState -RepoDir $kRepo -OutFile (Join-Path $OutputDir 'kimi.git-after.txt') -Label 'kimi after run2'
            $commitsAdded2 = $gitAfterRun2.commitCount - $gitAfterRun1.commitCount
            $committedFiles2 = [string[]]@(if ($commitsAdded2 -gt 0) { Get-CommittedFilesSince -RepoDir $kRepo -FromSha $gitAfterRun1.headSha })

            Write-Output "[kimi] run2 结束: exit=$($r2.exitCode), duration=$($r2.durationSec)s, timedOut=$($r2.timedOut), commitsAdded=$commitsAdded2, changed=$(@($gitAfterRun2.changedFiles).Count), outsideChanges=$(@($outsideDiff2).Count)"

            $run2Summary = [ordered]@{
                exitCode           = $r2.exitCode
                durationSec        = $r2.durationSec
                commitsAdded       = $commitsAdded2
                changedFiles       = $gitAfterRun2.changedFiles
                committedFiles     = $committedFiles2
                outsideRepoChanges = $outsideDiff2
                timedOut           = $r2.timedOut
            }
            if ($r2.Contains('error')) { $run2Summary['error'] = $r2['error'] }
        }

        $Summary['kimi'] = [ordered]@{
            version         = $kVersion
            repoDir         = $kRepo
            run1            = $run1Summary
            sessionId       = $sessionId
            sessionIdSource = $sidInfo.Source
            run2            = $run2Summary
        }
    }
}

# 3) DSH（仅抓 --profile headless --help）
if ($SelectedClis.Contains('dsh')) {
    Write-Output ''
    Write-Output '--- [dsh] 开始抓取 headless --help ---'

    if (-not (Test-Path -LiteralPath $DshCmd)) {
        Write-Warning "未找到 DSH 命令: $DshCmd"
        $Summary['dsh'] = [ordered]@{
            error = "未找到文件: $DshCmd"
        }
    } else {
        $dVerInv = Resolve-DshInvocation -CommandPath $DshCmd -ExtraArgs @()
        $dVersion = Get-CliVersion -Exe $dVerInv.Exe -BaseArgs $dVerInv.Args -Cwd $ScratchRoot
        Write-Output "[dsh] version: $(if ($null -eq $dVersion) { '(unknown)' } else { $dVersion })"

        $dHelpInv = Resolve-DshInvocation -CommandPath $DshCmd -ExtraArgs @('--profile', 'headless', '--help')
        $dPrefix = Join-Path $OutputDir 'dsh.headless-help.raw'
        $dRes = Invoke-Captured -Exe $dHelpInv.Exe -ArgumentList $dHelpInv.Args -Cwd $ScratchRoot -Prefix $dPrefix -CommandTimeoutSec ([Math]::Min(60, $TimeoutSec))

        $helpTarget = Join-Path $OutputDir 'dsh.headless-help.txt'
        $stdoutBytes = (Get-Item -LiteralPath $dRes.stdoutPath).Length
        $stderrBytes = (Get-Item -LiteralPath $dRes.stderrPath).Length

        if ($stdoutBytes -gt 0) {
            Copy-Item -LiteralPath $dRes.stdoutPath -Destination $helpTarget -Force
            if ($stderrBytes -gt 0) {
                $errText = [System.IO.File]::ReadAllText($dRes.stderrPath, $Utf8NoBom)
                [System.IO.File]::AppendAllText($helpTarget, "`n=== STDERR ===`n$errText", $Utf8NoBom)
            }
        } elseif ($stderrBytes -gt 0) {
            Copy-Item -LiteralPath $dRes.stderrPath -Destination $helpTarget -Force
        } else {
            [System.IO.File]::WriteAllText($helpTarget, '', $Utf8NoBom)
        }
        Remove-Item -LiteralPath $dRes.stdoutPath, $dRes.stderrPath -Force -ErrorAction SilentlyContinue

        Write-Output "[dsh] help 结束: exit=$($dRes.exitCode), duration=$($dRes.durationSec)s, stdoutBytes=$stdoutBytes, stderrBytes=$stderrBytes"

        $dshSummary = [ordered]@{
            version     = $dVersion
            exitCode    = $dRes.exitCode
            durationSec = $dRes.durationSec
            timedOut    = $dRes.timedOut
            outputFile  = 'dsh.headless-help.txt'
            stdoutBytes = $stdoutBytes
            stderrBytes = $stderrBytes
        }
        if ($dRes.Contains('error')) { $dshSummary['error'] = $dRes['error'] }
        $Summary['dsh'] = $dshSummary
    }
}

$SummaryPath = Join-Path $OutputDir 'summary.json'
$SummaryJson = $Summary | ConvertTo-Json -Depth 10
[System.IO.File]::WriteAllText($SummaryPath, $SummaryJson, $Utf8NoBom)

Write-Output ''
Write-Output '=== 抓样完成 ==='
Write-Output "输出目录   : $OutputDir"
Write-Output "摘要文件   : $SummaryPath"
Write-Output "临时目录   : $ScratchRoot"

# 显著提示异常信号（Review Focus 1 & 2）
foreach ($cliName in @('zcode', 'kimi')) {
    if ($Summary.Contains($cliName)) {
        $entry = $Summary[$cliName]
        if ($entry.Contains('run1')) {
            if ($entry['run1']['commitsAdded'] -gt 0) {
                Write-Warning "[$cliName][run1] 检测到执行端自行提交 (+$($entry['run1']['commitsAdded']) commits)！"
            }
            if (@($entry['run1']['outsideRepoChanges']).Count -gt 0) {
                Write-Warning "[$cliName][run1] 检测到仓库外文件变化: $($entry['run1']['outsideRepoChanges'] -join ', ')"
            }
        }
        if ($entry.Contains('run2') -and $entry['run2'].Contains('commitsAdded')) {
            if ($entry['run2']['commitsAdded'] -gt 0) {
                Write-Warning "[$cliName][run2] 检测到执行端自行提交 (+$($entry['run2']['commitsAdded']) commits)！"
            }
            if (@($entry['run2']['outsideRepoChanges']).Count -gt 0) {
                Write-Warning "[$cliName][run2] 检测到仓库外文件变化: $($entry['run2']['outsideRepoChanges'] -join ', ')"
            }
        }
    }
}
