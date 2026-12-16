# Interactive publish menu for CodexPlugIn (launched by publish.bat).
# Can also run non-interactively:
#   publish.bat build
#   publish.bat test
#   publish.bat prepare
#   publish.bat release -Version 1.0.1 -Notes "更新说明" -Yes
param(
    [string]$Action = "",
    [string]$Version = "",
    [string]$Bump = "",
    [string]$Notes = "",
    [switch]$Yes
)

$ErrorActionPreference = "Stop"
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -Scope Global -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$publishScript = Join-Path $PSScriptRoot "publish-windows.ps1"

function Get-CurrentVersion {
    $text = [IO.File]::ReadAllText((Join-Path $root "src\CodexPlugIn.App\CodexPlugIn.App.csproj"))
    $m = [regex]::Match($text, '<Version>(\d+\.\d+\.\d+)</Version>')
    if (-not $m.Success) { throw "csproj 中找不到 <Version>" }
    return $m.Groups[1].Value
}

function ConvertTo-Parts([string]$text) {
    if ($text -notmatch '^(\d+)\.(\d+)\.(\d+)$') { throw "版本号必须是 x.y.z：$text" }
    return @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
}

function Get-BumpedVersion([string]$current, [string]$part) {
    $n = ConvertTo-Parts $current
    switch ($part) {
        "patch" { $n[2]++ }
        "minor" { $n[1]++; $n[2] = 0 }
        "major" { $n[0]++; $n[1] = 0; $n[2] = 0 }
        default { throw "未知的升级类型：$part" }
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

function Invoke-Publish([string]$mode, [string]$ver, [string]$notes) {
    $params = @{ Mode = $mode }
    if ($ver) { $params.Version = $ver }
    if ($notes) { $params.Notes = $notes }
    & $publishScript @params
    if ($LASTEXITCODE -ne 0) { throw "发布脚本失败（退出码 $LASTEXITCODE）" }
}

function Invoke-ReleaseFlow([string]$ver, [string]$notes) {
    $current = Get-CurrentVersion
    if (-not $ver) {
        if ($Bump) {
            $ver = Get-BumpedVersion $current $Bump
        } else {
            Write-Host ""
            Write-Host "当前版本：$current"
            Write-Host "选择版本升级："
            Write-Host "  1) patch  ($(Get-BumpedVersion $current 'patch'))"
            Write-Host "  2) minor  ($(Get-BumpedVersion $current 'minor'))"
            Write-Host "  3) major  ($(Get-BumpedVersion $current 'major'))"
            Write-Host "  4) 自定义版本号"
            $choice = Read-Host "请选择 [1-4]（默认 1）"
            switch ($choice) {
                "" { $ver = Get-BumpedVersion $current "patch" }
                "1" { $ver = Get-BumpedVersion $current "patch" }
                "2" { $ver = Get-BumpedVersion $current "minor" }
                "3" { $ver = Get-BumpedVersion $current "major" }
                "4" { $ver = (Read-Host "输入版本号（x.y.z）").Trim() }
                default { throw "无效选择：$choice" }
            }
        }
    }
    if ($ver -notmatch '^\d+\.\d+\.\d+$') { throw "版本号必须是 x.y.z：$ver" }
    if (-not (Test-VersionGreater $ver $current)) { throw "新版本号 $ver 必须大于当前版本 $current" }
    if (-not $notes -and -not $Yes) {
        $notes = (Read-Host "更新说明（留空则自动使用 git 提交记录）").Trim()
    }
    if (-not $Yes) {
        $answer = Read-Host "将发布 v$ver 到 GitHub（更新版本号、运行测试、提交并打 tag、推送 origin、更新 release 分支、创建 Release）。继续？[y/N]"
        if ($answer -notmatch '^(y|yes)$') {
            Write-Host "已取消。"
            return
        }
    }
    Invoke-Publish "release" $ver $notes
}

if ($Action) {
    switch ($Action.ToLowerInvariant()) {
        "build" { Invoke-Publish "build" "" "" }
        "test" { Invoke-Publish "test" "" "" }
        "prepare" { Invoke-Publish "prepare" "" $Notes }
        "release" { Invoke-ReleaseFlow $Version $Notes }
        default { throw "未知操作：$Action（可用：build / test / prepare / release）" }
    }
    exit 0
}

while ($true) {
    Write-Host ""
    Write-Host "===== CodexPlugIn 发布菜单（当前 v$(Get-CurrentVersion)）=====" -ForegroundColor Cyan
    Write-Host "  1. 构建本机 exe（结束运行进程，完成后自动打开 publish\CodexPlugIn.exe，不发布）"
    Write-Host "  2. 运行全部测试与自检"
    Write-Host "  3. 仅生成发布产物（测试 + 构建 + latest.json / SHA256SUMS，不提交不推送）"
    Write-Host "  4. 发布新版本到 GitHub（自动更新清单 + Release）"
    Write-Host "  5. 退出"
    $choice = Read-Host "请选择 [1-5]"
    try {
        switch ($choice) {
            "1" { Invoke-Publish "build" "" "" }
            "2" { Invoke-Publish "test" "" "" }
            "3" { Invoke-Publish "prepare" "" $Notes }
            "4" { Invoke-ReleaseFlow "" $Notes }
            "5" { break }
            default { Write-Host "无效选择：$choice"; continue }
        }
    } catch {
        Write-Host ("失败：" + $_.Exception.Message) -ForegroundColor Red
    }
    if ($choice -eq "5") { break }
}
