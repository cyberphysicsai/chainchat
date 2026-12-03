[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Release,
    [Parameter(Mandatory)][string]$JobMonitor,
    [Parameter(Mandatory)][string]$RuntimePins,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$RuntimePinsSha256,
    [Parameter(Mandatory)][ValidateSet('active', 'enforcement-unavailable', 'gpt-live-relay')][string]$Mode
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$pins = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'candidate-pins.json') -Raw | ConvertFrom-Json -AsHashtable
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
$parentFixture = Split-Path -Parent $PSScriptRoot
$scenario = Join-Path $parentFixture 'fixture.mjs'
$loopback = Join-Path $parentFixture 'loopback.mjs'
$relayProvider = Join-Path $parentFixture 'relay-provider.mjs'
Assert-FileDigest $scenario $pins.fixtureSha256
Assert-FileDigest $loopback $pins.guardSha256
Assert-FileDigest $relayProvider $pins.relayProviderSha256
Assert-FileDigest $monitor $pins.monitorSha256
Assert-FileDigest $node $runtime.files['node/node.exe']
Assert-FileDigest $python $runtime.files['python/python.exe']
Assert-FileDigest (Join-Path $current 'openclaw-fork.tgz') $runtime.files['openclaw-fork.tgz']

$name = 'cc-l31-' + [Guid]::NewGuid().ToString('N')
$folder = (New-Item -ItemType Directory -Path (Join-Path $tmp $name)).FullName
$report = (New-Item -ItemType Directory -Path (Join-Path $folder 'receipts')).FullName
$code = (New-Item -ItemType Directory -Path (Join-Path $folder 'fixture-code')).FullName
$scratchName = 'cc-talk-delegation-' + [Guid]::NewGuid().ToString('N')
$scratch = (New-Item -ItemType Directory -Path (Join-Path $folder $scratchName)).FullName
$fixture = Join-Path $code 'fixture.mjs'
Copy-Item -LiteralPath $scenario -Destination $fixture
Assert-FileDigest $fixture $pins.fixtureSha256
Copy-Item -LiteralPath $loopback -Destination (Join-Path $code 'loopback.mjs')
$copiedRuntimePins = Join-Path $code 'candidate-runtime.json'
Copy-Item -LiteralPath $runtimePinPath -Destination $copiedRuntimePins
Assert-FileDigest $copiedRuntimePins $RuntimePinsSha256
Assert-FileDigest (Join-Path $code 'loopback.mjs') $pins.guardSha256
Copy-Item -LiteralPath $relayProvider -Destination (Join-Path $code 'relay-provider.mjs')
Assert-FileDigest (Join-Path $code 'relay-provider.mjs') $pins.relayProviderSha256

if ($Mode -eq 'gpt-live-relay') {
    $openssl = Get-PlainPath 'C:\Program Files\Git\usr\bin\openssl.exe'
    $opensslConfig = Get-PlainPath 'C:\Program Files\Git\usr\ssl\openssl.cnf'
    $tls = (New-Item -ItemType Directory -Path (Join-Path $code 'tls')).FullName
    $ca = Join-Path $tls 'ca.pem'
    $caKey = Join-Path $tls 'ca-key.pem'
    $certificate = Join-Path $tls 'server.pem'
    $serverKey = Join-Path $tls 'server-key.pem'
    $request = Join-Path $tls 'server.csr'
    $extensions = Join-Path $tls 'server.extensions'
    @('basicConstraints=critical,CA:FALSE', 'subjectAltName=DNS:api.openai.com',
      'extendedKeyUsage=serverAuth') | Set-Content -LiteralPath $extensions -Encoding ascii
    & $openssl req -config $opensslConfig -new -x509 -newkey rsa:2048 -nodes -days 1 `
        -subj '/CN=ChainChat qualification only' -keyout $caKey -out $ca *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Cannot create the disposable test CA.' }
    & $openssl req -config $opensslConfig -new -newkey rsa:2048 -nodes -subj '/CN=api.openai.com' `
        -keyout $serverKey -out $request *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Cannot create the loopback provider key.' }
    & $openssl x509 -req -in $request -CA $ca -CAkey $caKey -set_serial 7 -days 1 `
        -extfile $extensions -out $certificate *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Cannot issue the loopback provider certificate.' }
    & $openssl verify -CAfile $ca -verify_hostname api.openai.com $certificate *> $null
    if ($LASTEXITCODE -ne 0) { throw 'Unexpected loopback provider certificate.' }
    Remove-Item -LiteralPath $caKey, $request, $extensions -Force
}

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
    scenarioSha256 = $pins.fixtureSha256
    runtimePinsSha256 = $RuntimePinsSha256
    installedCandidate = $pins.version
    poiMode = $Mode
} | ConvertTo-Json -Compress | Set-Content -LiteralPath $receipt -Encoding utf8NoBOM
if ($env:GITHUB_OUTPUT) {
    "l31_receipts=$report" | Out-File -LiteralPath $env:GITHUB_OUTPUT -Encoding utf8 -Append
}

$log = Join-Path $report 'talk-relay-delegation.log'
$job = Join-Path $report 'job.jsonl'
& $python -I -B $monitor --stage ('hosted-windows-' + $pins.source.Substring(0, 7) + '-poi-' + $Mode) `
    --cwd $scratch --env-file $envFile --log $log --start-mib 5632 --floor-mib 2304 `
    --job-cap-mib 3072 --baseline-seconds 6 --timeout-seconds 245 -- $node $fixture $current $scratch $Mode |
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
$marker = switch ($Mode) {
    'active' { '"exactInstalledTalkRelayDelegation":true' }
    'enforcement-unavailable' { '"exactInstalledPoiUnavailableRefused":true' }
    'gpt-live-relay' { '"exactInstalledGptLiveGatewayRelay":true' }
}
if ($terminal.state -eq 'completed' -and @(Select-String -LiteralPath $log -SimpleMatch $marker).Count -ne 1) {
    throw 'Installed PoI qualification did not record the unique pass marker for this case.'
}
exit $exitCode
