# Interactive version management and publish menu for CodexPlugIn.
# Launched by publish.bat. Non-interactive examples:
#   publish.bat patch -Yes
#   publish.bat minor -Notes "更新说明" -Yes
#   publish.bat set -Version 2.1.0 -Yes
#   publish.bat current -Yes
#   publish.bat package-patch
#   publish.bat package
#   publish.bat build
#   publish.bat test
#   publish.bat status
param(
    [string]$Action = "",
    [string]$Version = "",
    [string]$Bump = "",
    [string]$Notes = "",
    [switch]$Yes,
    [switch]$SkipTests
)

$ErrorActionPreference = "Stop"
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -Scope Global -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$repo = "ZhouJun2303/CodexPlugIn"
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
. (Join-Path $PSScriptRoot "gh-retry.ps1")
Set-Location $root

function Invoke-Checked([string]$file, [string[]]$arguments) {
    & $file @arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$file $($arguments -join ' ') 失败（退出码 $LASTEXITCODE）"
    }
}

function Read-JsonFile([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    try { return (Get-Content -Raw -Encoding UTF8 -LiteralPath $path | ConvertFrom-Json) } catch { return $null }
}

function Get-ProjectVersion {
    $csprojPath = Join-Path $root "src\CodexPlugIn.App\CodexPlugIn.App.csproj"
    $text = [IO.File]::ReadAllText($csprojPath)
    $m = [regex]::Match($text, '<Version>(\d+\.\d+\.\d+)</Version>')
    if (-not $m.Success) { throw "CodexPlugIn.App.csproj 中找不到 <Version>" }
    return $m.Groups[1].Value
}

function ConvertTo-Parts([string]$text) {
    if ($text -notmatch '^(\d+)\.(\d+)\.(\d+)$') {
        throw "版本号必须是 x.y.z（例如 2.1.0），当前是：$text"
    }
    return @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
}

function Get-BumpedVersion([string]$current, [string]$part) {
    $n = ConvertTo-Parts $current
    switch ($part.ToLowerInvariant()) {
        "patch" { $n[2]++ }
        "minor" { $n[1]++; $n[2] = 0 }
        "major" { $n[0]++; $n[1] = 0; $n[2] = 0 }
        default { throw "未知的版本升级类型：$part" }
    }
    return "$($n[0]).$($n[1]).$($n[2])"
}

function Test-VersionGreater([string]$left, [string]$right) {
    $a = ConvertTo-Parts $left
    $b = ConvertTo-Parts $right
    for ($i = 0; $i -lt 3; $i++) {
        if ($a[$i] -gt $b[$i]) { return $true }
        if ($a[$i] -lt $b[$i]) { return $false }
    }
    return $false
}

function Set-SingleJsonVersion([string]$path, [string]$newVersion) {
    $text = [IO.File]::ReadAllText($path)
    $pattern = [regex]'("appVersion"\s*:\s*")\d+\.\d+\.\d+(")'
    $match = $pattern.Match($text)
    if (-not $match.Success) { throw "$path 中找不到 appVersion" }
    $updated = $text.Remove($match.Index, $match.Length).Insert(
        $match.Index, $match.Groups[1].Value + $newVersion + $match.Groups[2].Value)
    [IO.File]::WriteAllText($path, $updated, $utf8NoBom)
}

function Set-ProjectVersion([string]$newVersion) {
    ConvertTo-Parts $newVersion | Out-Null
    $csprojPath = Join-Path $root "src\CodexPlugIn.App\CodexPlugIn.App.csproj"
    $monitorPath = Join-Path $root "src\CodexMonitor\CodexMonitor.csproj"
    $readmePath = Join-Path $root "README.md"
    $latestPath = Join-Path $root "latest.json"

    $csproj = [IO.File]::ReadAllText($csprojPath)
    $csprojPattern = [regex]'<Version>\d+\.\d+\.\d+</Version>'
    if (-not $csprojPattern.IsMatch($csproj)) { throw "csproj 中找不到 <Version>x.y.z</Version>" }
    $csprojUpdated = $csprojPattern.Replace($csproj, "<Version>$newVersion</Version>", 1)

    if (-not (Test-Path -LiteralPath $monitorPath)) { throw "找不到 src\CodexMonitor\CodexMonitor.csproj" }
    $monitor = [IO.File]::ReadAllText($monitorPath)
    if (-not $csprojPattern.IsMatch($monitor)) { throw "CodexMonitor.csproj 中找不到 <Version>x.y.z</Version>" }
    $monitorUpdated = $csprojPattern.Replace($monitor, "<Version>$newVersion</Version>", 1)

    $readme = [IO.File]::ReadAllText($readmePath)
    $readmePattern = [regex]'当前版本：\d+\.\d+\.\d+'
    if (-not $readmePattern.IsMatch($readme)) { throw "README.md 中找不到 当前版本：x.y.z" }
    $readmeUpdated = $readmePattern.Replace($readme, "当前版本：$newVersion", 1)

    $latest = [IO.File]::ReadAllText($latestPath)
    $latestPattern = [regex]'("appVersion"\s*:\s*")\d+\.\d+\.\d+(")'
    $match = $latestPattern.Match($latest)
    if (-not $match.Success) { throw "latest.json 中找不到 appVersion" }
    $latestUpdated = $latest.Remove($match.Index, $match.Length).Insert(
        $match.Index, $match.Groups[1].Value + $newVersion + $match.Groups[2].Value)

    [IO.File]::WriteAllText($csprojPath, $csprojUpdated, $utf8NoBom)
    [IO.File]::WriteAllText($monitorPath, $monitorUpdated, $utf8NoBom)
    [IO.File]::WriteAllText($readmePath, $readmeUpdated, $utf8NoBom)
    [IO.File]::WriteAllText($latestPath, $latestUpdated, $utf8NoBom)
}

function Get-CurrentBranch {
    $branch = (Invoke-PublishGit @("branch", "--show-current")).Text
    if (-not $branch) { throw "当前不在任何 git 分支上" }
    return $branch
}

function Get-PublishRemote {
    $remoteText = (Invoke-PublishGit @("remote")).Text
    $remotes = @($remoteText -split "`r?`n" | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
    if ($remotes.Count -eq 0) { throw "当前仓库没有配置 git remote，无法发布" }
    foreach ($name in $remotes) {
        $url = (Invoke-PublishGit @("remote", "get-url", $name)).Text
        if ($url -match 'ZhouJun2303/CodexPlugIn(\.git)?$') { return $name }
    }
    if ($remotes -contains "origin") { return "origin" }
    if ($remotes.Count -eq 1) { return $remotes[0] }
    throw "无法确定用于发布的 git remote：$($remotes -join ', ')"
}

function Assert-Clean {
    $merge = Invoke-PublishGit @("rev-parse", "-q", "--verify", "MERGE_HEAD") -AllowFailure
    if ($merge.Code -eq 0 -and $merge.Text) { throw "有一次合并还没有完成，请先处理后再发布" }
    $statusResult = Invoke-PublishGit @("status", "--porcelain")
    $status = @($statusResult.Text -split "`r?`n" | Where-Object { $_.Trim() })
    if ($status.Count -eq 0) { return }
    $untracked = @($status | Where-Object { $_ -match '^\?\?' })
    if ($untracked.Count -gt 0) {
        throw "工作区还有未提交的改动，请先提交或清理。`n$($status -join "`n")"
    }
    $work = Invoke-PublishGit @("diff", "--raw")
    $index = Invoke-PublishGit @("diff", "--cached", "--raw")
    if ($work.Text -or $index.Text) {
        throw "工作区还有未提交的改动，请先提交或暂存。`n$($status -join "`n")"
    }
}

function Get-RemoteReleaseState {
    $remote = Get-PublishRemote
    $listed = Invoke-PublishProcess -Command git -Arguments @(
        "-C", $root, "ls-remote", "--heads", $remote, "refs/heads/release"
    ) -What "查询远程 release 分支"
    if ($listed.Code -ne 0) { throw "无法读取远程 release 分支：$($listed.Text)" }
    if (-not $listed.Stdout) {
        return [pscustomobject]@{ Exists = $false; Commit = ""; Manifest = $null; Remote = $remote }
    }

    $fetched = $null
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        $fetched = Invoke-PublishProcess -Command git -Arguments @(
            "-C", $root, "fetch", "--quiet", "--force", $remote, "+refs/heads/release:refs/remotes/$remote/release"
        ) -What "读取远程 release 分支（第 $attempt/3 次）"
        if ($fetched.Code -eq 0) { break }
        if ($attempt -lt 3) { Start-Sleep -Seconds (2 * $attempt) }
    }
    if ($fetched.Code -ne 0) { throw "无法读取远程 release 分支：$($fetched.Text)" }

    $commit = (Invoke-PublishGit @("rev-parse", "refs/remotes/$remote/release")).Text
    $manifest = $null
    $shown = Invoke-PublishGit @("show", "refs/remotes/$remote/release:latest.json") -AllowFailure
    if ($shown.Code -eq 0 -and $shown.Text) {
        try { $manifest = ($shown.Text | ConvertFrom-Json) } catch { $manifest = $null }
    }
    return [pscustomobject]@{ Exists = $true; Commit = $commit; Manifest = $manifest; Remote = $remote }
}

function Test-ManifestPublished([string]$version, [object]$state) {
    if (-not $state -or -not $state.Exists -or -not $state.Manifest) { return $false }
    if ([string]$state.Manifest.appVersion -ne $version) { return $false }
    $windows = $state.Manifest.downloads.windows
    if (-not $windows) { return $false }
    $escaped = [regex]::Escape($version)
    return ([string]$windows.url -match "/releases/download/v$escaped/CodexPlugIn\.exe$" -and
        ([string]$windows.sha256) -match '^[0-9a-fA-F]{64}$')
}

function Assert-ReleaseAvailable([string]$version) {
    Assert-GhAuthenticated
    $tag = "v$version"
    $releaseExists = Test-GitHubRelease $tag $repo
    $state = Get-RemoteReleaseState
    if ($releaseExists -and (Test-ManifestPublished $version $state)) {
        throw "GitHub 和 release 分支上已经发布了 v$version，请把版本号加高。"
    }
    return [pscustomobject]@{ ReleaseExists = $releaseExists; RemoteState = $state }
}

function Get-ChangelogNotes([string]$baseCommit, [string]$version) {
    $logText = ""
    if ($baseCommit) {
        $logText = (Invoke-PublishGit @("log", "--no-merges", "--pretty=format:%s", "-n", "30", "$baseCommit..HEAD") -AllowFailure).Text
    } else {
        $prevTag = Invoke-PublishGit @("describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD") -AllowFailure
        if ($prevTag.Code -eq 0 -and $prevTag.Text) {
            $logText = (Invoke-PublishGit @("log", "--no-merges", "--pretty=format:%s", "-n", "30", "$($prevTag.Text)..HEAD") -AllowFailure).Text
        } else {
            $logText = (Invoke-PublishGit @("log", "--no-merges", "--pretty=format:%s", "-n", "30", "HEAD") -AllowFailure).Text
        }
    }
    $subjects = @($logText -split "`r?`n" | Where-Object { $_ })
    $lines = @()
    foreach ($subject in $subjects) {
        $text = "$subject".Trim()
        if (-not $text) { continue }
        if ($text -match '^chore:\s*(版本|发布|合并|恢复.*发布清单)(\s|$)') { continue }
        $lines += "· $text"
    }
    if ($lines.Count -eq 0) { return "· 版本 $version" }
    return ("✨ 更新内容`n" + ($lines -join "`n"))
}

function Get-AiNoteTools {
    $script = Join-Path $root "scripts\release-notes.mjs"
    $lines = @(& node $script list 2>$null)
    if ($LASTEXITCODE -ne 0) { return @() }
    $tools = @()
    foreach ($line in $lines) {
        $text = "$line".Trim()
        if (-not $text) { continue }
        $parts = $text -split '\|'
        if ($parts.Count -lt 2) { continue }
        $tools += [pscustomobject]@{ Id = $parts[0]; Label = $parts[1] }
    }
    return $tools
}

function Get-PreferredAiTool([object[]]$tools) {
    $path = Join-Path $root ".git\codexplugin-release-ai"
    if (-not (Test-Path -LiteralPath $path)) { return "" }
    $saved = (Get-Content -Raw -Encoding UTF8 -LiteralPath $path).Trim()
    foreach ($tool in $tools) {
        if ($tool.Id -eq $saved) { return $saved }
    }
    return ""
}

function Save-PreferredAiTool([string]$id) {
    $path = Join-Path $root ".git\codexplugin-release-ai"
    [IO.File]::WriteAllText($path, $id, $utf8NoBom)
}

function Invoke-AiReleaseNotes([string]$toolId, [string]$version, [string]$baseCommit, [string]$remote) {
    $dir = Join-Path ([IO.Path]::GetTempPath()) ("codexplugin-notes-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $mdPath = Join-Path $dir "notes.md"
    $textPath = Join-Path $dir "notes.txt"
    $errorPath = Join-Path $dir "error.txt"
    try {
        $arguments = @(
            (Join-Path $root "scripts\release-notes.mjs"), "generate",
            "--tool", $toolId,
            "--version", $version,
            "--root", $root,
            "--md", $mdPath,
            "--text", $textPath,
            "--error", $errorPath
        )
        if ($baseCommit.Trim()) { $arguments += @("--base", $baseCommit.Trim()) }
        if ($remote.Trim()) { $arguments += @("--remote", $remote.Trim()) }
        & node @arguments 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $textPath)) {
            if (Test-Path -LiteralPath $errorPath) {
                $message = (Get-Content -Raw -Encoding UTF8 -LiteralPath $errorPath).Trim()
                if ($message) { Write-Host $message }
            }
            return $null
        }
        return [pscustomobject]@{
            Markdown = (Get-Content -Raw -Encoding UTF8 -LiteralPath $mdPath).Trim()
            Text = (Get-Content -Raw -Encoding UTF8 -LiteralPath $textPath).Trim()
        }
    } finally {
        Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Read-AiReleaseNotes([string]$version, [string]$baseCommit, [string]$remote) {
    $tools = @(Get-AiNoteTools)
    if ($tools.Count -eq 0) {
        Write-Host "没有找到 claude、codex、grok、cursor-agent，更新说明改用提交摘要。"
        return $null
    }
    $preferred = Get-PreferredAiTool $tools
    while ($true) {
        Write-Host ""
        Write-Host "生成更新说明"
        for ($i = 0; $i -lt $tools.Count; $i++) {
            $suffix = ""
            if ($tools[$i].Id -eq $preferred) { $suffix = "  （上次使用）" }
            Write-Host "$($i + 1)  $($tools[$i].Label)$suffix"
        }
        $skipIndex = $tools.Count + 1
        Write-Host "$skipIndex  不用 Agent，按提交自动汇总"
        $default = 1
        for ($i = 0; $i -lt $tools.Count; $i++) {
            if ($tools[$i].Id -eq $preferred) { $default = $i + 1 }
        }
        $choice = Read-Host "请选择（直接回车用 $default）"
        if ($null -eq $choice -or -not "$choice".Trim()) { $choice = "$default" }
        $index = 0
        if (-not [int]::TryParse("$choice".Trim(), [ref]$index) -or $index -lt 1 -or $index -gt $skipIndex) {
            Write-Host "没有这个选项"
            continue
        }
        if ($index -eq $skipIndex) { return $null }
        $tool = $tools[$index - 1]
        Write-Host "正在调用 $($tool.Label) 生成更新说明，可能需要几十秒…"
        $notes = Invoke-AiReleaseNotes $tool.Id $version $baseCommit $remote
        if (-not $notes) {
            $answer = Read-Host "换一个 Agent 重试输入 r，直接回车改用提交摘要"
            if ($answer -eq "r" -or $answer -eq "R") {
                $preferred = ""
                continue
            }
            return $null
        }
        Save-PreferredAiTool $tool.Id
        return $notes
    }
}

function Invoke-Tests {
    Write-Host ""
    Write-Host "== 运行版本检查、构建、测试与自检 ==" -ForegroundColor Cyan
    Invoke-Checked "node" @("scripts\check-versions.mjs")
    Invoke-Checked "dotnet" @("build", "CodexPlugIn.sln", "-c", "Release", "-v", "q")
    Invoke-Checked "node" @("tests\runtime.test.js")
    Invoke-Checked "node" @("tests\update.test.js")
    Invoke-Checked "node" @("scripts\release-notes.test.mjs")
    Invoke-Checked "dotnet" @("src\CodexPlugIn.App\bin\Release\net9.0-windows\win-x64\CodexPlugIn.dll", "--self-test")
    & (Join-Path $PSScriptRoot "publish.test.ps1")
    Write-Host "全部测试通过。" -ForegroundColor Green
}

function Invoke-Package {
    Write-Host ""
    Write-Host "== 生成自包含单文件 exe ==" -ForegroundColor Cyan
    & (Join-Path $PSScriptRoot "package-windows.ps1")
}

function Stop-RunningApp {
    $procs = @(Get-Process -Name "CodexPlugIn" -ErrorAction SilentlyContinue)
    if ($procs.Count -eq 0) { return }
    Write-Host "结束正在运行的 CodexPlugIn 进程..." -ForegroundColor Yellow
    $failed = @()
    foreach ($proc in $procs) {
        try {
            Stop-Process -Id $proc.Id -Force -ErrorAction Stop
            Write-Host "已结束进程 $($proc.Id)"
        } catch {
            $failed += $proc.Id
        }
    }
    if ($failed.Count -gt 0) {
        Write-Host "CodexPlugIn 以管理员权限运行，正在请求管理员权限结束进程：$($failed -join ', ')" -ForegroundColor Yellow
        $command = "try { Stop-Process -Id $($failed -join ',') -Force -ErrorAction Stop } catch { exit 1 }"
        try {
            $elevated = Start-Process -FilePath "powershell.exe" -Verb RunAs -Wait -PassThru -WindowStyle Hidden `
                -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", $command)
            if ($elevated.ExitCode -ne 0) { throw "管理员进程返回退出码 $($elevated.ExitCode)" }
        } catch {
            Write-Host "管理员权限结束进程失败：$($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
    $deadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $deadline -and @(Get-Process -Name "CodexPlugIn" -ErrorAction SilentlyContinue).Count -gt 0) {
        Start-Sleep -Milliseconds 100
    }
    $left = @(Get-Process -Name "CodexPlugIn" -ErrorAction SilentlyContinue)
    if ($left.Count -gt 0) {
        throw "无法结束正在运行的 CodexPlugIn 进程（PID: $($left.Id -join ', ')），请手动退出后重试。"
    }
}

function Start-BuiltApp {
    $exe = Join-Path $root "publish\CodexPlugIn.exe"
    if (-not (Test-Path -LiteralPath $exe)) { throw "publish\CodexPlugIn.exe 未生成" }
    Write-Host "打开 $exe" -ForegroundColor Cyan
    Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe)
}

function Invoke-BuildLocal {
    Stop-RunningApp
    Invoke-Package
    Write-Host "完成：publish\CodexPlugIn.exe（版本 $(Get-ProjectVersion)）" -ForegroundColor Green
    Start-BuiltApp
}

function New-LocalArtifacts([string]$version, [string]$releaseNotes, [bool]$skipTests, [int]$appCode) {
    if ($skipTests) {
        Invoke-Checked "node" @("scripts\check-versions.mjs", "--tag", "v$version")
    } else {
        Invoke-Tests
    }
    Invoke-Package
    $notesText = if ($releaseNotes.Trim()) { $releaseNotes.Trim() } else { Get-ChangelogNotes "" $version }
    $nodeArgs = @(
        (Join-Path $root "scripts\write-latest.mjs"),
        "--root", $root,
        "--version", $version,
        "--tag", "v$version",
        "--repo", $repo,
        "--exe", (Join-Path $root "publish\CodexPlugIn.exe"),
        "--out", (Join-Path $root "publish\latest.json"),
        "--sums", (Join-Path $root "publish\SHA256SUMS.txt"),
        "--notes-out", (Join-Path $root "publish\release-notes.md"),
        "--app-code", "$appCode"
    )
    if ($notesText.Trim()) { $nodeArgs += @("--notes", $notesText) }
    Invoke-Checked "node" $nodeArgs
    Write-Host "已生成发布产物（未推送）：publish\CodexPlugIn.exe、publish\latest.json、publish\SHA256SUMS.txt、publish\release-notes.md" -ForegroundColor Green
}

function Enter-ReleaseBranch([string]$sourceBranch, [object]$remoteState) {
    $refExists = Invoke-PublishGit @("show-ref", "--verify", "--quiet", "refs/heads/release") -AllowFailure
    $localExists = $refExists.Code -eq 0
    if ($localExists) {
        Invoke-PublishGit @("checkout", "release") | Out-Null
        if ($remoteState.Exists) {
            $localCommit = (Invoke-PublishGit @("rev-parse", "HEAD")).Text
            $remoteCommit = [string]$remoteState.Commit
            if ($localCommit -ne $remoteCommit) {
                $isAncestor = Invoke-PublishGit @("merge-base", "--is-ancestor", $localCommit, $remoteCommit) -AllowFailure
                if ($isAncestor.Code -eq 0) {
                    Invoke-PublishGit @("merge", "--ff-only", $remoteCommit) | Out-Null
                } else {
                    $localAhead = Invoke-PublishGit @("merge-base", "--is-ancestor", $remoteCommit, $localCommit) -AllowFailure
                    if ($localAhead.Code -ne 0) {
                        throw "本地 release 与远程 release 已分叉，请先手动对齐后再发布"
                    }
                    Write-PublishLog "检测到本地 release 有未完成的发布提交，继续沿用"
                }
            }
        }
        $restoreCommit = (Invoke-PublishGit @("rev-parse", "HEAD")).Text
        return [pscustomobject]@{ Created = $false; RestoreCommit = $restoreCommit }
    }

    if ($remoteState.Exists) {
        Invoke-PublishGit @("checkout", "-b", "release", $remoteState.Commit) | Out-Null
    } else {
        Invoke-PublishGit @("checkout", "-b", "release", $sourceBranch) | Out-Null
    }
    $restoreCommit = (Invoke-PublishGit @("rev-parse", "HEAD")).Text
    return [pscustomobject]@{ Created = $true; RestoreCommit = $restoreCommit }
}

function Merge-ReleaseBranch([string]$sourceBranch, [string]$targetVersion) {
    $merge = Invoke-PublishGit @("merge", "--no-edit", "-m", "chore: 合并 $sourceBranch", $sourceBranch) -AllowFailure
    if ($merge.Code -eq 0) { return }

    $unmergedResult = Invoke-PublishGit @("diff", "--name-only", "--diff-filter=U")
    $unmerged = @($unmergedResult.Text -split "`r?`n" | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
    if ($unmerged.Count -eq 1 -and $unmerged[0] -eq "latest.json") {
        Invoke-PublishGit @("checkout", "--ours", "--", "latest.json") | Out-Null
        Set-SingleJsonVersion (Join-Path $root "latest.json") $targetVersion
        Invoke-PublishGit @("add", "--", "latest.json") | Out-Null
        Invoke-PublishGit @("commit", "-m", "chore: 合并 $sourceBranch") | Out-Null
        Write-Host "latest.json 已保留 release 的下载信息，并将 appVersion 更新为 $targetVersion" -ForegroundColor DarkYellow
        return
    }

    $merging = Invoke-PublishGit @("rev-parse", "-q", "--verify", "MERGE_HEAD") -AllowFailure
    if ($merging.Code -eq 0 -and $merging.Text) { Invoke-PublishGit @("merge", "--abort") -AllowFailure | Out-Null }
    $names = if ($unmerged.Count -gt 0) { $unmerged -join "、" } else { "没有冲突文件" }
    $detail = (($merge.Text + "`n" + $merge.Stderr).Trim())
    throw "无法把 $sourceBranch 合并进 release。`n冲突：$names`n$detail"
}

function Invoke-ReleaseFlow {
    param(
        [string]$Bump = "",
        [string]$SetVersion = "",
        [switch]$Publish,
        [switch]$PackageOnly,
        [string]$ReleaseNotes = "",
        [string]$ReleaseNotesMarkdown = "",
        [switch]$Confirm,
        [switch]$SkipTests
    )

    if (-not $Publish -and -not $PackageOnly) { $PackageOnly = $true }
    Assert-Clean

    $current = Get-ProjectVersion
    $target = $current
    if ($Bump) { $target = Get-BumpedVersion $current $Bump }
    if ($SetVersion) { $target = $SetVersion.Trim() }
    ConvertTo-Parts $target | Out-Null
    if ($target -ne $current -and -not (Test-VersionGreater $target $current)) {
        throw "新版本 $target 必须高于当前版本 $current"
    }

    $branch = Get-CurrentBranch
    $startCommit = (Invoke-PublishGit @("rev-parse", "HEAD")).Text
    $remote = if ($Publish) { Get-PublishRemote } else { "" }
    $rootLatestBefore = Read-JsonFile (Join-Path $root "latest.json")

    $availability = $null
    if ($Publish) {
        $availability = Assert-ReleaseAvailable $target
    }

    $baseCommit = if ($Publish -and $availability.RemoteState.Exists) { [string]$availability.RemoteState.Commit } else { "" }
    $notesMarkdown = $ReleaseNotesMarkdown
    $notesSource = if ($ReleaseNotes.Trim()) { "手动填写" } else { "" }
    if (-not $ReleaseNotes -and -not $Confirm) {
        if ($Publish) {
            $aiNotes = Read-AiReleaseNotes $target $baseCommit $remote
            if ($aiNotes) {
                $ReleaseNotes = $aiNotes.Text
                $notesMarkdown = $aiNotes.Markdown
                $notesSource = "Agent 总结"
            }
        } else {
            $entered = Read-Host "更新说明（留空使用自动汇总）"
            $entered = if ($null -eq $entered) { "" } else { "$entered".Trim() }
            if ($entered) {
                $ReleaseNotes = $entered
                $notesSource = "手动填写"
            }
        }
    }
    if (-not $ReleaseNotes) {
        $ReleaseNotes = Get-ChangelogNotes $baseCommit $target
        if (-not $notesSource) { $notesSource = "按提交自动汇总" }
    }

    Write-Host ""
    Write-Host "当前版本：$current"
    Write-Host "目标版本：$target"
    Write-Host "当前分支：$branch"
    if ($Publish) {
        Write-Host "发布远程：$remote（$repo）"
        if ($branch -eq "release") {
            Write-Host "将在 release 分支上打包、创建 GitHub Release 并推送"
        } else {
            Write-Host "将提交版本号、推送 $branch，合并到 release 后打包并发布，完成后回到 $branch"
        }
    } else {
        Write-Host "只生成发布产物，不上传、不打 tag"
    }
    Write-Host "更新说明（$notesSource）："
    Write-Host $ReleaseNotes

    if (-not $Confirm) {
        $answer = Read-Host "输入 y 开始"
        $answer = if ($null -eq $answer) { "" } else { "$answer".Trim() }
        if ($answer -notmatch '^(y|yes)$') {
            Write-Host "已取消。"
            return $false
        }
    }

    $baseRootCode = 1
    if ($rootLatestBefore -and [int]$rootLatestBefore.appCode -gt $baseRootCode) { $baseRootCode = [int]$rootLatestBefore.appCode }
    $packageAppCode = if ($rootLatestBefore -and $target -eq [string]$rootLatestBefore.appVersion) { $baseRootCode } else { $baseRootCode + 1 }

    $publishAppCode = 1
    if ($Publish) {
        $basePublishCode = $baseRootCode
        if ($availability.RemoteState.Manifest -and [int]$availability.RemoteState.Manifest.appCode -gt 1) {
            $basePublishCode = [int]$availability.RemoteState.Manifest.appCode
        }
        $publishAppCode = $basePublishCode + 1
    }

    if ($target -ne $current) {
        Write-PublishLog "更新版本号：$current -> $target"
        try {
            Set-ProjectVersion $target
            Invoke-PublishGit @("add", "--", "src/CodexPlugIn.App/CodexPlugIn.App.csproj", "src/CodexMonitor/CodexMonitor.csproj", "README.md", "latest.json") | Out-Null
            Invoke-PublishGit @("commit", "-m", "chore: 版本 $target") | Out-Null
        } catch {
            Invoke-PublishGit @("reset", "--hard", $startCommit) -AllowFailure | Out-Null
            throw
        }
        Write-PublishLog "已提交版本号 $target（当前分支 $branch）"
    }

    if ($PackageOnly) {
        New-LocalArtifacts $target $ReleaseNotes ([bool]$SkipTests) $packageAppCode
        return $true
    }

    $stagePath = Join-Path $root ".git\codexplugin-publish-stage"
    if (Test-Path -LiteralPath $stagePath) { Remove-Item -LiteralPath $stagePath -Force }
    $switched = $false
    $releaseCreated = $false
    $restoreReleaseCommit = ""
    $cleanupCreatedRelease = $false

    try {
        if ($branch -ne "release") {
            Push-PublishRef $root $remote "refs/heads/${branch}:refs/heads/${branch}" "推送分支 $branch"
            $switched = $true
            $entry = Enter-ReleaseBranch $branch $availability.RemoteState
            $releaseCreated = [bool]$entry.Created
            $restoreReleaseCommit = [string]$entry.RestoreCommit
            Merge-ReleaseBranch $branch $target
            $mergedVersion = Get-ProjectVersion
            if ($mergedVersion -ne $target) {
                throw "release 分支版本是 $mergedVersion，与目标版本 $target 不一致"
            }
        }

        Write-PublishLog "运行发布流水线（version $target，branch release）"
        & (Join-Path $PSScriptRoot "publish-windows.ps1") `
            -Notes $ReleaseNotes `
            -NotesMarkdown $notesMarkdown `
            -Remote $remote `
            -Repo $repo `
            -AppCode $publishAppCode `
            -SkipTests:$SkipTests
    } catch {
        if ($switched) {
            $stage = ""
            if (Test-Path -LiteralPath $stagePath) {
                $stage = (Get-Content -Raw -Encoding UTF8 -LiteralPath $stagePath).Trim()
            }
            if ($stage -ne "released" -and $stage -ne "pushed") {
                if ($restoreReleaseCommit) {
                    Invoke-PublishGit @("reset", "--hard", $restoreReleaseCommit) -AllowFailure | Out-Null
                }
                $cleanupCreatedRelease = $releaseCreated
                Write-Host "发布未完成，已撤回 release 分支上的本次合并。" -ForegroundColor Yellow
            } else {
                Write-Host "GitHub release 已创建或上传已开始，本次发布保留在本地 release 分支；修复问题后运行 publish.bat current -Yes 续传，不要升高版本号。" -ForegroundColor Yellow
            }
        }
        throw
    } finally {
        if (Test-Path -LiteralPath $stagePath) { Remove-Item -LiteralPath $stagePath -Force -ErrorAction SilentlyContinue }
        if ($switched) {
            $back = Invoke-PublishGit @("checkout", $branch) -AllowFailure
            if ($back.Code -ne 0) {
                Write-Host "没有回到 $branch，请检查当前分支。" -ForegroundColor Red
            } elseif ($cleanupCreatedRelease) {
                Invoke-PublishGit @("branch", "-D", "release") -AllowFailure | Out-Null
            }
        }
    }

    Write-PublishLog "发布流程完成（版本 $target，当前分支 $branch）"
    return $true
}

function Show-Menu {
    $current = Get-ProjectVersion
    $branch = Get-CurrentBranch
    $remote = "未配置"
    try { $remote = Get-PublishRemote } catch { }
    $patch = Get-BumpedVersion $current "patch"
    $minor = Get-BumpedVersion $current "minor"
    $major = Get-BumpedVersion $current "major"
    Write-Host ""
    Write-Host "===== CodexPlugIn 版本与发布管理 =====" -ForegroundColor Cyan
    Write-Host "当前版本 $current    当前分支 $branch    远程 $remote"
    Write-Host ""
    Write-Host "1  修订号 +1 并发布到 GitHub       $current -> $patch"
    Write-Host "2  次版本 +1 并发布到 GitHub       $current -> $minor"
    Write-Host "3  主版本 +1 并发布到 GitHub       $current -> $major"
    Write-Host "4  指定版本号并发布"
    Write-Host "5  不改版本，发布当前版本 $current（可续传未完成发布）"
    Write-Host "6  修订号 +1，只生成发布产物（本地提交，不推送）"
    Write-Host "7  不改版本，只生成发布产物（不提交、不推送）"
    Write-Host "8  仅构建本机 exe 并打开（不发布）"
    Write-Host "9  运行全部测试与自检"
    Write-Host "0  退出"
}

function Show-Status {
    $current = Get-ProjectVersion
    $branch = Get-CurrentBranch
    $remote = "未配置"
    try { $remote = Get-PublishRemote } catch { }
    Write-Host "version:  $current"
    Write-Host "patch:    $(Get-BumpedVersion $current 'patch')"
    Write-Host "minor:    $(Get-BumpedVersion $current 'minor')"
    Write-Host "major:    $(Get-BumpedVersion $current 'major')"
    Write-Host "branch:   $branch"
    Write-Host "remote:   $remote"
}

if ($MyInvocation.InvocationName -eq ".") { return }

$actionKey = $Action.Trim().ToLowerInvariant()
switch ($actionKey) {
    "1" { $actionKey = "patch" }
    "2" { $actionKey = "minor" }
    "3" { $actionKey = "major" }
    "4" { $actionKey = "set" }
    "5" { $actionKey = "current" }
    "6" { $actionKey = "package-patch" }
    "7" { $actionKey = "package" }
    "8" { $actionKey = "build" }
    "9" { $actionKey = "test" }
}

if (-not $actionKey -or $actionKey -eq "menu") {
    while ($true) {
        Show-Menu
        $choice = Read-Host "请选择"
        if ($null -eq $choice) { exit 0 }
        $choice = "$choice".Trim()
        $done = $false
        try {
            switch ($choice) {
                "1" { $done = Invoke-ReleaseFlow -Bump patch -Publish }
                "2" { $done = Invoke-ReleaseFlow -Bump minor -Publish }
                "3" { $done = Invoke-ReleaseFlow -Bump major -Publish }
                "4" {
                    $entered = Read-Host "输入版本号（x.y.z，例如 2.1.0）"
                    $entered = if ($null -eq $entered) { "" } else { "$entered".Trim() }
                    $done = Invoke-ReleaseFlow -SetVersion $entered -Publish
                }
                "5" { $done = Invoke-ReleaseFlow -Publish }
                "6" { $done = Invoke-ReleaseFlow -Bump patch -PackageOnly }
                "7" { $done = Invoke-ReleaseFlow -PackageOnly }
                "8" { Invoke-BuildLocal; $done = $true }
                "9" { Invoke-Tests; $done = $true }
                "0" { exit 0 }
                default { Write-Host "没有这个选项：$choice" -ForegroundColor Red }
            }
        } catch {
            Write-Host ("失败：" + $_.Exception.Message) -ForegroundColor Red
        }
        if ($done) { exit 0 }
    }
}

switch ($actionKey) {
    "patch" {
        Invoke-ReleaseFlow -Bump patch -Publish -ReleaseNotes $Notes -Confirm:$Yes -SkipTests:$SkipTests | Out-Null
    }
    "minor" {
        Invoke-ReleaseFlow -Bump minor -Publish -ReleaseNotes $Notes -Confirm:$Yes -SkipTests:$SkipTests | Out-Null
    }
    "major" {
        Invoke-ReleaseFlow -Bump major -Publish -ReleaseNotes $Notes -Confirm:$Yes -SkipTests:$SkipTests | Out-Null
    }
    "set" {
        if (-not $Version) { throw "set 需要 -Version x.y.z" }
        Invoke-ReleaseFlow -SetVersion $Version -Publish -ReleaseNotes $Notes -Confirm:$Yes -SkipTests:$SkipTests | Out-Null
    }
    "release" {
        if ($Version) {
            Invoke-ReleaseFlow -SetVersion $Version -Publish -ReleaseNotes $Notes -Confirm:$Yes -SkipTests:$SkipTests | Out-Null
        } elseif ($Bump) {
            Invoke-ReleaseFlow -Bump $Bump -Publish -ReleaseNotes $Notes -Confirm:$Yes -SkipTests:$SkipTests | Out-Null
        } else {
            throw "release 需要 -Version x.y.z 或 -Bump patch/minor/major；也可以使用 current"
        }
    }
    "current" {
        Invoke-ReleaseFlow -Publish -ReleaseNotes $Notes -Confirm:$Yes -SkipTests:$SkipTests | Out-Null
    }
    "package-patch" {
        Invoke-ReleaseFlow -Bump patch -PackageOnly -ReleaseNotes $Notes -Confirm:$Yes -SkipTests:$SkipTests | Out-Null
    }
    "package" {
        Invoke-ReleaseFlow -PackageOnly -ReleaseNotes $Notes -Confirm:$Yes -SkipTests:$SkipTests | Out-Null
    }
    "prepare" {
        Invoke-ReleaseFlow -PackageOnly -ReleaseNotes $Notes -Confirm -SkipTests:$SkipTests | Out-Null
    }
    "build" { Invoke-BuildLocal }
    "test" { Invoke-Tests }
    "status" { Show-Status }
    "notes" {
        $current = Get-ProjectVersion
        Write-Host (Get-ChangelogNotes "" $current)
    }
    "help" {
        Write-Host "用法：publish.bat [1-9|patch|minor|major|set -Version x.y.z|current|release -Version x.y.z|package-patch|package|build|test|status|notes] [-Notes ...] [-Yes] [-SkipTests]"
    }
    "-h" { Write-Host "用法：publish.bat [patch|minor|major|set|current|package-patch|package|build|test|status]" }
    "--help" { Write-Host "用法：publish.bat [patch|minor|major|set|current|package-patch|package|build|test|status]" }
    default { throw "未知操作：$Action" }
}
exit 0
