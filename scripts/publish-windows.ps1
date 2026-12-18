# Build, commit the release manifest, tag, upload and publish CodexPlugIn.
# Normally invoked by scripts\publish-menu.ps1 after it has switched to the
# release branch and merged the source branch.
param(
    [string]$Notes = "",
    [string]$NotesMarkdown = "",
    [string]$Remote = "",
    [string]$Repo = "ZhouJun2303/CodexPlugIn",
    [int]$AppCode = 0,
    [switch]$SkipTests
)

$ErrorActionPreference = "Stop"
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -Scope Global -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$stagePath = Join-Path $root ".git\codexplugin-publish-stage"
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
. (Join-Path $PSScriptRoot "gh-retry.ps1")
Set-Location $root

function Set-PublishStage([string]$name) {
    $message = switch ($name) {
        "packaging" { "开始构建并生成发布产物" }
        "released" { "GitHub release 已就绪，准备上传附件并推送 release 分支" }
        "pushed" { "release 分支和版本清单已推送到远程" }
    }
    if ($message) { Write-PublishLog $message }
    if (-not (Test-Path (Split-Path $stagePath))) { return }
    [IO.File]::WriteAllText($stagePath, $name, $utf8NoBom)
}

function Invoke-Checked([string]$file, [string[]]$arguments) {
    & $file @arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$file $($arguments -join ' ') 失败（退出码 $LASTEXITCODE）"
    }
}

function Get-CurrentVersion {
    $text = [IO.File]::ReadAllText((Join-Path $root "src\CodexPlugIn.App\CodexPlugIn.App.csproj"))
    $m = [regex]::Match($text, '<Version>(\d+\.\d+\.\d+)</Version>')
    if (-not $m.Success) { throw "csproj 中找不到 <Version>" }
    return $m.Groups[1].Value
}

function Read-JsonFile([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    try { return (Get-Content -Raw -Encoding UTF8 -LiteralPath $path | ConvertFrom-Json) } catch { return $null }
}

function Test-ManifestReady([object]$manifest, [string]$version) {
    if (-not $manifest) { return $false }
    if ([string]$manifest.appVersion -ne $version) { return $false }
    $windows = $manifest.downloads.windows
    if (-not $windows) { return $false }
    $escaped = [regex]::Escape($version)
    return ([string]$windows.url -match "/releases/download/v$escaped/CodexPlugIn\.exe$" -and
        ([string]$windows.sha256) -match '^[0-9a-fA-F]{64}$' -and
        [int64]$windows.size -gt 0)
}

function Get-NextAppCode {
    $latest = Read-JsonFile (Join-Path $root "latest.json")
    $base = 1
    if ($latest -and [int]$latest.appCode -gt $base) { $base = [int]$latest.appCode }
    return $base + 1
}

function Get-ChangelogNotes([string]$version) {
    $prevTag = Invoke-PublishGit @("describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD") -AllowFailure
    if ($prevTag.Code -eq 0 -and $prevTag.Text) {
        $logText = (Invoke-PublishGit @("log", "--no-merges", "--pretty=format:%s", "-n", "30", "$($prevTag.Text)..HEAD") -AllowFailure).Text
    } else {
        $logText = (Invoke-PublishGit @("log", "--no-merges", "--pretty=format:%s", "-n", "30", "HEAD") -AllowFailure).Text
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

function Invoke-Tests {
    $savedLocation = Get-Location
    try {
        Invoke-Checked "node" @("scripts\check-versions.mjs")
        Invoke-Checked "dotnet" @("build", "CodexPlugIn.sln", "-c", "Release", "-v", "q")
        Invoke-Checked "node" @("tests\runtime.test.js")
        Invoke-Checked "node" @("tests\desktop-monitor.test.js")
        Invoke-Checked "node" @("tests\update.test.js")
        Invoke-Checked "node" @("scripts\release-notes.test.mjs")
        Invoke-Checked "dotnet" @("src\CodexPlugIn.App\bin\Release\net9.0-windows\win-x64\CodexPlugIn.dll", "--self-test")
        & (Join-Path $PSScriptRoot "publish.test.ps1")
    } finally {
        if ($savedLocation.Provider.Name -eq "FileSystem") {
            Set-Location -LiteralPath $savedLocation.ProviderPath
        }
    }
}

function Invoke-Package {
    $packageScript = Join-Path $PSScriptRoot "package-windows.ps1"
    & $packageScript
    if ($LASTEXITCODE -ne 0) { throw "打包失败（退出码 $LASTEXITCODE）" }
}

function Get-FileSha256([string]$path) {
    return (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant()
}

function Write-ReleaseFiles([object]$manifest, [string]$version, [string]$markdown = "") {
    $publishDir = Join-Path $root "publish"
    New-Item -ItemType Directory -Path $publishDir -Force | Out-Null
    $sourceLatest = Join-Path $root "latest.json"
    $publishLatest = Join-Path $publishDir "latest.json"
    Copy-Item -LiteralPath $sourceLatest -Destination $publishLatest -Force
    $windows = $manifest.downloads.windows
    $sha = ([string]$windows.sha256).ToLowerInvariant()
    [IO.File]::WriteAllText((Join-Path $publishDir "SHA256SUMS.txt"), "$sha  CodexPlugIn.exe`n", $utf8NoBom)
    $notesText = [string]$manifest.notes
    if (-not $notesText.Trim()) { $notesText = "CodexPlugIn $version" }
    $releaseBody = if ($markdown.Trim()) { $markdown.Trim() } else { $notesText }
    $releaseNotes = "# CodexPlugIn $version`n`n$releaseBody`n`n**SHA-256** ``$sha```n"
    [IO.File]::WriteAllText((Join-Path $publishDir "release-notes.md"), $releaseNotes, $utf8NoBom)
}

function Write-NewManifest([string]$version, [string]$notes, [int]$code) {
    $exe = Join-Path $root "publish\CodexPlugIn.exe"
    if (-not (Test-Path -LiteralPath $exe)) { throw "未找到发布程序：$exe" }
    $tag = "v$version"
    $nodeArgs = @(
        (Join-Path $root "scripts\write-latest.mjs"),
        "--root", $root,
        "--version", $version,
        "--tag", $tag,
        "--repo", $Repo,
        "--exe", $exe,
        "--out", (Join-Path $root "publish\latest.json"),
        "--sums", (Join-Path $root "publish\SHA256SUMS.txt"),
        "--notes-out", (Join-Path $root "publish\release-notes.md"),
        "--app-code", "$code"
    )
    if ($notes.Trim()) { $nodeArgs += @("--notes", $notes) }
    Invoke-Checked "node" $nodeArgs

    $latestPath = Join-Path $root "latest.json"
    $latestTemp = "$latestPath.tmp"
    Copy-Item -LiteralPath (Join-Path $root "publish\latest.json") -Destination $latestTemp -Force
    Move-Item -LiteralPath $latestTemp -Destination $latestPath -Force
    Invoke-PublishGit @("add", "--", "latest.json") | Out-Null
    $staged = (Invoke-PublishGit @("diff", "--cached", "--name-only", "--", "latest.json")).Text
    if ($staged) {
        Invoke-PublishGit @("commit", "-m", "chore: 发布 $version") | Out-Null
        Write-PublishLog "版本清单已提交：$((Invoke-PublishGit @('rev-parse', '--short', 'HEAD')).Text)"
    }
    $manifest = Read-JsonFile $latestPath
    if (-not (Test-ManifestReady $manifest $version)) { throw "生成的 latest.json 校验失败" }
    Invoke-Checked "node" @("scripts\check-versions.mjs", "--tag", $tag, "--release")
    return $manifest
}

function Reset-StaleTag([string]$tag, [string]$remote) {
    Write-PublishLog "检查并清理上次未完成的标签 $tag"
    Invoke-PublishGit @("tag", "-d", $tag) -AllowFailure | Out-Null
    $listed = Invoke-PublishProcess -Command git -Arguments @(
        "-C", $root, "ls-remote", "--tags", "--refs", $remote, "refs/tags/$tag"
    ) -What "检查远程标签 $tag"
    if ($listed.Code -ne 0) { throw "无法读取远程标签 $tag：$($listed.Text)" }
    if (-not $listed.Stdout) { return }

    $peek = "refs/codexplugin-stale/$tag"
    $fetchedTag = Invoke-PublishProcess -Command git -Arguments @(
        "-C", $root, "fetch", "--quiet", "--force", $remote, "refs/tags/${tag}:${peek}"
    ) -What "读取未完成标签 $tag"
    if ($fetchedTag.Code -ne 0) { throw "无法读取未完成标签 $tag：$($fetchedTag.Text)" }
    try {
        $releaseHead = Invoke-PublishProcess -Command git -Arguments @(
            "-C", $root, "ls-remote", "--heads", $remote, "refs/heads/release"
        ) -What "核对远程 release 历史"
        if ($releaseHead.Code -ne 0) { throw "无法读取远程 release：$($releaseHead.Text)" }
        if ($releaseHead.Stdout) {
            $fetchedRelease = Invoke-PublishProcess -Command git -Arguments @(
                "-C", $root, "fetch", "--quiet", "--force", $remote, "+refs/heads/release:refs/remotes/$remote/release"
            ) -What "更新远程 release 引用"
            if ($fetchedRelease.Code -ne 0) { throw "无法读取远程 release：$($fetchedRelease.Text)" }
            $isAncestor = Invoke-PublishGit @("merge-base", "--is-ancestor", "$peek^{}", "refs/remotes/$remote/release") -AllowFailure
            if ($isAncestor.Code -eq 0) {
                throw "标签 $tag 已指向远程 release 历史中的提交，但 GitHub 上没有对应 release，请手动确认。"
            }
        }
    } finally {
        Invoke-PublishGit @("update-ref", "-d", $peek) -AllowFailure | Out-Null
        Invoke-PublishGit @("tag", "-d", $tag) -AllowFailure | Out-Null
    }
    Push-PublishRef $root $remote ":refs/tags/$tag" "清理远程未完成的标签 $tag"
    Write-PublishLog "已清理上次没有完成的标签 $tag"
}

function New-DraftRelease([string]$tag, [string]$version, [string]$notesFile) {
    $createArgs = @(
        "release", "create", $tag,
        "--draft", "--verify-tag", "--repo", $Repo,
        "--title", "CodexPlugIn $version",
        "--notes-file", $notesFile
    )
    $created = $false
    $lastText = ""
    for ($attempt = 1; $attempt -le 6 -and -not $created; $attempt++) {
        $result = Invoke-GhOnce $createArgs "创建 GitHub draft release $tag（第 $attempt/6 次）"
        if ($result.Code -eq 0) { $created = $true; break }
        $lastText = $result.Text
        if (Test-GitHubRelease $tag $Repo) { $created = $true; break }
        if ($attempt -lt 6) {
            Write-PublishLog "创建 GitHub release $tag 没有成功，正在重试 ($attempt)"
            Start-Sleep -Seconds ([Math]::Min(3 * $attempt, 15))
        }
    }
    if (-not $created) { throw "无法创建 GitHub release $tag：$lastText" }
}

function Get-ReleaseAssetNames([string]$tag) {
    $listed = Invoke-GhRetry @(
        "release", "view", $tag, "--repo", $Repo, "--json", "assets", "--jq", ".assets[].name"
    ) "读取 GitHub release $tag 的附件"
    return @($listed -split "`r?`n" | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
}

function Sync-ReleaseAssets([string]$tag, [string[]]$assets) {
    $have = @(Get-ReleaseAssetNames $tag)
    $missing = @($assets | Where-Object { $have -notcontains [IO.Path]::GetFileName($_) })
    Write-PublishLog "附件检查完成：本地 $($assets.Count) 个，待上传 $($missing.Count) 个"
    for ($i = 0; $i -lt $missing.Count; $i++) {
        $asset = Get-Item -LiteralPath $missing[$i]
        $what = "上传附件 $($i + 1)/$($missing.Count)：$($asset.Name)（{0:N1} MiB）" -f ($asset.Length / 1MB)
        Invoke-GhRetry @("release", "upload", $tag, $asset.FullName, "--repo", $Repo, "--clobber") $what | Out-Null
    }
}

function Get-PublishRemote {
    $remoteText = (Invoke-PublishGit @("remote")).Text
    $remotes = @($remoteText -split "`r?`n" | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
    if ($remotes.Count -eq 0) { throw "当前仓库没有配置 git remote" }
    foreach ($name in $remotes) {
        $url = (Invoke-PublishGit @("remote", "get-url", $name)).Text
        if ($url -match 'ZhouJun2303/CodexPlugIn(\.git)?$') { return $name }
    }
    if ($remotes -contains "origin") { return "origin" }
    if ($remotes.Count -eq 1) { return $remotes[0] }
    throw "无法确定用于发布的 git remote：$($remotes -join ', ')"
}

$branch = (Invoke-PublishGit @("branch", "--show-current")).Text
if ($branch -ne "release") {
    throw "发布脚本必须在 release 分支上运行，当前分支是 $branch"
}
if (-not $Remote) { $Remote = Get-PublishRemote }

$version = Get-CurrentVersion
$tag = "v$version"
Write-PublishLog "开始发布 CodexPlugIn $version（remote $Remote）"
Invoke-Checked "node" @("scripts\check-versions.mjs", "--tag", $tag)
Assert-GhAuthenticated

$releaseExists = Test-GitHubRelease $tag $Repo
if ($releaseExists) { Set-PublishStage "released" }

$latestPath = Join-Path $root "latest.json"
$manifest = Read-JsonFile $latestPath
$manifestReady = Test-ManifestReady $manifest $version

# A release can already exist when a previous publish failed after creating the
# tag. Recover the manifest from that tag before deciding to rebuild.
if ($releaseExists -and -not $manifestReady) {
    $checkout = Invoke-PublishGit @("checkout", $tag, "--", "latest.json") -AllowFailure
    if ($checkout.Code -eq 0) {
        $manifest = Read-JsonFile $latestPath
        if (Test-ManifestReady $manifest $version) {
            Invoke-PublishGit @("add", "--", "latest.json") | Out-Null
            $staged = (Invoke-PublishGit @("diff", "--cached", "--name-only", "--", "latest.json")).Text
            if ($staged) {
                Invoke-PublishGit @("commit", "-m", "chore: 恢复 $version 发布清单") | Out-Null
            }
            $manifestReady = $true
        }
    }
    if (-not $manifestReady) {
        throw "GitHub 上已有 $tag，但 release 分支与标签中都没有匹配的 latest.json。请先确认该 release，再重新发布。"
    }
}

if (-not $manifestReady) {
    Set-PublishStage "packaging"
    if (-not $SkipTests) { Invoke-Tests }
    Invoke-Package
    $notesText = if ($Notes.Trim()) { $Notes.Trim() } else { Get-ChangelogNotes $version }
    $code = if ($AppCode -gt 0) { $AppCode } else { Get-NextAppCode }
    $manifest = Write-NewManifest $version $notesText $code
} else {
    if (-not $releaseExists) { Set-PublishStage "packaging" }
    $publishDir = Join-Path $root "publish"
    New-Item -ItemType Directory -Path $publishDir -Force | Out-Null
    $exe = Join-Path $publishDir "CodexPlugIn.exe"
    $expectedSha = ([string]$manifest.downloads.windows.sha256).ToLowerInvariant()
    $exeReady = (Test-Path -LiteralPath $exe) -and ((Get-FileSha256 $exe) -eq $expectedSha)
    if (-not $exeReady) {
        if ($releaseExists) {
            $remoteAssets = @(Get-ReleaseAssetNames $tag)
            if ($remoteAssets -notcontains "CodexPlugIn.exe") {
                throw "GitHub release $tag 尚无 CodexPlugIn.exe，且本地 publish\CodexPlugIn.exe 缺失或与清单 SHA-256 不一致。请保留原发布程序后运行 publish.bat current -Yes 续传，或删除该草稿 Release 与标签后重新发布。"
            }
            Invoke-GhRetry @(
                "release", "download", $tag, "--repo", $Repo, "--pattern", "CodexPlugIn.exe", "--dir", $publishDir, "--clobber"
            ) "下载已上传的发布程序以继续发布" | Out-Null
        } else {
            if (-not $SkipTests) { Invoke-Tests }
            Invoke-Package
        }
        if (-not (Test-Path -LiteralPath $exe) -or (Get-FileSha256 $exe) -ne $expectedSha) {
            if ($releaseExists) {
                throw "下载的 CodexPlugIn.exe 与 latest.json 的 SHA-256 不一致"
            }
            $code = [int]$manifest.appCode
            $notesText = [string]$manifest.notes
            $manifest = Write-NewManifest $version $notesText $code
        }
    }
    Write-ReleaseFiles $manifest $version $NotesMarkdown
    Invoke-Checked "node" @("scripts\check-versions.mjs", "--tag", $tag, "--release")
}

if (-not $releaseExists) {
    Reset-StaleTag $tag $Remote
    Invoke-PublishGit @("tag", "-a", $tag, "HEAD", "-m", "CodexPlugIn $version") | Out-Null
    Push-PublishRef $root $Remote "refs/tags/$tag" "推送发布标签 $tag"
    try {
        New-DraftRelease $tag $version (Join-Path $root "publish\release-notes.md")
    } catch {
        Invoke-PublishGit @("tag", "-d", $tag) -AllowFailure | Out-Null
        throw
    }
    Set-PublishStage "released"
}

Write-ReleaseFiles $manifest $version $NotesMarkdown
$notesFile = Join-Path $root "publish\release-notes.md"
Invoke-GhRetry @(
    "release", "edit", $tag, "--repo", $Repo, "--title", "CodexPlugIn $version", "--notes-file", $notesFile
) "更新 GitHub release $tag 的标题与说明" | Out-Null

$assets = @(
    (Join-Path $root "publish\CodexPlugIn.exe"),
    (Join-Path $root "publish\latest.json"),
    (Join-Path $root "publish\SHA256SUMS.txt")
)
Sync-ReleaseAssets $tag $assets

$draft = (Invoke-GhRetry @(
    "release", "view", $tag, "--repo", $Repo, "--json", "isDraft", "--jq", ".isDraft"
) "检查 GitHub release $tag 的公开状态").Trim()
if ($draft -eq "true") {
    Invoke-GhRetry @("release", "edit", $tag, "--repo", $Repo, "--draft=false") "公开 GitHub release $tag" | Out-Null
} elseif ($draft -ne "false") {
    throw "无法确认 GitHub release $tag 是否为草稿：$draft"
}

Push-PublishRef $root $Remote "refs/heads/release:refs/heads/release" "推送 release 分支与 latest.json"
Set-PublishStage "pushed"
Write-PublishLog "CodexPlugIn v$version 发布完成，release 与版本清单已同步。"
Write-Host ([string]$manifest.downloads.windows.url)
