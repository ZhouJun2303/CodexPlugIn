# Build CodexPlugIn.exe (self-contained single-file) and CodexMonitor.exe (Native AOT) into publish/.
param(
    [string]$OutputDirectory = "publish"
)

$ErrorActionPreference = "Stop"
if (Get-Variable -Name PSNativeCommandUseErrorActionPreference -Scope Global -ErrorAction SilentlyContinue) {
    $PSNativeCommandUseErrorActionPreference = $false
}
$root = Split-Path -Parent $PSScriptRoot
$outputPath = if ([IO.Path]::IsPathRooted($OutputDirectory)) {
    $OutputDirectory
} else {
    Join-Path $root $OutputDirectory
}

Push-Location $root
try {
    if (Test-Path -LiteralPath $outputPath) {
        Remove-Item -LiteralPath $outputPath -Recurse -Force
    }
    New-Item -ItemType Directory -Path $outputPath -Force | Out-Null
    # Publish the monitor first so the modifier can embed CodexMonitor.exe.
    $stage = Join-Path $outputPath ".monitor-stage"
    & dotnet publish "src\CodexMonitor\CodexMonitor.csproj" -c Release -r win-x64 -o $stage
    if ($LASTEXITCODE -ne 0) {
        throw "dotnet publish CodexMonitor 失败（退出码 $LASTEXITCODE）"
    }
    $stagedMonitor = Join-Path $stage "CodexMonitor.exe"
    if (-not (Test-Path -LiteralPath $stagedMonitor)) {
        throw "未生成发布程序：$stagedMonitor"
    }
    $embedDir = Join-Path $root "src\CodexMonitor\bin\Release\net9.0\win-x64\publish"
    New-Item -ItemType Directory -Path $embedDir -Force | Out-Null
    Copy-Item -LiteralPath $stagedMonitor -Destination (Join-Path $embedDir "CodexMonitor.exe") -Force

    & dotnet publish "src\CodexPlugIn.App\CodexPlugIn.App.csproj" `
        -c Release -r win-x64 --self-contained true `
        -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true `
        -o $outputPath
    if ($LASTEXITCODE -ne 0) {
        throw "dotnet publish 失败（退出码 $LASTEXITCODE）"
    }
    $exe = Join-Path $outputPath "CodexPlugIn.exe"
    if (-not (Test-Path -LiteralPath $exe)) {
        throw "未生成发布程序：$exe"
    }

    Copy-Item -LiteralPath $stagedMonitor -Destination (Join-Path $outputPath "CodexMonitor.exe") -Force
    if (Test-Path -LiteralPath $stage) {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }

    # WebView2 reference XML documentation files are copied by dotnet publish
    # but are not runtime dependencies. Keep the distribution directory clean.
    Get-ChildItem -LiteralPath $outputPath -Force | Where-Object {
        $_.Name -ne "CodexPlugIn.exe" -and $_.Name -ne "CodexMonitor.exe"
    } | Remove-Item -Recurse -Force
    $monitor = Join-Path $outputPath "CodexMonitor.exe"
    if (-not (Test-Path -LiteralPath $exe)) {
        throw "未生成发布程序：$exe"
    }
    if (-not (Test-Path -LiteralPath $monitor)) {
        throw "未生成发布程序：$monitor"
    }
    Write-Host "已生成 $exe"
    Write-Host "已生成 $monitor"
} finally {
    Pop-Location
}
