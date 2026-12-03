$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'

# This watcher never emits a process ID, source path or command line.
$source = 'ChainChat.Hosted.Codex.ProcessStarts'
$session = [uint32][Diagnostics.Process]::GetCurrentProcess().SessionId
$query = "SELECT ProcessID, ParentProcessID, ProcessName FROM Win32_ProcessStartTrace WHERE SessionID = $session"
$known = @{
    'node.exe' = 'node'; 'codex.exe' = 'codex'; 'conhost.exe' = 'conhost'; 'openconsole.exe' = 'openconsole'
    'cmd.exe' = 'cmd'; 'where.exe' = 'where'; 'whoami.exe' = 'whoami'; 'reg.exe' = 'reg'
    'powershell.exe' = 'windows-powershell'; 'pwsh.exe' = 'powershell-core'; 'git.exe' = 'git'
    'werfault.exe' = 'werfault'; 'werfaultsecure.exe' = 'werfault-secure'; 'wermgr.exe' = 'wermgr'
    'dllhost.exe' = 'dllhost'; 'rundll32.exe' = 'rundll32'; 'taskkill.exe' = 'taskkill'
    'vsjitdebugger.exe' = 'vsjitdebugger'; 'winpty-agent.exe' = 'winpty-agent'
}
$buffer = @{}
$duplicates = @{}
$dropped = 0
$registered = $false
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput())
$timer = [Diagnostics.Stopwatch]::StartNew()
try {
    Register-CimIndicationEvent -Namespace 'root/cimv2' -Query $query -SourceIdentifier $source -OperationTimeoutSec 5 |
        Out-Null
    $registered = $true
    [Console]::WriteLine('armed')
    $done = $reader.ReadLineAsync()
    $flushThrough = $null
    while ($timer.ElapsedMilliseconds -lt 120000) {
        if ($done.IsCompleted -and $null -eq $flushThrough) {
            $flushThrough = $timer.ElapsedMilliseconds + 1000
        }
        $notice = Wait-Event -SourceIdentifier $source -Timeout 1
        if ($null -ne $notice) {
            $started = $notice.SourceEventArgs.NewEvent
            $eventPid = [uint32]$started.ProcessID
            if ($buffer.ContainsKey($eventPid)) {
                $duplicates[$eventPid] = $true
            } elseif ($buffer.Count -lt 256) {
                $name = [string]$started.ProcessName
                $kind = if ($known.ContainsKey($name)) { $known[$name] } else { 'other' }
                $buffer[$eventPid] = @{ kind = $kind; parent = [uint32]$started.ParentProcessID }
            } else {
                $dropped++
            }
            Remove-Event -EventIdentifier $notice.EventIdentifier
        }
        if ($null -ne $flushThrough -and $timer.ElapsedMilliseconds -ge $flushThrough) { break }
    }
    if (-not $done.IsCompleted) { exit 2 }
    $line = $done.GetAwaiter().GetResult()
    if ($null -eq $line -or $line.Length -gt 400) { exit 2 }
    $scope = $line | ConvertFrom-Json
    $candidatePids = @($scope.pids)
    if ($candidatePids.Count -gt 16 -or @($candidatePids | Where-Object { $_ -isnot [long] -and $_ -isnot [int] }).Count) { exit 2 }
    $owned = @{}
    foreach ($value in $candidatePids) {
        if ($value -le 0 -or $value -gt [uint32]::MaxValue) { exit 2 }
        $owned[[uint32]$value] = $true
    }
    $unclassified = @{}
    foreach ($value in @($scope.unclassified)) {
        if (($value -isnot [long] -and $value -isnot [int]) -or $value -le 0 -or $value -gt [uint32]::MaxValue -or
            -not $owned.ContainsKey([uint32]$value)) { exit 2 }
        $unclassified[[uint32]$value] = $true
    }
    $kinds = @{}
    $clarified = @{}
    $matched = 0
    $parentInJob = 0
    $ambiguous = 0
    foreach ($observed in $owned.Keys) {
        if ($duplicates.ContainsKey($observed)) { $ambiguous++; continue }
        if (-not $buffer.ContainsKey($observed)) { continue }
        $notice = $buffer[$observed]
        $matched++
        if ($owned.ContainsKey($notice.parent)) { $parentInJob++ }
        $kinds[$notice.kind] = [int]$kinds[$notice.kind] + 1
        if ($unclassified.ContainsKey($observed)) {
            $ownerKind = 'outside-job'
            if ($owned.ContainsKey($notice.parent)) {
                $ownerKind = if ($buffer.ContainsKey($notice.parent) -and -not $duplicates.ContainsKey($notice.parent)) {
                    $buffer[$notice.parent].kind
                } else { 'unresolved-job-parent' }
            }
            $label = $notice.kind + '/' + $ownerKind
            $clarified[$label] = [int]$clarified[$label] + 1
        }
    }
    $result = @{ status = 'complete'; matched = $matched; missing = $owned.Count - $matched - $ambiguous
        ambiguous = $ambiguous; parentInJob = $parentInJob; bufferDrops = $dropped; basenameKinds = $kinds
        initiallyUnclassifiedKindsAndParents = $clarified }
    [Console]::WriteLine(($result | ConvertTo-Json -Depth 3 -Compress))
} catch {
    [Console]::WriteLine('failed')
    exit 2
} finally {
    if ($registered) {
        Unregister-Event -SourceIdentifier $source -ErrorAction SilentlyContinue
        Get-Event -SourceIdentifier $source -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue
    }
    $reader.Dispose()
}
