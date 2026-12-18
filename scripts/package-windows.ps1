# Build the self-contained, single-file Windows executable into publish/.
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
    # WebView2 reference XML documentation files are copied by dotnet publish
    # but are not runtime dependencies. Keep the distribution directory clean.
    Get-ChildItem -LiteralPath $outputPath -Force | Where-Object { $_.Name -ne "CodexPlugIn.exe" } | Remove-Item -Recurse -Force
    Write-Host "已生成 $exe"
} finally {
    Pop-Location
}
