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
$commonFixture = Join-Path (Split-Path -Parent $PSScriptRoot) 'talk-relay'
$pins = Get-Content -LiteralPath (Join-Path $commonFixture 'hosted/candidate-pins.json') -Raw | ConvertFrom-Json -AsHashtable
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -ne 'X64' -or
    $env:GITHUB_REPOSITORY -ne $pins.repository -or $env:GITHUB_RUN_ID -notmatch '^\d+$') {
    throw 'L31 qualification requires the intended disposable GitHub-hosted Windows runner.'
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
$browser = Get-PlainPath $Chrome
$playwright = Get-PlainPath $PlaywrightEntry
$checkout = (Get-PlainPath $env:GITHUB_WORKSPACE).TrimEnd('\')
if (!$browser.StartsWith($tmp + '\', [StringComparison]::OrdinalIgnoreCase) -or
    !$browser.EndsWith('\chromium-1248\chrome-win64\chrome.exe', [StringComparison]::OrdinalIgnoreCase) -or
    !$playwright.StartsWith($checkout + '\openclaw\', [StringComparison]::OrdinalIgnoreCase) -or
    !$playwright.EndsWith('\playwright-core\index.mjs', [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The browser and automation entry must come from the pinned hosted toolchain.'
}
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
if (!$current.StartsWith($tmp + '\', [StringComparison]::OrdinalIgnoreCase) -or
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
$scenario = Join-Path $PSScriptRoot 'fixture.mjs'
$loopback = Join-Path $commonFixture 'loopback.mjs'
$networkGate = Join-Path $PSScriptRoot 'network-gate.mjs'
$scenarioSha256 = '86f68b26aab931ca48c2554385d4c8fe910bc3b0986c96f755359a2f97c04b9a'
$networkGateSha256 = 'fed59ed06d6daabb0a35da1e666c1153b1bf1cc304fdbfb05f6d21d1422f6c9b'
Assert-FileDigest $scenario $scenarioSha256
Assert-FileDigest $loopback $pins.guardSha256
Assert-FileDigest $networkGate $networkGateSha256
Assert-FileDigest $monitor $pins.monitorSha256
Assert-FileDigest $node $runtime.files['node/node.exe']
Assert-FileDigest $python $runtime.files['python/python.exe']
Assert-FileDigest (Join-Path $current 'openclaw-fork.tgz') $runtime.files['openclaw-fork.tgz']

$name = 'cc-l31-xai-' + [Guid]::NewGuid().ToString('N')
$folder = (New-Item -ItemType Directory -Path (Join-Path $tmp $name)).FullName
$report = (New-Item -ItemType Directory -Path (Join-Path $folder 'receipts')).FullName
$code = (New-Item -ItemType Directory -Path (Join-Path $folder 'fixture-code')).FullName
$scratchName = 'cc-talk-delegation-' + [Guid]::NewGuid().ToString('N')
$scratch = (New-Item -ItemType Directory -Path (Join-Path $folder $scratchName)).FullName
$fixture = Join-Path $code 'fixture.mjs'
Copy-Item -LiteralPath $scenario -Destination $fixture
Assert-FileDigest $fixture $scenarioSha256
Copy-Item -LiteralPath $loopback -Destination (Join-Path $code 'loopback.mjs')
Copy-Item -LiteralPath $networkGate -Destination (Join-Path $code 'network-gate.mjs')
$copiedRuntimePins = Join-Path $code 'candidate-runtime.json'
Copy-Item -LiteralPath $runtimePinPath -Destination $copiedRuntimePins
Assert-FileDigest $copiedRuntimePins $RuntimePinsSha256
Assert-FileDigest (Join-Path $code 'loopback.mjs') $pins.guardSha256
Assert-FileDigest (Join-Path $code 'network-gate.mjs') $networkGateSha256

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
    scenarioSha256 = $scenarioSha256
    networkGateSha256 = $networkGateSha256
    runtimePinsSha256 = $RuntimePinsSha256
    installedCandidate = $pins.version
    scenario = 'browser-backend-only-xai-relay'
} | ConvertTo-Json -Compress | Set-Content -LiteralPath $receipt -Encoding utf8NoBOM
if ($env:GITHUB_OUTPUT) {
    "l31_xai_receipts=$report" | Out-File -LiteralPath $env:GITHUB_OUTPUT -Encoding utf8 -Append
}

$log = Join-Path $report 'xai-voice-relay.log'
$job = Join-Path $report 'job.jsonl'
& $python -I -B $monitor --stage 'hosted-windows-33c4a142-xai-voice-relay' `
    --cwd $scratch --env-file $envFile --log $log --start-mib 5632 --floor-mib 2304 `
    --job-cap-mib 3072 --baseline-seconds 6 --timeout-seconds 300 -- $node $fixture $current $scratch $playwright $browser |
    Tee-Object -FilePath $job
$exitCode = $LASTEXITCODE
if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 14 }
$terminal = Get-Content -LiteralPath $job -Tail 1 | ConvertFrom-Json
if ($terminal.state -ne 'insufficient-headroom' -and $terminal.remainingJobProcesses -ne 0) {
    throw 'The L31 Job did not confirm retirement of every owned process.'
}
foreach ($child in @($scratch, $code)) {
    $resolved = Get-PlainPath $child
    if ((Split-Path -Parent $resolved) -ne $folder -or
        (Split-Path -Leaf $resolved) -notin @($scratchName, 'fixture-code')) {
        throw 'The L31 scratch cleanup target was redirected.'
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
[ordered]@{ scratchRemoved = !(Test-Path -LiteralPath $scratch); privateCodeRemoved = !(Test-Path -LiteralPath $code) } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $report 'cleanup.json') -Encoding utf8NoBOM
$marker = '"exactInstalledXaiVoiceRelay":true'
if ($terminal.state -eq 'completed' -and @(Select-String -LiteralPath $log -SimpleMatch $marker).Count -ne 1) {
    throw 'Installed PoI qualification did not record the unique pass marker for this case.'
}
exit $exitCode
