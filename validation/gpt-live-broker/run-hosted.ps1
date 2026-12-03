[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Release,
    [Parameter(Mandatory)][string]$PlaywrightEntry,
    [Parameter(Mandatory)][string]$Chrome,
    [Parameter(Mandatory)][string]$JobMonitor
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -ne 'X64' -or
    $env:GITHUB_REPOSITORY -ne 'cyberphysicsai/chainchat' -or $env:GITHUB_RUN_ID -notmatch '^\d+$' -or
    $env:GITHUB_REF -ne 'refs/heads/codex-validation-native-l31-gpt-live-broker-61e1e2f') {
    throw 'The GPT-Live component check requires the intended hosted qualification ref.'
}

function Get-PlainPath([string]$Name) {
    $item = Get-Item -LiteralPath $Name
    for ($ancestor = $item; $ancestor; $ancestor = $(if ($ancestor.PSIsContainer) { $ancestor.Parent } else { $ancestor.Directory })) {
        if ($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'A GPT-Live qualification path was redirected.'
        }
    }
    return $item.FullName
}

function Assert-Hash([string]$Name, [string]$Expected) {
    if ((Get-FileHash -LiteralPath (Get-PlainPath $Name) -Algorithm SHA256).Hash -ne $Expected) {
        throw ('A qualification input differs from its SHA-256 pin: ' + (Split-Path -Leaf $Name))
    }
}

$tmp = (Get-PlainPath $env:RUNNER_TEMP).TrimEnd('\')
$installRoot = Get-PlainPath (Join-Path $tmp 'cc-l31-install')
$expectedRelease = Join-Path $installRoot 'releases\2.0.3'
$current = Get-PlainPath $Release
if ($current -ne $expectedRelease -or (Split-Path -Parent $installRoot) -ne $tmp) {
    throw 'Use only the disposable stock no-launch installation.'
}
$pointer = Get-PlainPath (Join-Path $installRoot 'current')
if ((Get-Content -LiteralPath $pointer -Raw).Trim() -ne '2.0.3' -or
    (Test-Path -LiteralPath (Join-Path $installRoot 'update-control\owner.json'))) {
    throw 'The disposable installation has an unexpected selection or running owner.'
}
$pointerHash = (Get-FileHash -LiteralPath $pointer -Algorithm SHA256).Hash

$node = Join-Path $current 'node\node.exe'
$python = Join-Path $current 'python\python.exe'
$check = Join-Path $PSScriptRoot 'check.mjs'
$guard = Join-Path $PSScriptRoot 'loopback-guard.mjs'
$monitor = Get-PlainPath $JobMonitor
$PlaywrightEntry = Get-PlainPath $PlaywrightEntry
$Chrome = Get-PlainPath $Chrome
$browserCache = Get-PlainPath (Join-Path $tmp 'cc-gpt-live-chromium')
if ($Chrome -ne (Join-Path $browserCache 'chromium-1248\chrome-win64\chrome.exe') -or
    (Split-Path -Leaf $PlaywrightEntry) -ne 'index.mjs') {
    throw 'Use the pinned Chromium 1248 and provisioned Playwright Core entry.'
}

$pins = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'pins.json') -Raw | ConvertFrom-Json -AsHashtable
Assert-Hash $node $pins.node
Assert-Hash $python $pins.python
Assert-Hash (Join-Path $current 'openclaw-fork.tgz') $pins.desktopFork
Assert-Hash (Join-Path $current 'release-manifest.json') $pins.releaseManifest
Assert-Hash $monitor $pins.monitor
Assert-Hash $PlaywrightEntry $pins.playwright
Assert-Hash $Chrome $pins.chrome
Assert-Hash $check $pins.check
Assert-Hash $guard $pins.guard

$id = [Guid]::NewGuid().ToString('N')
$folder = (New-Item -ItemType Directory -Path (Join-Path $tmp ('cc-gpt-live-job-' + $id))).FullName
$report = (New-Item -ItemType Directory -Path (Join-Path $folder 'receipts')).FullName
$scratch = (New-Item -ItemType Directory -Path (Join-Path $folder ('cc-gpt-live-broker-' + $id))).FullName
$job = Join-Path $report 'job.jsonl'
$log = Join-Path $report 'component.log'
$envFile = Join-Path $folder 'runtime-env.json'
$system = Get-PlainPath $env:SystemRoot
$envMap = @{
    SystemRoot = $system
    WINDIR = $system
    COMSPEC = Join-Path $system 'System32\cmd.exe'
    PATH = ((Split-Path -Parent $node), (Join-Path $system 'System32'), $system) -join ';'
    NODE_DISABLE_COMPILE_CACHE = '1'
    CI = '1'
    NO_COLOR = '1'
}
foreach ($name in @('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'OPENCLAW_HOME', 'OPENCLAW_STATE_DIR')) {
    $envMap[$name] = $scratch
}
$envMap.OPENCLAW_CONFIG_PATH = Join-Path $scratch 'openclaw.json'
$envMap | ConvertTo-Json -Compress | Set-Content -LiteralPath $envFile -Encoding utf8NoBOM

[ordered]@{
    source = $pins.source
    artifactSourceRun = $pins.artifactSourceRun
    installerArtifactId = $pins.installerArtifactId
    installerSha256 = $pins.installer
    componentSha256 = $pins.check
    loopbackGuardSha256 = $pins.guard
    scope = 'gpt-live-broker-component'
} | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $report 'qualification.json') -Encoding utf8NoBOM
"gpt_live_receipts=$report" | Out-File -LiteralPath $env:GITHUB_OUTPUT -Encoding utf8 -Append

$cleanupAllowed = $false
try {
    $monitorArgs = @(
        '--stage', 'hosted-windows-61e1e2f-gpt-live-broker', '--cwd', $scratch, '--env-file', $envFile,
        '--log', $log, '--start-mib', '5632', '--floor-mib', '2304', '--job-cap-mib', '3072',
        '--baseline-seconds', '8', '--timeout-seconds', '130', '--',
        $node, $check, $current, $PlaywrightEntry, $Chrome, $scratch
    )
    & $python -I -B $monitor @monitorArgs | Tee-Object -FilePath $job
    $exitCode = $LASTEXITCODE
    $terminal = Get-Content -LiteralPath $job -Tail 1 | ConvertFrom-Json
    $cleanupAllowed = $terminal.state -eq 'insufficient-headroom' -or
        ($terminal.PSObject.Properties['remainingJobProcesses'] -and $terminal.remainingJobProcesses -eq 0)
    if ($exitCode -ne 0 -or !$cleanupAllowed -or $terminal.state -ne 'completed') {
        throw 'The component Job failed or could not prove process retirement. Inspect its bounded receipt.'
    }
    $records = @(Get-Content -LiteralPath $log | Where-Object { $_ -match '^\{"exactPackagedGptLiveBroker":' })
    if ($records.Count -ne 1) { throw 'The component did not produce one successful receipt.' }
    $receipt = $records[0] | ConvertFrom-Json
    $deniedByProxy = $receipt.proxyDenials.startup.connect + $receipt.proxyDenials.startup.absoluteTarget +
        $receipt.proxyDenials.active.connect + $receipt.proxyDenials.active.absoluteTarget
    if ($receipt.exactPackagedGptLiveBroker -ne $true -or $receipt.nativeControlBound -ne $true -or
        $receipt.scope -ne 'provider-component-no-gateway' -or $receipt.externalService -ne $false -or
        $receipt.actualBrowserLoopbackAudio -ne $true -or $receipt.offerCredentialReplayDenied -ne $true -or
        $receipt.replacementAbortedFirst -ne $true -or $receipt.oldResultSuppressed -ne $true -or
        $receipt.latestResultAppendedOnce -ne $true -or $receipt.stockCloseReleasedAllReservations -ne $true -or
        $receipt.exactLoopbackSelectedIcePairs -ne $true -or $receipt.readyFakeMediaPeers -ne 2 -or
        $receipt.unexpectedDocumentRequests -ne 0 -or $receipt.brokerTransportDenials -ne 0 -or
        $receipt.transportGuardDenials -ne $deniedByProxy -or $receipt.sidebandSyntheticCalls -ne 2) {
        throw 'The component receipt did not prove the admitted workflow.'
    }
    Assert-Hash $pointer $pointerHash
    if (Test-Path -LiteralPath (Join-Path $installRoot 'update-control\owner.json')) {
        throw 'An unexpected Gateway owner was recorded.'
    }
} finally {
    if ($cleanupAllowed) {
        $resolvedScratch = Get-PlainPath $scratch
        $resolvedInstall = Get-PlainPath $installRoot
        if ($resolvedScratch -ne $scratch -or (Split-Path -Parent $resolvedScratch) -ne $folder -or
            (Split-Path -Leaf $resolvedScratch) -ne ('cc-gpt-live-broker-' + $id) -or
            (Split-Path -Parent $resolvedInstall) -ne $tmp -or
            (Split-Path -Leaf $resolvedInstall) -ne 'cc-l31-install') {
            throw 'A GPT-Live cleanup target fell outside the owned fixture.'
        }
        Remove-Item -LiteralPath $resolvedScratch -Recurse -Force
        Remove-Item -LiteralPath $resolvedInstall -Recurse -Force
        Remove-Item -LiteralPath $envFile -Force
        [ordered]@{
            scratchRemoved = !(Test-Path -LiteralPath $scratch)
            installationRemoved = !(Test-Path -LiteralPath $installRoot)
        } | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $report 'cleanup.json') -Encoding utf8NoBOM
    }
}
