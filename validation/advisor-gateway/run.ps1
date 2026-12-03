[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Release,
    [Parameter(Mandatory)][string]$JobMonitor,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$PinsSha256
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -ne 'X64' -or
    $env:GITHUB_REPOSITORY -ne 'cyberphysicsai/chainchat' -or $env:GITHUB_RUN_ID -notmatch '^\d+$') {
    throw 'Use a disposable GitHub-hosted Windows x64 validation job.'
}

function Get-PlainPath([string]$Name) {
    $item = Get-Item -LiteralPath $Name
    for ($ancestor = $item; $ancestor; $ancestor = $(if ($ancestor.PSIsContainer) { $ancestor.Parent } else { $ancestor.Directory })) {
        if ($ancestor.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw 'An Advisor validation path was redirected.'
        }
    }
    return $item.FullName
}

function Assert-Digest([string]$Name, [string]$Expected) {
    $approved = Get-PlainPath $Name
    if ((Get-FileHash -LiteralPath $approved -Algorithm SHA256).Hash -ne $Expected) {
        throw 'An Advisor validation input differs from its verified SHA-256.'
    }
}

$runnerTemp = (Get-PlainPath $env:RUNNER_TEMP).TrimEnd('\')
$active = Get-PlainPath $Release
$releases = Split-Path -Parent $active
$root = Split-Path -Parent $releases
$stage = Get-PlainPath (Join-Path $runnerTemp 'cc-advisor-16ad011-package')
if ($stage -ne (Join-Path $runnerTemp 'cc-advisor-16ad011-package') -or
    $active -ne (Join-Path $stage 'native/releases/2.0.3')) {
    throw 'Use the installed candidate from a fresh runner-owned root.'
}
$selected = Get-PlainPath (Join-Path $root 'current')
if ((Get-Content -LiteralPath $selected -Raw).Trim() -ne '2.0.3' -or
    (Test-Path -LiteralPath (Join-Path $root 'update-control/owner.json'))) {
    throw 'Use the selected canonical package after its verified no-launch installation.'
}

$node = Join-Path $active 'node/node.exe'
$python = Join-Path $active 'python/python.exe'
$monitor = Get-PlainPath $JobMonitor
$pins = Get-PlainPath (Join-Path $stage 'packaged-runtime-pins.json')
$fixture = Get-PlainPath (Join-Path $PSScriptRoot 'fixture.mjs')
foreach ($check in @(
    @{File = $node; SHA = 'f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb'},
    @{File = $python; SHA = 'd4e19e9a33268fb0ce575a24ab2d4b85972524f1933df008a6befc14dce19fbd'},
    @{File = $monitor; SHA = '453c9a6176ac802e3dd5b48c7b86a38734efa97f5d77cec7ef626a466b343fd4'},
    @{File = $pins; SHA = $PinsSha256},
    @{File = (Join-Path $PSScriptRoot 'labs-hot-config.mjs'); SHA = '8b7afadaa0697cf83a99f2236a5b6cee5d30430747d936e66f817bb30fec9dfa'}
)) {
    Assert-Digest $check.File $check.SHA
}
foreach ($file in @('provider.mjs', 'loopback.mjs')) {
    $null = Get-PlainPath (Join-Path $PSScriptRoot $file)
}

$folderName = 'cc-l70-' + [Guid]::NewGuid().ToString('N')
$folder = (New-Item -ItemType Directory -Path (Join-Path $runnerTemp $folderName)).FullName
$scratchName = 'cc-advisor-gateway-' + [Guid]::NewGuid().ToString('N')
$scratch = (New-Item -ItemType Directory -Path (Join-Path $folder $scratchName)).FullName
$report = (New-Item -ItemType Directory -Path (Join-Path $folder 'receipts')).FullName
$system = Get-PlainPath $env:SystemRoot
$isolated = @{
    SystemRoot = $system
    SystemDrive = [IO.Path]::GetPathRoot($system).TrimEnd('\')
    WINDIR = $system
    COMSPEC = (Join-Path $system 'System32/cmd.exe')
    PATH = ((Split-Path -Parent $node), (Join-Path $system 'System32'), $system) -join ';'
    NODE_DISABLE_COMPILE_CACHE = '1'
    CI = '1'
    NO_COLOR = '1'
}
foreach ($name in @('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR')) {
    $isolated[$name] = $scratch
}
$environment = Join-Path $folder 'environment.json'
$isolated | ConvertTo-Json | Set-Content -LiteralPath $environment -Encoding utf8NoBOM
if ($env:GITHUB_OUTPUT) {
    "l70_receipts=$report" | Out-File -LiteralPath $env:GITHUB_OUTPUT -Encoding utf8 -Append
}
$job = Join-Path $report 'job.jsonl'
$log = Join-Path $report 'advisor-gateway.log'
Copy-Item -LiteralPath $pins -Destination (Join-Path $report 'packaged-runtime-pins.json')
& $python -I -B $monitor --stage 'hosted-windows-16ad011-labs-hot-gateway' `
    --cwd $scratch --env-file $environment --log $log --start-mib 5120 --floor-mib 2304 --job-cap-mib 2560 `
    --baseline-seconds 6 --timeout-seconds 330 -- $node --max-old-space-size=364 $fixture $active $pins |
    Tee-Object -FilePath $job
$exitCode = $LASTEXITCODE
if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 18 }
$terminal = Get-Content -LiteralPath $job -Tail 1 | ConvertFrom-Json
if ($terminal.state -ne 'insufficient-headroom' -and $terminal.remainingJobProcesses -ne 0) {
    throw 'The Advisor Job did not prove retirement of every owned process.'
}
$resolved = Get-PlainPath $scratch
$parent = Get-PlainPath $folder
if ((Split-Path -Parent $resolved) -ne $parent -or (Split-Path -Leaf $resolved) -ne $scratchName -or
    (Split-Path -Parent $parent) -ne $runnerTemp -or (Split-Path -Leaf $parent) -ne $folderName) {
    throw 'Refusing cleanup outside Advisor fixture ownership.'
}
Remove-Item -LiteralPath $resolved -Recurse -Force
Remove-Item -LiteralPath $environment
$disposableInstall = Get-PlainPath $stage
if ($disposableInstall -ne (Join-Path $runnerTemp 'cc-advisor-16ad011-package')) {
    throw 'Refusing cleanup outside the disposable Advisor installation.'
}
Remove-Item -LiteralPath $disposableInstall -Recurse -Force
[ordered]@{ scratchRemoved = !(Test-Path -LiteralPath $resolved); disposableInstallRemoved = !(Test-Path -LiteralPath $disposableInstall) } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $report 'cleanup.json') -Encoding utf8NoBOM
if ($terminal.state -eq 'completed' -and
    @(Select-String -LiteralPath $log -SimpleMatch '"packagedLabsHotGatewayPass":true').Count -ne 1) {
    throw 'No full Labs Gateway acceptance receipt was recorded.'
}
exit $exitCode
