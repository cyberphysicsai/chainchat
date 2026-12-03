[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$PlaywrightEntry,
    [Parameter(Mandatory)][string]$Chrome,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$PlaywrightEntrySha256,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ChromeSha256
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if (-not $IsWindows -or $env:RUNNER_OS -cne 'Windows' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    $env:GITHUB_ACTIONS -cne 'true' -or $env:GITHUB_RUN_ID -cnotmatch '^[1-9][0-9]*$' -or
    $env:RUNNER_ARCH -cne 'X64') { throw 'A fresh x64 Windows GitHub-hosted runner is required.' }

$temp = (Resolve-Path -LiteralPath $env:RUNNER_TEMP).Path
$scratchName = 'cc-l30-hosted-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$scratch = (New-Item -ItemType Directory -Path (Join-Path $temp $scratchName)).FullName
$receipts = (New-Item -ItemType Directory -Path (Join-Path $temp 'cc-l30-wss-receipts')).FullName
$installRoot = Join-Path $scratch 'native'
if ($installRoot.Length -gt 100) { throw 'Setup requires an owned installation path of 100 characters or fewer.' }
$profileRoot = Join-Path $scratch 'setup-profile'
$assets = Join-Path $scratch 'assets'
$cache = Join-Path $scratch 'cache'
$monitor = Join-Path $PSScriptRoot 'monitor_windows_build.py'
$publicManifest = 'f3b05f504af7a1a97cdc2eb8221c57458ee74279067a46d0afc18adad09e46e7'
$setupValidationPython = (Get-Command python -CommandType Application | Select-Object -First 1).Source
$script:cleanupOwned = $true
$system = (Resolve-Path -LiteralPath $env:SystemRoot).Path

function Assert-Hash([string]$file, [string]$expected) {
    $item = Get-Item -LiteralPath $file
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'A pinned fixture input was redirected.' }
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() -cne $expected) {
        throw ('Unexpected SHA-256 for ' + $item.Name)
    }
}

function Fixture-Environment([string]$profile, [string]$nodeHome = '') {
    $envMap = @{
        SystemRoot = $system
        WINDIR = $system
        SystemDrive = [IO.Path]::GetPathRoot($system).TrimEnd('\')
        COMSPEC = Join-Path $system 'System32\cmd.exe'
        PATH = (@($nodeHome, (Join-Path $system 'System32'), $system) | Where-Object { $_ }) -join ';'
        PATHEXT = '.COM;.EXE;.BAT;.CMD'
        NODE_DISABLE_COMPILE_CACHE = '1'
        OPENCLAW_NO_RESPAWN = '1'
        OPENCLAW_SKIP_CHANNELS = '1'
        OPENCLAW_SKIP_CRON = '1'
        OPENCLAW_SKIP_PROVIDERS = '1'
        OPENCLAW_SKIP_CANVAS_HOST = '1'
        OPENCLAW_NO_AUTO_UPDATE = '1'
        OPENCLAW_CONFIG_PATH = Join-Path $profile 'openclaw.json'
        CI = '1'
        NO_COLOR = '1'
        GH_PROMPT_DISABLED = '1'
        GIT_TERMINAL_PROMPT = '0'
        GITHUB_ACTIONS = $env:GITHUB_ACTIONS
        GITHUB_RUN_ID = $env:GITHUB_RUN_ID
        RUNNER_ENVIRONMENT = $env:RUNNER_ENVIRONMENT
        RUNNER_OS = $env:RUNNER_OS
        RUNNER_TEMP = $temp
    }
    foreach ($name in @('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'OPENCLAW_HOME', 'OPENCLAW_STATE_DIR')) {
        $envMap[$name] = $profile
    }
    return $envMap
}

function Invoke-Bounded([string]$name, [string]$profile, [string]$python, [hashtable]$envMap,
                        [int]$cap, [int]$timeoutSeconds, [string[]]$command) {
    $envFile = Join-Path $scratch ($name + '-env.json')
    $stdLog = Join-Path $receipts ($name + '.log')
    $jobLog = Join-Path $receipts ($name + '-job.jsonl')
    $envMap | ConvertTo-Json -Compress | Set-Content -LiteralPath $envFile -Encoding utf8NoBOM
    $script:cleanupOwned = $false
    & $python -I -B $monitor --stage "hosted-windows-l30-$name" --cwd $profile --env-file $envFile `
        --log $stdLog --start-mib ($cap + 2304 + 256) --floor-mib 2304 --job-cap-mib $cap `
        --baseline-seconds 8 --timeout-seconds $timeoutSeconds -- @command | Tee-Object -FilePath $jobLog
    $code = $LASTEXITCODE
    $terminal = Get-Content -LiteralPath $jobLog -Tail 1 | ConvertFrom-Json
    $script:cleanupOwned = ($terminal.state -eq 'insufficient-headroom' -or
        ($terminal.PSObject.Properties['remainingJobProcesses'] -and $terminal.remainingJobProcesses -eq 0))
    if (-not $script:cleanupOwned -or $code -ne 0 -or $terminal.state -ne 'completed') {
        throw ("Hosted verification stage '$name' failed. See the bounded Job receipt.")
    }
}

try {
    $PlaywrightEntry = (Resolve-Path -LiteralPath $PlaywrightEntry).Path
    $Chrome = (Resolve-Path -LiteralPath $Chrome).Path
    if ((Split-Path -Leaf $PlaywrightEntry) -cne 'index.mjs' -or (Split-Path -Leaf $Chrome) -cne 'chrome.exe') {
        throw 'Expected the provisioned Playwright Core entry and Chromium executable.'
    }
    Assert-Hash $PlaywrightEntry $PlaywrightEntrySha256
    Assert-Hash $Chrome $ChromeSha256
    Assert-Hash $monitor '453c9a6176ac802e3dd5b48c7b86a38734efa97f5d77cec7ef626a466b343fd4'
    & $setupValidationPython -I -B (Join-Path $PSScriptRoot 'prepare.py') fetch $assets $cache |
        Tee-Object -FilePath (Join-Path $receipts 'artifact-inputs.jsonl')
    if ($LASTEXITCODE) { throw 'Public Setup/cache attestation failed.' }
    New-Item -ItemType Directory -Path $profileRoot | Out-Null
    $setup = Join-Path $assets 'CypherTempre-ChainChat-Setup-2.0.2-windows-x64.exe'
    Assert-Hash $setup 'a3122391d0b146821168edde3d5838ee38d06cbafe1cc6f8bc576cc7655bd0e7'
    $installEnvironment = Fixture-Environment $profileRoot
    Invoke-Bounded 'setup' $profileRoot $setupValidationPython $installEnvironment 1696 1000 `
        @($setup, '--quiet', '--no-launch', '--install-root', $installRoot, '--cache-dir', $cache)

    $release = Join-Path $installRoot 'releases\2.0.2'
    if ((Resolve-Path -LiteralPath $release).Path -cne $release -or
        ((Get-Item -LiteralPath $release).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ((Get-Item -LiteralPath $installRoot).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ((Get-Item -LiteralPath (Split-Path -Parent $release)).Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Get-Content -LiteralPath (Join-Path $installRoot 'current') -Raw).Trim() -cne '2.0.2' -or
        (Test-Path -LiteralPath (Join-Path $installRoot 'update-control\owner.json'))) {
        throw 'Setup did not leave the expected idle physical installation.'
    }
    Assert-Hash (Join-Path $release 'release-manifest.json') $publicManifest
    Assert-Hash (Join-Path $release 'openclaw-fork.tgz') 'd9a64da1b77585b257c3ba514320ebdc3ca77d2003de4b8f062d73dd5fcd0897'
    $node = Join-Path $release 'node\node.exe'
    $python = Join-Path $release 'python\python.exe'
    Assert-Hash $node 'f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb'
    Assert-Hash $python 'd4e19e9a33268fb0ce575a24ab2d4b85972524f1933df008a6befc14dce19fbd'
    $profile = (New-Item -ItemType Directory -Path (Join-Path $scratch ('cc-github-preview-rpc-' + [guid]::NewGuid().ToString('N')))).FullName
    $environment = Fixture-Environment $profile (Split-Path -Parent $node)
    $certificateFixture = Join-Path $PSScriptRoot 'make-certificate.py'
    Invoke-Bounded 'tls' $profile $python $environment 384 110 @($python, '-I', '-B', $certificateFixture)
    $fixture = Join-Path $PSScriptRoot 'fixture.mjs'
    Invoke-Bounded 'browser' $profile $python $environment 2432 320 @($node, '--max-old-space-size=384', $fixture, $release, $PlaywrightEntry, $Chrome)
    $accepted = @(Select-String -LiteralPath (Join-Path $receipts 'browser.log') -SimpleMatch '"event":"exactInstalledRemoteBrowserGithubPreview"')
    if ($accepted.Count -ne 1) { throw 'The hosted fixture had no exact packaged remote-browser receipt.' }
    Write-Output $accepted[0].Line
} finally {
    if ($script:cleanupOwned) {
        $resolved = (Resolve-Path -LiteralPath $scratch).Path
        if ($resolved -cne $scratch -or (Split-Path -Parent $resolved) -cne $temp.TrimEnd('\') -or
            (Split-Path -Leaf $resolved) -cne $scratchName -or
            ((Get-Item -LiteralPath $resolved).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Refusing to clean anything outside the exact hosted fixture directory.'
        }
        Remove-Item -LiteralPath $resolved -Recurse -Force
        [pscustomobject]@{ scratchRemoved = !(Test-Path -LiteralPath $resolved) } |
            ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $receipts 'cleanup.json') -Encoding utf8NoBOM
    }
}
