# Non-interactive build / test / publish pipeline for CodexPlugIn (Windows).
# Normally invoked through publish.bat -> scripts\publish-menu.ps1.
param(
    [ValidateSet("build", "test", "prepare", "release")]
    [string]$Mode = "build",
    [string]$Version = "",
    [string]$Notes = "",
    [switch]$SkipTests
)

$ErrorActionPreference = "Stop"
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -Scope Global -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $root

function Step([string]$message) {
    Write-Host ""
    Write-Host "== $message ==" -ForegroundColor Cyan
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

function Set-VersionFiles([string]$newVersion) {
    $utf8 = New-Object System.Text.UTF8Encoding $false
    $csprojPath = Join-Path $root "src\CodexPlugIn.App\CodexPlugIn.App.csproj"
    $csproj = [IO.File]::ReadAllText($csprojPath)
    $csproj2 = [regex]::Replace($csproj, '<Version>\d+\.\d+\.\d+</Version>', "<Version>$newVersion</Version>")
    if ($csproj2 -eq $csproj -and $csproj -notmatch '<Version>') { throw "csproj 中找不到 <Version>" }
    [IO.File]::WriteAllText($csprojPath, $csproj2, $utf8)

    $readmePath = Join-Path $root "README.md"
    $readme = [IO.File]::ReadAllText($readmePath)
    $readme2 = [regex]::Replace($readme, '当前版本：\d+\.\d+\.\d+', "当前版本：$newVersion")
    if ($readme2 -eq $readme -and $readme -notmatch '当前版本：') { throw "README.md 中找不到 当前版本：" }
    [IO.File]::WriteAllText($readmePath, $readme2, $utf8)
}

function Invoke-Tests {
    Step "版本一致性检查"
    Invoke-Checked "node" @("scripts\check-versions.mjs")
    Step "构建修改器"
    Invoke-Checked "dotnet" @("build", "CodexPlugIn.sln", "-c", "Release", "-v", "q")
    Step "运行时单元测试"
    Invoke-Checked "node" @("tests\runtime.test.js")
    Step "更新集成测试"
    Invoke-Checked "node" @("tests\update.test.js")
    Step "修改器自检"
    Invoke-Checked "dotnet" @("src\CodexPlugIn.App\bin\Release\net9.0-windows\win-x64\CodexPlugIn.dll", "--self-test")
}

function Invoke-PublishExe {
    Step "发布自包含单文件 exe → publish\CodexPlugIn.exe"
    if (Test-Path "publish") { Remove-Item -Recurse -Force "publish" }
    Invoke-Checked "dotnet" @(
        "publish", "src\CodexPlugIn.App\CodexPlugIn.App.csproj",
        "-c", "Release", "-r", "win-x64", "--self-contained", "true",
        "-p:PublishSingleFile=true", "-p:IncludeNativeLibrariesForSelfExtract=true",
        "-o", "publish"
    )
    if (-not (Test-Path "publish\CodexPlugIn.exe")) { throw "publish\CodexPlugIn.exe 未生成" }
}

function Stop-RunningApp {
    $procs = @(Get-Process -Name "CodexPlugIn" -ErrorAction SilentlyContinue)
    if ($procs.Count -eq 0) { return }
    Step "结束正在运行的 CodexPlugIn 进程"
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
            $elevated = Start-Process -FilePath "powershell.exe" -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", $command)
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
    if (-not (Test-Path $exe)) { throw "publish\CodexPlugIn.exe 未生成" }
    Step "打开 publish\CodexPlugIn.exe"
    Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe)
}

function Write-Manifest([string]$ver, [string]$tag) {
    Step "生成更新清单 latest.json / SHA256SUMS.txt / release-notes.md"
    $args = @(
        "scripts\write-latest.mjs",
        "--version", $ver, "--tag", $tag,
        "--exe", "publish\CodexPlugIn.exe",
        "--out", "publish\latest.json",
        "--sums", "publish\SHA256SUMS.txt",
        "--notes-out", "publish\release-notes.md"
    )
    if ($Notes) { $args += @("--notes", $Notes) }
    Invoke-Checked "node" $args
}

switch ($Mode) {
    "build" {
        Stop-RunningApp
        Invoke-PublishExe
        Write-Host "完成：publish\CodexPlugIn.exe（版本 $(Get-CurrentVersion)）" -ForegroundColor Green
        Start-BuiltApp
    }
    "test" {
        Invoke-Tests
        Write-Host "全部测试通过。" -ForegroundColor Green
    }
    "prepare" {
        $current = Get-CurrentVersion
        if (-not $SkipTests) { Invoke-Tests } else { Invoke-Checked "dotnet" @("build", "CodexPlugIn.sln", "-c", "Release", "-v", "q") }
        Invoke-PublishExe
        Write-Manifest $current "v$current"
        Write-Host "已生成发布产物（未提交、未推送）：publish\CodexPlugIn.exe、latest.json、SHA256SUMS.txt、release-notes.md" -ForegroundColor Green
    }
    "release" {
        if (-not $Version) { throw "release 模式需要 -Version x.y.z" }
        if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "版本号必须是 x.y.z：$Version" }
        $tag = "v$Version"
        Step "检查工作区与发布工具"
        $branch = (& git rev-parse --abbrev-ref HEAD).Trim()
        if ($LASTEXITCODE -ne 0) { throw "当前目录不是 git 仓库" }
        if ($branch -eq "release") { throw "请不要在 release 分支上执行发布，请切回主开发分支" }
        $dirty = & git status --porcelain
        if ($dirty) { throw "工作区不干净，请先提交或暂存当前改动：`n$dirty" }
        if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw "未找到 GitHub CLI（gh），请先安装并执行 gh auth login" }
        & gh auth status *> $null
        if ($LASTEXITCODE -ne 0) { throw "GitHub CLI 未登录，请执行 gh auth login" }
        & git rev-parse -q --verify "refs/tags/$tag" *> $null
        if ($LASTEXITCODE -eq 0) { throw "本地已存在 tag $tag" }

        $current = Get-CurrentVersion
        Step "更新版本号：$current → $Version"
        Set-VersionFiles $Version
        Invoke-Checked "node" @("scripts\check-versions.mjs", "--tag", $tag)
        if (-not $SkipTests) {
            Invoke-Tests
        } else {
            Invoke-Checked "dotnet" @("build", "CodexPlugIn.sln", "-c", "Release", "-v", "q")
        }
        Invoke-PublishExe
        Write-Manifest $Version $tag
        Copy-Item publish\latest.json latest.json -Force

        Step "提交版本号并打 tag $tag"
        & git add -- src/CodexPlugIn.App/CodexPlugIn.App.csproj README.md latest.json
        $staged = & git diff --cached --name-only
        if ($staged) {
            & git commit -m "chore: 版本 $Version"
            if ($LASTEXITCODE -ne 0) { throw "git commit 失败" }
        } else {
            Write-Host "版本文件无变化，跳过提交"
        }
        & git tag $tag
        if ($LASTEXITCODE -ne 0) { throw "创建 tag $tag 失败" }

        Step "更新 release 分支的 latest.json"
        & git fetch origin release 2>$null
        if ($LASTEXITCODE -eq 0) { & git checkout -B release FETCH_HEAD } else { & git checkout -B release }
        if ($LASTEXITCODE -ne 0) { throw "切换 release 分支失败" }
        Copy-Item publish\latest.json latest.json -Force
        & git add -- latest.json
        $stagedRelease = & git diff --cached --name-only
        if ($stagedRelease) {
            & git commit -m "chore: release $Version"
            if ($LASTEXITCODE -ne 0) { throw "release 分支提交失败" }
        }
        & git push origin release
        if ($LASTEXITCODE -ne 0) { throw "推送 release 分支失败" }
        & git checkout $branch
        if ($LASTEXITCODE -ne 0) { throw "切回分支 $branch 失败" }

        Step "推送提交与 tag"
        & git push origin HEAD
        if ($LASTEXITCODE -ne 0) { throw "推送分支失败" }
        & git push origin $tag
        if ($LASTEXITCODE -ne 0) { throw "推送 tag 失败" }

        Step "创建/更新 GitHub Release"
        & gh release view $tag *> $null
        if ($LASTEXITCODE -eq 0) {
            & gh release upload $tag publish\CodexPlugIn.exe publish\latest.json publish\SHA256SUMS.txt --clobber
            if ($LASTEXITCODE -ne 0) { throw "上传 Release 资产失败" }
            & gh release edit $tag --title "CodexPlugIn $Version" --notes-file publish\release-notes.md
            if ($LASTEXITCODE -ne 0) { throw "更新 Release 说明失败" }
        } else {
            & gh release create $tag publish\CodexPlugIn.exe publish\latest.json publish\SHA256SUMS.txt --title "CodexPlugIn $Version" --notes-file publish\release-notes.md
            if ($LASTEXITCODE -ne 0) { throw "创建 Release 失败" }
        }
        Write-Host "发布完成：$tag（自动更新清单已写入 release 分支，Release 资产已上传）" -ForegroundColor Green
    }
}
