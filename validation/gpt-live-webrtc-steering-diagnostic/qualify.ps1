[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Release,
    [Parameter(Mandatory)][string]$JobMonitor,
    [Parameter(Mandatory)][string]$RuntimePins,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$RuntimePinsSha256,
    [Parameter(Mandatory)][string]$PlaywrightEntry,
    [Parameter(Mandatory)][string]$Chrome
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$pins = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'candidate-pins.json') -Raw | ConvertFrom-Json -AsHashtable
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -ne 'X64' -or
    $env:GITHUB_REPOSITORY -ne $pins.repository -or $env:GITHUB_RUN_ID -notmatch '^\d+$' -or
    $env:GITHUB_REF -ne 'refs/heads/codex-validation-native-l31-gpt-live-webrtc-steering-diagnostic-e73e8da') {
    throw 'L31 qualification requires the intended disposable GitHub-hosted Windows runner.'
}
if ([string]$pins.workflowRun -notmatch '^[1-9][0-9]+$') {
    throw 'An independently verified e73e8da Windows build must be pinned before qualification.'
}

function Get-PlainPath([string]$Name) {
    $item = Get-Item -LiteralPath $Name
    for ($ancestor = $item; $ancestor; $ancestor = $(if ($ancestor.PSIsContainer) { $ancestor.Parent } else { $ancestor.Directory })) {
        if ($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'An L31 qualification path was redirected.' }
    }
    return $item.FullName
}

function Assert-FileDigest([string]$Name, [string]$Expected) {
    $checked = Get-PlainPath $Name
    if ((Get-FileHash -LiteralPath $checked -Algorithm SHA256).Hash -ne $Expected) {
        throw ('An L31 qualification input differs from its admitted SHA-256: ' + (Split-Path -Leaf $checked))
    }
}

$tmp = (Get-PlainPath $env:RUNNER_TEMP).TrimEnd('\')
$runtimePinPath = Get-PlainPath $RuntimePins
Assert-FileDigest $runtimePinPath $RuntimePinsSha256
$runtime = Get-Content -LiteralPath $runtimePinPath -Raw | ConvertFrom-Json -AsHashtable
if ((!$runtimePinPath.StartsWith($tmp + '\', [StringComparison]::OrdinalIgnoreCase)) -or
    $runtime.source -ne $pins.source -or $runtime.tree -ne $pins.tree -or
    $runtime.skillTree -ne $pins.skillTree -or $runtime.workflowRun -ne $pins.workflowRun -or
    $runtime.version -ne $pins.version -or $runtime.artifactId -le 0 -or
    $runtime.artifactZipSha256 -notmatch '^[a-f0-9]{64}$' -or $runtime.installerSha256 -notmatch '^[a-f0-9]{64}$') {
    throw 'The independently verified Windows installer receipt does not identify this candidate.'
}
$current = Get-PlainPath $Release
$releases = Split-Path -Parent $current
$installRoot = Split-Path -Parent $releases
if ($installRoot -ne (Join-Path $tmp 'cc-l31-install') -or
    !$current.StartsWith($tmp + '\', [StringComparison]::OrdinalIgnoreCase) -or
    (Split-Path -Leaf $current) -ne $pins.version -or (Split-Path -Leaf $releases) -ne 'releases') {
    throw 'Use an actual no-launch candidate installation in RUNNER_TEMP.'
}
$selected = Get-PlainPath (Join-Path $installRoot 'current')
if ((Get-Content -LiteralPath $selected -Raw).Trim() -ne $pins.version) {
    throw 'The stock install did not select the intended release.'
}
if (Test-Path -LiteralPath (Join-Path $installRoot 'update-control/owner.json')) {
    throw 'Provide a no-launch installation with no recorded app owner.'
}
$monitor = Get-PlainPath $JobMonitor
$node = Join-Path $current 'node/node.exe'
$python = Join-Path $current 'python/python.exe'
$PlaywrightEntry = Get-PlainPath $PlaywrightEntry
$Chrome = Get-PlainPath $Chrome
if ($Chrome -ne (Join-Path $tmp 'cc-gpt-live-chromium\chromium-1248\chrome-win64\chrome.exe') -or
    (Split-Path -Leaf $PlaywrightEntry) -ne 'index.mjs') {
    throw 'Use the pinned hosted Chromium and locked Playwright Core entry.'
}
Assert-FileDigest $PlaywrightEntry $pins.playwrightSha256
Assert-FileDigest $Chrome $pins.chromeSha256
Assert-FileDigest $monitor $pins.monitorSha256
Assert-FileDigest $node $runtime.files['node/node.exe']
Assert-FileDigest $python $runtime.files['python/python.exe']
Assert-FileDigest (Join-Path $current 'openclaw-fork.tgz') $runtime.files['openclaw-fork.tgz']

$name = 'cc-l31-webrtc-' + [Guid]::NewGuid().ToString('N')
$folder = (New-Item -ItemType Directory -Path (Join-Path $tmp $name)).FullName
$report = (New-Item -ItemType Directory -Path (Join-Path $folder 'receipts')).FullName
$code = (New-Item -ItemType Directory -Path (Join-Path $folder 'fixture-code')).FullName
$tls = (New-Item -ItemType Directory -Path (Join-Path $code 'tls')).FullName
$scratchName = 'cc-talk-delegation-' + [Guid]::NewGuid().ToString('N')
$scratch = (New-Item -ItemType Directory -Path (Join-Path $folder $scratchName)).FullName
$fixture = Join-Path $code 'fixture.mjs'
$fixtureFiles = @('fixture.mjs','loopback.mjs','provider-peer.mjs','media-loopback.mjs','plugin-load-probe.mjs',
    'make-certificate.py','receipt.mjs','steering-capture.mjs')
if (@(Compare-Object ($fixtureFiles | Sort-Object) ($pins.fixtureFiles.Keys | Sort-Object) -CaseSensitive).Count -ne 0) {
    throw 'Unexpected browser diagnostic fixture inputs.'
}
foreach ($relative in $fixtureFiles) {
    $inputFile = Join-Path $PSScriptRoot $relative
    Assert-FileDigest $inputFile $pins.fixtureFiles[$relative]
    Copy-Item -LiteralPath $inputFile -Destination (Join-Path $code $relative)
    Assert-FileDigest (Join-Path $code $relative) $pins.fixtureFiles[$relative]
}
$copiedRuntimePins = Join-Path $code 'candidate-runtime.json'
Copy-Item -LiteralPath $runtimePinPath -Destination $copiedRuntimePins
Assert-FileDigest $copiedRuntimePins $RuntimePinsSha256

$system = Get-PlainPath $env:SystemRoot
$environment = @{
    SystemRoot = $system
    WINDIR = $system
    COMSPEC = (Join-Path $system 'System32/cmd.exe')
    PATH = ((Split-Path -Parent $node), (Join-Path $system 'System32'), $system) -join ';'
    NODE_DISABLE_COMPILE_CACHE = '1'
    CI = '1'
    NO_COLOR = '1'
}
foreach ($key in @('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR')) {
    $environment[$key] = $scratch
}
$envFile = Join-Path $code 'environment.json'
$environment | ConvertTo-Json | Set-Content -LiteralPath $envFile -Encoding utf8NoBOM
$receipt = Join-Path $report 'qualification.json'
[ordered]@{
    artifactSourceRun = $pins.workflowRun
    releaseSource = $pins.source
    releaseSourceTree = $pins.tree
    installerArtifactId = $runtime.artifactId
    expectedArtifactSha256 = $runtime.artifactZipSha256
    expectedInstallerSha256 = $runtime.installerSha256
    inspectedDesktopForkSha256 = $runtime.files['openclaw-fork.tgz']
    scenarioSha256 = $pins.fixtureFiles['fixture.mjs']
    nativeSteeringReporterSha256 = $pins.fixtureFiles['receipt.mjs']
    nativeSteeringCaptureSha256 = $pins.fixtureFiles['steering-capture.mjs']
    runtimePinsSha256 = $RuntimePinsSha256
    installedCandidate = $pins.version
    scope = 'direct-browser-caller-real-installed-gateway'
} | ConvertTo-Json -Compress | Set-Content -LiteralPath $receipt -Encoding utf8NoBOM
if ($env:GITHUB_OUTPUT) {
    "webrtc_receipts=$report" | Out-File -LiteralPath $env:GITHUB_OUTPUT -Encoding utf8 -Append
}

$cleanupAllowed = $true
$exitCode = 1
try {
    $certEnvironment = $environment.Clone()
    $certEnvironment.GITHUB_ACTIONS = 'true'
    $certEnvironment.RUNNER_ENVIRONMENT = 'github-hosted'
    $certEnvironment.RUNNER_OS = 'Windows'
    $certEnvironment.RUNNER_TEMP = $tmp
    $certEnvPath = Join-Path $code 'certificate-env.json'
    $certEnvironment | ConvertTo-Json | Set-Content -LiteralPath $certEnvPath -Encoding utf8NoBOM
    $certLog = Join-Path $report 'certificate.log'
    $certJob = Join-Path $report 'certificate-job.jsonl'
    $cleanupAllowed = $false
    $arguments = @(
        '--stage', 'windows-e73e8da-gpt-live-owned-ca', '--cwd', $tls, '--env-file', $certEnvPath,
        '--log', $certLog, '--start-mib', '3328', '--floor-mib', '2304', '--job-cap-mib', '384',
        '--baseline-seconds', '5', '--timeout-seconds', '100', '--',
        $python, '-I', '-B', (Join-Path $code 'make-certificate.py')
    )
    & $python -I -B $monitor @arguments | Tee-Object -FilePath $certJob
    $certExit = $LASTEXITCODE
    $certTerminal = Get-Content -LiteralPath $certJob -Tail 1 | ConvertFrom-Json
    $cleanupAllowed = $certTerminal.state -eq 'insufficient-headroom' -or $certTerminal.remainingJobProcesses -eq 0
    if ($certExit -ne 0 -or !$cleanupAllowed -or $certTerminal.state -ne 'completed') {
        throw 'The isolated CA generation did not complete safely.'
    }
    if (@(Select-String -LiteralPath $certLog -SimpleMatch '{"ownedTlsFixture":true,"onlyExpectedHostname":true,"caPrivateKeyRetired":true}').Count -ne 1) {
        throw 'The fixture could not attest local TLS material.'
    }

    $log = Join-Path $report 'gpt-live-webrtc.log'
    $job = Join-Path $report 'job.jsonl'
    $cleanupAllowed = $false
    $arguments = @(
        '--stage', 'windows-e73e8da-installed-gpt-live-steering-observation', '--cwd', $scratch, '--env-file', $envFile,
        '--log', $log, '--start-mib', '6400', '--floor-mib', '2304', '--job-cap-mib', '3584',
        '--baseline-seconds', '8', '--timeout-seconds', '290', '--',
        $node, $fixture, $current, $scratch, 'active', $PlaywrightEntry, $Chrome, $pins.chromeSha256
    )
    & $python -I -B $monitor @arguments | Tee-Object -FilePath $job
    $exitCode = $LASTEXITCODE
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 20 }
    $terminal = Get-Content -LiteralPath $job -Tail 1 | ConvertFrom-Json
    $cleanupAllowed = $terminal.state -eq 'insufficient-headroom' -or $terminal.remainingJobProcesses -eq 0
    if ($exitCode -ne 0 -or !$cleanupAllowed -or $terminal.state -ne 'completed') {
        throw 'The installed browser Gateway Job did not complete safely.'
    }
    $success = @(Get-Content -LiteralPath $log | Where-Object { $_ -match '^\{"exactInstalledGptLiveBrowserGateway":' })
    if ($success.Count -ne 1) { throw 'Expected one bounded browser Gateway success receipt.' }
    $observed = @(Get-Content -LiteralPath $log | Where-Object { $_ -match '^\{"nativeSteeringObservation":' })
    if ($observed.Count -ne 1) { throw 'Expected one scoped native steering observation receipt.' }
    $diagnostic = $observed[0] | ConvertFrom-Json
    if ($diagnostic.scenarioPassed -ne $true -or $diagnostic.diagnosticStreamClosed -ne $true -or
        $diagnostic.ownerControlSilent -ne $true -or $diagnostic.beforeStimulus -ne 0 -or $diagnostic.invalid -ne $false -or
        $diagnostic.phases[0] -cne 'deferred-preparation-started' -or $diagnostic.phases -cnotcontains 'mailbox-accepted') {
        throw 'The successful browser run lacks its private steering observations.'
    }
    $evidence = $success[0] | ConvertFrom-Json
    if ($evidence.scope -ne 'direct-browser-caller-real-installed-gateway' -or
        $evidence.source -ne $pins.source -or $evidence.installed -ne $pins.version -or
        $evidence.realAuthenticatedTalkClientCreate -ne $true -or $evidence.gatewayProviderSideband -ne $true -or
        $evidence.actualChromiumLoopbackAudioBothWays -ne $true -or $evidence.replayDenied -ne $true -or
        $evidence.providerBoundary.create -ne 1 -or $evidence.providerBoundary.attach -ne 1 -or $evidence.providerBoundary.refused -ne 0 -or
        $evidence.sessionSelectedModelReadback -ne $true -or $evidence.selectedModelAndPoI -ne $true -or
        $evidence.nativeReadContinuations -notin @(2,3) -or $evidence.callerSteerDelivered -ne $true -or
        $evidence.crossConnectionControlDenied -ne $true -or $evidence.newerSpokenTaskRetainedCurrentRun -ne $true -or
        $evidence.finalOnlyOnLatestDelegation -ne $true -or $evidence.retiredSteeringDenied -ne $true -or
        $evidence.verifiedScratchTimechains -ne 2 -or $evidence.modelRequests -ne ($evidence.nativeReadContinuations + 2) -or
        $evidence.unexpectedBrowserDocuments -ne 0 -or $evidence.nodeDeniedNetwork -ne 0) {
        throw 'The receipt did not prove the bounded browser Gateway workflow.'
    }
} finally {
    if ($cleanupAllowed) {
        foreach ($child in @($scratch, $code)) {
            $resolved = Get-PlainPath $child
            if ((Split-Path -Parent $resolved) -ne $folder -or
                (Split-Path -Leaf $resolved) -notin @($scratchName, 'fixture-code')) {
                throw 'A browser Gateway scratch target was redirected.'
            }
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
        $ownedInstall = Get-PlainPath $installRoot
        if ($ownedInstall -ne (Join-Path $tmp 'cc-l31-install') -or
            (Test-Path -LiteralPath (Join-Path $ownedInstall 'update-control/owner.json'))) {
            throw 'An unexpected install owner prevents fixture cleanup.'
        }
        Remove-Item -LiteralPath $ownedInstall -Recurse -Force
        [ordered]@{
            scratchRemoved = !(Test-Path -LiteralPath $scratch)
            privateCodeRemoved = !(Test-Path -LiteralPath $code)
            installationRemoved = !(Test-Path -LiteralPath $ownedInstall)
        } | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $report 'cleanup.json') -Encoding utf8NoBOM
    }
}
exit $exitCode
