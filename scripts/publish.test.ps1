# Offline regression tests for publish.bat / publish-menu.ps1.
# All git writes, simulated GitHub requests and builds stay in temporary
# directories and are removed at the end.
$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "gh-retry.ps1")

function ConvertTo-Parts([string]$text) {
    if ($text -notmatch '^(\d+)\.(\d+)\.(\d+)$') { throw "Invalid fixture version: $text" }
    return @([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
}

function Get-BumpedVersion([string]$current, [string]$part) {
    $n = ConvertTo-Parts $current
    switch ($part) {
        "patch" { $n[2]++ }
        "minor" { $n[1]++; $n[2] = 0 }
        "major" { $n[0]++; $n[1] = 0; $n[2] = 0 }
        default { throw "Unknown bump: $part" }
    }
    return "$($n[0]).$($n[1]).$($n[2])"
}

function Assert-True($Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}

function Invoke-TestGit([string]$Directory, [string[]]$Arguments) {
    $output = & git -C $Directory @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Test git failed: $($Arguments -join ' ')" }
    return ($output | Out-String).Trim()
}

$mockGh = @'
function Start-Sleep { param([int]$Seconds) }
function Invoke-GhOnce([string[]]$Arguments, [string]$What = "GitHub request") {
    $fixtureRoot = Split-Path -Parent $PSScriptRoot
    $tag = if ($Arguments.Length -gt 2) { $Arguments[2] } else { "" }
    $releaseFile = Join-Path $fixtureRoot (".git/mock-release-" + $tag)
    $latestReleaseFile = Join-Path $fixtureRoot ".git/mock-release"
    $assetsFile = Join-Path $fixtureRoot ".git/mock-assets"
    $eventsFile = Join-Path $fixtureRoot ".git/mock-events"
    $text = ""
    $code = 0
    switch ($Arguments[0] + " " + $Arguments[1]) {
        "auth status" { }
        "release view" {
            if (-not (Test-Path -LiteralPath $releaseFile)) {
                $code = 1
                $text = "release not found"
            } elseif ($Arguments -contains "isDraft") {
                $text = if ((Get-Content -Raw -LiteralPath $releaseFile).Trim() -eq "draft") { "true" } else { "false" }
            } elseif ($Arguments -contains "--json" -and $Arguments -contains "assets") {
                if (Test-Path -LiteralPath $assetsFile) {
                    $text = ((Get-Content -LiteralPath $assetsFile | ForEach-Object { "$_" }) -join "`n")
                }
            }
        }
        "release create" {
            if ($Arguments -notcontains "--draft") { throw "Release creation must use --draft" }
            if ($Arguments -contains "--verify-tag") { }
            elseif (Test-Path -LiteralPath (Join-Path $fixtureRoot ".git/mock-release")) { }
            [IO.File]::AppendAllText($eventsFile, "create`n")
            [IO.File]::WriteAllText($releaseFile, "draft")
            [IO.File]::WriteAllText($latestReleaseFile, "draft")
            [IO.File]::WriteAllText($assetsFile, "")
            $timeoutFlag = Join-Path $fixtureRoot ".git/mock-create-timeout"
            if (Test-Path -LiteralPath $timeoutFlag) {
                Remove-Item -LiteralPath $timeoutFlag -Force
                $code = 1
                $text = "TLS timeout after server-side creation"
            }
        }
        "release upload" {
            $name = [IO.Path]::GetFileName($Arguments[3])
            [IO.File]::AppendAllText($eventsFile, "upload $name`n")
            $failed = $false
            switch ($name) {
                "CodexPlugIn.exe" { $failed = Test-Path -LiteralPath (Join-Path $fixtureRoot ".git/mock-fail-exe") }
                "latest.json" { $failed = Test-Path -LiteralPath (Join-Path $fixtureRoot ".git/mock-fail-json") }
                "SHA256SUMS.txt" { $failed = Test-Path -LiteralPath (Join-Path $fixtureRoot ".git/mock-fail-sums") }
            }
            if ($failed) {
                $code = 1
                $text = "simulated upload failure for $name"
            } else {
                $contentDir = Join-Path $fixtureRoot ".git/mock-asset-files"
                New-Item -ItemType Directory -Path $contentDir -Force | Out-Null
                Copy-Item -LiteralPath $Arguments[3] -Destination (Join-Path $contentDir $name) -Force
                $assets = @()
                if (Test-Path -LiteralPath $assetsFile) {
                    $assets = @(Get-Content -LiteralPath $assetsFile | ForEach-Object { "$_" } | Where-Object { $_ })
                }
                if ($assets -notcontains $name) {
                    [IO.File]::AppendAllText($assetsFile, "$name`n")
                }
            }
        }
        "release edit" {
            if ($Arguments -contains "--draft=false") {
                $assets = @(Get-Content -LiteralPath $assetsFile | ForEach-Object { "$_" } | Where-Object { $_ })
                if ($assets.Count -ne 3) { throw "Release published before all three assets were uploaded" }
                [IO.File]::WriteAllText($releaseFile, "public")
                [IO.File]::WriteAllText($latestReleaseFile, "public")
                [IO.File]::AppendAllText($eventsFile, "publish`n")
            } else {
                if ($Arguments -notcontains "--title" -or $Arguments -notcontains "--notes-file") {
                    throw "Unexpected release edit arguments"
                }
                $notesFile = $Arguments[[Array]::IndexOf($Arguments, "--notes-file") + 1]
                if ($notesFile -and (Test-Path -LiteralPath $notesFile)) {
                    Copy-Item -LiteralPath $notesFile -Destination (Join-Path $fixtureRoot ".git/mock-release-notes") -Force
                }
                [IO.File]::AppendAllText($eventsFile, "edit`n")
            }
        }
        "release download" {
            $pattern = $Arguments[[Array]::IndexOf($Arguments, "--pattern") + 1]
            $dir = $Arguments[[Array]::IndexOf($Arguments, "--dir") + 1]
            $source = Join-Path $fixtureRoot ".git/mock-asset-files/$pattern"
            if (-not (Test-Path -LiteralPath $source)) {
                $code = 1
                $text = "no assets match the file pattern"
                break
            }
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
            Copy-Item -LiteralPath $source -Destination (Join-Path $dir $pattern) -Force
        }
        default { throw "Unexpected GitHub command: $($Arguments -join ' ')" }
    }
    return [pscustomobject]@{ Code = $code; Text = $text }
}
'@

$mockPackage = @'
$fixtureRoot = Split-Path -Parent $PSScriptRoot
[IO.File]::AppendAllText((Join-Path $fixtureRoot ".git/mock-builds"), "build`n")
$csproj = [IO.File]::ReadAllText((Join-Path $fixtureRoot "src/CodexPlugIn.App/CodexPlugIn.App.csproj"))
$version = [regex]::Match($csproj, '<Version>(\d+\.\d+\.\d+)</Version>').Groups[1].Value
$outDir = Join-Path $fixtureRoot "publish"
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
[IO.File]::WriteAllText((Join-Path $outDir "CodexPlugIn.exe"), "offline exe fixture $version`n")
$global:LASTEXITCODE = 0
'@

$utf8NoBom = New-Object System.Text.UTF8Encoding $false
$projectCsproj = [IO.File]::ReadAllText((Join-Path $projectRoot "src/CodexPlugIn.App/CodexPlugIn.App.csproj"))
$baseVersion = [regex]::Match($projectCsproj, '<Version>(\d+\.\d+\.\d+)</Version>').Groups[1].Value
if (-not $baseVersion) { throw "Could not read the project version" }
$patchVersion = Get-BumpedVersion $baseVersion "patch"
$minorVersion = Get-BumpedVersion $baseVersion "minor"

function New-ReleaseFixture([string]$Name) {
    $directory = Join-Path $testBase $Name
    $work = Join-Path $directory "work"
    $remote = Join-Path $directory "remote.git"
    New-Item -ItemType Directory -Path $work -Force | Out-Null
    Invoke-TestGit $directory @("init", "--bare", "--quiet", $remote) | Out-Null
    Invoke-TestGit $directory @("init", "--quiet", "--initial-branch=main", $work) | Out-Null
    foreach ($file in @(
        ".gitignore", "latest.json", "publish.bat", "README.md",
        "src/CodexPlugIn.App/CodexPlugIn.App.csproj",
        "scripts/check-versions.mjs", "scripts/write-latest.mjs",
        "scripts/gh-retry.ps1", "scripts/publish-menu.ps1", "scripts/publish-windows.ps1"
    )) {
        $source = Join-Path $projectRoot $file
        $destination = Join-Path $work $file
        New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
        Copy-Item -LiteralPath $source -Destination $destination -Force
    }
    [IO.File]::AppendAllText((Join-Path $work "scripts/gh-retry.ps1"), "`n$mockGh", $utf8NoBom)
    [IO.File]::WriteAllText((Join-Path $work "scripts/package-windows.ps1"), $mockPackage, $utf8NoBom)
    $fixtureLatest = [ordered]@{
        appVersion = $baseVersion
        appCode = 2
        notes = ""
        downloadUrl = "https://github.com/ZhouJun2303/CodexPlugIn/releases/latest"
        releaseUrl = "https://github.com/ZhouJun2303/CodexPlugIn/releases/latest"
        downloads = [ordered]@{ windows = [ordered]@{ url = ""; sha256 = ""; size = 0 } }
    }
    [IO.File]::WriteAllText((Join-Path $work "latest.json"), (($fixtureLatest | ConvertTo-Json -Depth 5) + "`n"), $utf8NoBom)
    $monitorProject = Join-Path $work "src/CodexMonitor/CodexMonitor.csproj"
    New-Item -ItemType Directory -Path (Split-Path -Parent $monitorProject) -Force | Out-Null
    [IO.File]::WriteAllText($monitorProject, "<Project Sdk=`"Microsoft.NET.Sdk`"><PropertyGroup><Version>$baseVersion</Version></PropertyGroup></Project>`n", $utf8NoBom)
    Invoke-TestGit $work @("add", ".") | Out-Null
    Invoke-TestGit $work @("commit", "--quiet", "-m", "test: seed fixture") | Out-Null
    Invoke-TestGit $work @("remote", "add", "CodexPlugIn", $remote) | Out-Null
    Invoke-TestGit $work @("push", "--quiet", "CodexPlugIn", "main") | Out-Null
    return $work
}

function Get-ReleaseManifest([string]$Work) {
    Invoke-TestGit $Work @("fetch", "--quiet", "CodexPlugIn", "+refs/heads/release:refs/remotes/CodexPlugIn/release") | Out-Null
    $json = Invoke-TestGit $Work @("show", "CodexPlugIn/release:latest.json")
    return ($json | ConvertFrom-Json)
}

function Get-LineCount([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return 0 }
    return @(Get-Content -LiteralPath $Path | Where-Object { "$_".Trim() }).Count
}

function Assert-ReleaseComplete([string]$Work, [string]$Version, [int]$ExpectedAppCode, [int]$ExpectedBuilds) {
    Assert-True ((Invoke-TestGit $Work @("branch", "--show-current")) -eq "main") "Publish did not return to main"
    Assert-True (-not (Invoke-TestGit $Work @("status", "--porcelain"))) "Publish left a dirty worktree"
    $manifest = Get-ReleaseManifest $Work
    Assert-True ([string]$manifest.appVersion -eq $Version) "Release manifest version mismatch"
    Assert-True ([int]$manifest.appCode -eq $ExpectedAppCode) "Release appCode mismatch: $($manifest.appCode)"
    $expectedUrl = "https://github.com/ZhouJun2303/CodexPlugIn/releases/download/v$Version/CodexPlugIn.exe"
    Assert-True ([string]$manifest.downloads.windows.url -eq $expectedUrl) "Release download URL mismatch"
    $exePath = Join-Path $Work "publish/CodexPlugIn.exe"
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $exePath).Hash.ToLowerInvariant()
    Assert-True ([string]$manifest.downloads.windows.sha256 -eq $hash) "Release manifest SHA-256 mismatch"
    Assert-True ([int64]$manifest.downloads.windows.size -eq (Get-Item -LiteralPath $exePath).Length) "Release manifest size mismatch"
    Assert-True ((Invoke-TestGit $Work @("rev-parse", "v$Version^{}")) -eq (Invoke-TestGit $Work @("rev-parse", "CodexPlugIn/release"))) "Tag and release manifest commit differ"
    Assert-True ((Get-Content -Raw -LiteralPath (Join-Path $Work ".git/mock-release")).Trim() -eq "public") "Release was left as a draft"
    $assets = @(Get-Content -LiteralPath (Join-Path $Work ".git/mock-assets") | Where-Object { "$_".Trim() })
    Assert-True ($assets.Count -eq 3) "Expected three uploaded release assets"
    Assert-True ((Get-LineCount (Join-Path $Work ".git/mock-builds")) -eq $ExpectedBuilds) "Unexpected package build count"
}

$originalLocation = Get-Location
$testBase = Join-Path ([IO.Path]::GetTempPath()) ("codexplugin-publish-test-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $testBase -Force | Out-Null
$savedEnvironment = @{}
foreach ($name in @("GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL")) {
    $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}
try {
    $env:GIT_CONFIG_NOSYSTEM = "1"
    $env:XDG_CONFIG_HOME = $testBase
    $env:GIT_CONFIG_GLOBAL = Join-Path $testBase "empty-gitconfig"
    [IO.File]::WriteAllText($env:GIT_CONFIG_GLOBAL, "")
    $env:GIT_AUTHOR_NAME = $env:GIT_COMMITTER_NAME = "CodexPlugIn publish test"
    $env:GIT_AUTHOR_EMAIL = $env:GIT_COMMITTER_EMAIL = "publish-test@example.invalid"

    & {
        foreach ($file in @("gh-retry.ps1", "package-windows.ps1", "publish-menu.ps1", "publish-windows.ps1", "publish.test.ps1")) {
            $path = Join-Path $PSScriptRoot $file
            $bytes = [IO.File]::ReadAllBytes($path)
            Assert-True ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) "PowerShell 5.1 needs UTF-8 BOM: $file"
            $reader = [IO.StreamReader]::new($path, [Text.Encoding]::GetEncoding(936), $true)
            try { $source = $reader.ReadToEnd() } finally { $reader.Dispose() }
            $tokens = $null; $errors = $null
            [Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors) | Out-Null
            Assert-True (-not $errors) "Script does not parse on code page 936: $file"
        }
        $values = @("中文 空格", 'embedded"quote', 'C:\path with spaces\', '', '$()`; &|%')
        $program = 'process.stdout.write(JSON.stringify(process.argv.slice(1)) + "\n")'
        $result = Invoke-PublishProcess -Command node -Arguments (@("-e", $program, "--") + $values) -What "native argument quoting fixture"
        Assert-True ($result.Code -eq 0) "Argument fixture failed: $($result.Text)"
        $decoded = ConvertFrom-Json -InputObject (($result.Stdout -split "`n")[0])
        Assert-True ($decoded.Count -eq $values.Count) "Native argument count changed"
        for ($i = 0; $i -lt $values.Count; $i++) {
            Assert-True ($decoded[$i] -ceq $values[$i]) "Native argument $i changed"
        }
        Write-Host "PASS: UTF-8 BOM, PowerShell 5.1 parsing and native argument quoting"
    }

    & {
        $fixture = New-ReleaseFixture "first-release"
        [IO.File]::WriteAllText((Join-Path $fixture ".git/mock-create-timeout"), "timeout")
        $batch = Join-Path $fixture "publish.bat"
        $cmdLine = "`"$batch`" patch -Yes -SkipTests -Notes `"cmd e2e`""
        $output = @(& cmd.exe /d /c $cmdLine 2>&1)
        Assert-True ($LASTEXITCODE -eq 0) "publish.bat patch failed: $($output -join "`n")"
        Assert-ReleaseComplete $fixture $patchVersion 3 1
        $events = @(Get-Content -LiteralPath (Join-Path $fixture ".git/mock-events"))
        Assert-True (@($events | Where-Object { $_ -eq "create" }).Count -eq 1) "Create timeout duplicated the release"
        Assert-True (@($events | Where-Object { $_ -like "upload *" }).Count -eq 3) "All three assets were not uploaded"
        Write-Host "PASS: publish.bat full publish bumps version, creates release, uploads three assets and recovers a create timeout"

        . (Join-Path $fixture "scripts/publish-menu.ps1")
        $firstManifest = Get-ReleaseManifest $fixture
        Assert-True ([string]$firstManifest.notes -eq "cmd e2e") "Release notes were not preserved from publish.bat"
        Invoke-ReleaseFlow -Bump minor -Publish -ReleaseNotes "second release`n- detail line" -ReleaseNotesMarkdown "### ✨ 新功能`n`n- 第二版说明" -Confirm -SkipTests 6>&1 | Out-Null
        Assert-ReleaseComplete $fixture $minorVersion 4 2
        $secondManifest = Get-ReleaseManifest $fixture
        Assert-True ([string]$secondManifest.notes -eq "second release`n- detail line") "Multiline release notes were not preserved"
        $releaseNotes = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $fixture ".git/mock-release-notes")
        Assert-True ($releaseNotes.Contains("### ✨ 新功能") -and $releaseNotes.Contains("第二版说明")) "Markdown release notes were not sent to GitHub"
        $mainLatest = Get-Content -Raw -LiteralPath (Join-Path $fixture "latest.json") | ConvertFrom-Json
        Assert-True ([string]$mainLatest.appVersion -eq $minorVersion -and [string]$mainLatest.downloads.windows.url -eq "") "Main branch should keep the manifest template after publishing"
        Write-Host "PASS: subsequent release resolves latest.json conflict and increments appCode"
    }

    & {
        $fixture = New-ReleaseFixture "resume-upload"
        . (Join-Path $fixture "scripts/publish-menu.ps1")
        [IO.File]::WriteAllText((Join-Path $fixture ".git/mock-fail-sums"), "fail")
        $failure = $null
        try { Invoke-ReleaseFlow -Bump patch -Publish -ReleaseNotes "resume test" -Confirm -SkipTests 6>&1 | Out-Null } catch { $failure = $_ }
        Assert-True ($null -ne $failure) "Upload failure was reported as success"
        Assert-True ((Get-Content -Raw -LiteralPath (Join-Path $fixture ".git/mock-release")).Trim() -eq "draft") "Incomplete release became public"
        $tagCommit = Invoke-TestGit $fixture @("rev-parse", "v$patchVersion^{}")
        Remove-Item -LiteralPath (Join-Path $fixture ".git/mock-fail-sums") -Force
        Remove-Item -LiteralPath (Join-Path $fixture "publish/CodexPlugIn.exe") -Force
        Invoke-ReleaseFlow -Publish -ReleaseNotes "resume test" -Confirm -SkipTests 6>&1 | Out-Null
        Assert-ReleaseComplete $fixture $patchVersion 3 1
        Assert-True ((Invoke-TestGit $fixture @("rev-parse", "v$patchVersion^{}")) -eq $tagCommit) "Resume moved the release tag"
        Write-Host "PASS: failed upload stays in draft and current-version publish downloads the verified exe, uploads missing assets and does not rebuild"
    }

    & {
        $fixture = New-ReleaseFixture "package-only"
        . (Join-Path $fixture "scripts/publish-menu.ps1")
        $remoteBefore = Invoke-TestGit $fixture @("rev-parse", "CodexPlugIn/main")
        Invoke-ReleaseFlow -Bump patch -PackageOnly -ReleaseNotes "local package" -Confirm -SkipTests 6>&1 | Out-Null
        Assert-True ((Invoke-TestGit $fixture @("branch", "--show-current")) -eq "main") "Package-only changed branch"
        Assert-True ((Invoke-TestGit $fixture @("rev-list", "--count", "$remoteBefore..main")) -eq "1") "Package-only did not keep one local version commit"
        Assert-True (-not (Test-Path -LiteralPath (Join-Path $fixture ".git/mock-release"))) "Package-only created a GitHub release"
        $localManifest = Get-Content -Raw -LiteralPath (Join-Path $fixture "publish/latest.json") | ConvertFrom-Json
        Assert-True ([string]$localManifest.appVersion -eq $patchVersion -and [int]$localManifest.appCode -eq 3) "Package-only manifest mismatch"
        Assert-True (-not (Test-Path -LiteralPath (Join-Path $fixture ".git/mock-events"))) "Package-only called GitHub"
        Write-Host "PASS: package-only bumps and commits locally, builds artifacts and does not push"
    }

    & {
        $fixture = New-ReleaseFixture "rejected-push"
        . (Join-Path $fixture "scripts/publish-menu.ps1")
        $remoteLine = Invoke-TestGit $fixture @("ls-remote", "--heads", "CodexPlugIn", "refs/heads/main")
        $oldRemote = ($remoteLine -split '\s+')[0]
        $tree = Invoke-TestGit $fixture @("rev-parse", "HEAD^{tree}")
        $diverged = Invoke-TestGit $fixture @("commit-tree", $tree, "-p", $oldRemote, "-m", "test: remote diverged")
        Invoke-TestGit $fixture @("push", "--quiet", "CodexPlugIn", "${diverged}:refs/heads/main") | Out-Null
        $failure = $null
        try { Invoke-ReleaseFlow -Bump patch -Publish -ReleaseNotes "rejected" -Confirm -SkipTests 6>&1 | Out-Null } catch { $failure = $_ }
        Assert-True ($null -ne $failure) "Rejected push was reported as success"
        Assert-True ((Invoke-TestGit $fixture @("branch", "--show-current")) -eq "main") "Rejected push left the wrong branch checked out"
        $remoteLineAfter = Invoke-TestGit $fixture @("ls-remote", "--heads", "CodexPlugIn", "refs/heads/main")
        Assert-True ((($remoteLineAfter -split '\s+')[0]) -eq $diverged) "Rejected push rewrote the remote branch"
        Assert-True ((Invoke-TestGit $fixture @("branch", "--list", "release")) -eq "") "Rejected push created a local release branch"
        Assert-True ((Get-LineCount (Join-Path $fixture ".git/mock-builds")) -eq 0) "Rejected push still built the release"
        Write-Host "PASS: rejected source push stops before release branch changes or packaging"
    }

    Write-Host "All 5 publish regression scenarios passed."
} finally {
    if ($originalLocation -and $originalLocation.Provider.Name -eq "FileSystem") {
        Set-Location -LiteralPath $originalLocation.ProviderPath
    }
    foreach ($name in $savedEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name], "Process")
    }
    $resolvedBase = [IO.Path]::GetFullPath($testBase)
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    if ($resolvedBase.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $resolvedBase -Recurse -Force -ErrorAction SilentlyContinue
    }
}
