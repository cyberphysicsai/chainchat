[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Install', 'Verify', 'Cleanup')][string]$Mode,
    [Parameter(Mandatory)][string]$Binary,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{32}$')][string]$RunNonce
)

$ErrorActionPreference = 'Stop'
$prefix = "ChainChat.CodexCatalog.$RunNonce"
$owner = "ChainChat hosted Codex catalog $RunNonce"
$directions = @('Inbound', 'Outbound')
$activeRuleFacts = $null
$enforcementClasses = @(
    'Invalid', 'Full', 'FirewallOffInProfile', 'CategoryOff', 'DisabledObject', 'InactiveProfile',
    'LocalAddressResolutionEmpty', 'RemoteAddressResolutionEmpty', 'LocalPortResolutionEmpty',
    'RemotePortResolutionEmpty', 'InterfaceResolutionEmpty', 'ApplicationResolutionEmpty',
    'RemoteMachineEmpty', 'RemoteUserEmpty', 'LocalGlobalOpenPortsDisallowed',
    'LocalAuthorizedApplicationsDisallowed', 'LocalFirewallRulesDisallowed', 'LocalConsecRulesDisallowed',
    'NotTargetPlatform', 'OptimizedOut', 'LocalUserEmpty', 'TransportMachinesEmpty', 'TunnelMachinesEmpty',
    'TupleResolutionEmpty'
)

function Assert-ScratchProgram {
    if ($Binary -notmatch '^[A-Z]:\\' -or $Binary -match '[*?%]') { throw 'path-shape' }
    $root = Get-Item -LiteralPath $env:RUNNER_TEMP
    $program = Get-Item -LiteralPath $Binary
    $runtime = $program.Directory
    $scratch = $runtime.Parent
    if ($program.PSIsContainer -or $program.Name -ine 'codex.exe' -or $program.FullName -ine $Binary -or
        $runtime.Name -ine 'runtime' -or $scratch.Name -notmatch '^cc-l43-codex-offline-[a-z0-9_]+$' -or
        $scratch.Parent.FullName -ine $root.FullName) { throw 'path-custody' }
    foreach ($item in @($root, $scratch, $runtime, $program)) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'path-reparse' }
    }
    $scratch.FullName
}

function Assert-ActiveProfiles {
    if ((Get-Service -Name BFE).Status -ne 'Running' -or
        (Get-Service -Name MpsSvc).Status -ne 'Running') { throw 'services' }
    $profiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore)
    if ($profiles.Count -ne 3 -or
        (($profiles.Name | Sort-Object) -join ',') -ne 'Domain,Private,Public') { throw 'profiles' }
    foreach ($profile in $profiles) {
        if ([string]$profile.Enabled -ne 'True' -or
            [string]$profile.AllowLocalFirewallRules -notin @('True', 'NotConfigured') -or
            @($profile.DisabledInterfaceAliases | Where-Object { $_ -and $_ -ne 'NotConfigured' }).Count) {
            throw 'profile-policy'
        }
    }
}

function Find-ExactRules([string]$Store, [string]$Name) {
    if ($Store -eq 'ActiveStore') {
        Get-NetFirewallRule -PolicyStore ActiveStore -TracePolicyStore |
            Where-Object { $_.Name -ceq $Name }
    } else {
        Get-NetFirewallRule -PolicyStore PersistentStore | Where-Object { $_.Name -ceq $Name }
    }
}

function Assert-OwnedRule($Rule, [string]$Direction) {
    $application = @($Rule | Get-NetFirewallApplicationFilter)
    if ($Rule.Name -cne "$prefix.$Direction" -or $Rule.Description -cne $owner -or
        [string]$Rule.Direction -ne $Direction -or [string]$Rule.Action -ne 'Block' -or
        $application.Count -ne 1 -or $application[0].Program -ine $Binary) {
        throw 'rule-custody'
    }
}

function Get-EnumClass($Value, [string[]]$Allowed) {
    $text = [string]$Value
    if (-not $text) { return 'Missing' }
    foreach ($item in $Allowed) {
        if ($text -ieq $item) { return $item }
    }
    return 'Unrecognized'
}

function Get-ActiveRuleFacts($Rule, [string]$Direction) {
    $source = [string]$Rule.PolicyStoreSourceType
    $enabled = [string]$Rule.Enabled
    $profile = [string]$Rule.Profile
    $health = [string]$Rule.PrimaryStatus
    $edge = [string]$Rule.EdgeTraversalPolicy
    $formatted = @($Rule.EnforcementStatus | Where-Object { $null -ne $_ })
    $formattedClass = if ($formatted.Count -gt 1) { 'Multiple' } else {
        Get-EnumClass ($formatted -join ',') $enforcementClasses
    }
    # The stock PowerShell property formats the documented UInt16[] field for display.
    $raw = @()
    if ($Rule -is [Microsoft.Management.Infrastructure.CimInstance]) {
        $raw = @($Rule.PSBase.CimInstanceProperties['EnforcementStatus'].Value | Where-Object { $null -ne $_ })
    }
    $rawCodes = @($raw | Select-Object -First 24 | ForEach-Object {
        if ($_ -is [uint16] -and $_ -lt $enforcementClasses.Count) { [int]$_ } else { -1 }
    })
    # ActiveStore can report both Full (1) and a profile without an active connection (5).
    # The all-profile and unrestricted interface checks below must also pass.
    $enforced = $raw.Count -le 24 -and ($rawCodes -contains 1) -and
        (@($rawCodes | Where-Object { $_ -notin @(1, 5) }).Count -eq 0)
    [ordered]@{
        direction = $Direction
        policySource = @{ matched = $source -eq 'Local'; enumClass = Get-EnumClass $source @('None', 'Local', 'GroupPolicy', 'Dynamic', 'Generated', 'Hardcoded') }
        enabled = @{ matched = $enabled -eq 'True'; enumClass = Get-EnumClass $enabled @('True', 'False') }
        profile = @{ matched = $profile -eq 'Any'; enumClass = Get-EnumClass $profile @('Any', 'Domain', 'Private', 'Public', 'Domain, Private', 'Domain, Public', 'Private, Public', 'Domain, Private, Public') }
        primaryStatus = @{ matched = $health -eq 'OK'; enumClass = Get-EnumClass $health @('Unknown', 'OK', 'Inactive', 'Degraded', 'Error') }
        edgeTraversal = @{ matched = $edge -eq 'Block'; enumClass = Get-EnumClass $edge @('Block', 'Allow', 'DeferToUser', 'DeferToApp') }
        enforcement = @{ matched = $enforced; enumClass = $formattedClass }
        cimEnforcementCodes = $rawCodes
        cimEnforcementCapped = $raw.Count -gt 24
    }
}

function Assert-ActiveRule([string]$Direction) {
    $matches = @(Find-ExactRules 'ActiveStore' "$prefix.$Direction")
    if ($matches.Count -ne 1) { throw 'active-count' }
    $rule = $matches[0]
    Assert-OwnedRule $rule $Direction
    $facts = Get-ActiveRuleFacts $rule $Direction
    if (-not ($facts.policySource.matched -and $facts.enabled.matched -and $facts.profile.matched -and
              $facts.primaryStatus.matched -and $facts.edgeTraversal.matched -and $facts.enforcement.matched)) {
        $script:activeRuleFacts = $facts
        throw 'active-enforcement'
    }
    $address = @($rule | Get-NetFirewallAddressFilter)
    $port = @($rule | Get-NetFirewallPortFilter)
    $adapter = @($rule | Get-NetFirewallInterfaceFilter)
    $adapterType = @($rule | Get-NetFirewallInterfaceTypeFilter)
    $service = @($rule | Get-NetFirewallServiceFilter)
    $security = @($rule | Get-NetFirewallSecurityFilter)
    $application = @($rule | Get-NetFirewallApplicationFilter)
    if ($address.Count -ne 1 -or ($address[0].LocalAddress -join ',') -ne 'Any' -or
        ($address[0].RemoteAddress -join ',') -ne 'Any' -or
        $port.Count -ne 1 -or [string]$port[0].Protocol -ne 'Any' -or
        ($port[0].LocalPort -join ',') -ne 'Any' -or ($port[0].RemotePort -join ',') -ne 'Any' -or
        $adapter.Count -ne 1 -or ($adapter[0].InterfaceAlias -join ',') -ne 'Any' -or
        $adapterType.Count -ne 1 -or [string]$adapterType[0].InterfaceType -ne 'Any' -or
        $service.Count -ne 1 -or [string]$service[0].Service -ne 'Any' -or
        $security.Count -ne 1 -or [string]$security[0].Authentication -ne 'NotRequired' -or
        ($security[0].LocalUser -join ',') -ne 'Any' -or ($security[0].RemoteUser -join ',') -ne 'Any' -or
        ($security[0].RemoteMachine -join ',') -ne 'Any' -or
        $application.Count -ne 1 -or [string]$application[0].Package -ne 'Any') { throw 'active-filters' }
}

function Assert-NoAuthenticatedBypass {
    $bypass = @(Get-NetFirewallSecurityFilter -PolicyStore ActiveStore |
        Where-Object { [string]$_.OverrideBlockRules -eq 'True' } |
        Get-NetFirewallRule | Where-Object { [string]$_.Enabled -eq 'True' -and [string]$_.Action -eq 'Allow' })
    if ($bypass.Count) { throw 'authenticated-bypass' }
}

$stage = 'firewall-hosted-guard'
try {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or $env:GITHUB_ACTIONS -cne 'true' -or
        $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
        $env:GITHUB_REPOSITORY -cne 'cyberphysicsai/chainchat' -or
        $env:GITHUB_REF -cne 'refs/heads/codex-validation-native-l43-codex-offline-0172' -or
        $env:GITHUB_RUN_ID -notmatch '^\d+$') { throw 'host' }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $admin = [Security.Principal.WindowsPrincipal]::new($identity)
    if (-not $admin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'admin' }
    $stage = 'firewall-scratch-path'
    $scratch = Assert-ScratchProgram
    $admission = Join-Path $scratch "firewall-admission-$RunNonce"

    if ($Mode -eq 'Cleanup') {
        $stage = 'firewall-cleanup-admission'
        $admitted = Test-Path -LiteralPath $admission -PathType Leaf
        if ($admitted) {
            $item = Get-Item -LiteralPath $admission
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint -or $item.Length -ne 32 -or
                [IO.File]::ReadAllText($admission) -cne $RunNonce) { throw 'cleanup-admission' }
        }
        foreach ($direction in $directions) {
            $name = "$prefix.$direction"
            $stage = 'firewall-cleanup-persistent'
            $matches = @(Find-ExactRules 'PersistentStore' $name)
            if ($matches.Count -gt 1) { throw 'cleanup-ambiguous' }
            if ($matches.Count -eq 1) {
                $stage = 'firewall-cleanup-ownership'
                if (-not $admitted) { throw 'cleanup-missing-admission' }
                Assert-OwnedRule $matches[0] $direction
                $stage = 'firewall-cleanup-remove'
                Remove-NetFirewallRule -InputObject $matches[0] -Confirm:$false
            }
            $stage = 'firewall-cleanup-persistent-readback'
            if (@(Find-ExactRules 'PersistentStore' $name).Count) { throw 'cleanup-readback' }
            $stage = 'firewall-cleanup-active-readback'
            if (@(Find-ExactRules 'ActiveStore' $name).Count) { throw 'cleanup-readback' }
        }
    } else {
        $stage = 'firewall-active-profiles'
        Assert-ActiveProfiles
        $stage = 'firewall-allow-bypass'
        Assert-NoAuthenticatedBypass
        if ($Mode -eq 'Install') {
            foreach ($direction in $directions) {
                $name = "$prefix.$direction"
                $stage = 'firewall-install-persistent'
                if (@(Find-ExactRules 'PersistentStore' $name).Count) { throw 'install-collision' }
                $stage = 'firewall-install-active'
                if (@(Find-ExactRules 'ActiveStore' $name).Count) { throw 'install-collision' }
            }
            # Prove both exact names were absent before any rule creation can occur.
            $stage = 'firewall-install-admission'
            $marker = [IO.File]::Open($admission, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
            try {
                $bytes = [Text.Encoding]::ASCII.GetBytes($RunNonce)
                $marker.Write($bytes, 0, $bytes.Length)
                $marker.Flush($true)
            } finally {
                $marker.Dispose()
            }
            foreach ($direction in $directions) {
                $name = "$prefix.$direction"
                $rule = @{
                    Name = $name
                    DisplayName = $name
                    Description = $owner
                    PolicyStore = 'PersistentStore'
                    Direction = $direction
                    Action = 'Block'
                    Enabled = 'True'
                    Profile = 'Any'
                    Program = $Binary
                    Protocol = 'Any'
                    LocalAddress = 'Any'
                    RemoteAddress = 'Any'
                    InterfaceType = 'Any'
                }
                $stage = 'firewall-install-' + $direction.ToLowerInvariant()
                New-NetFirewallRule @rule | Out-Null
            }
        }
        $stage = 'firewall-active-rules'
        foreach ($direction in $directions) { Assert-ActiveRule $direction }
    }
    [Console]::Out.WriteLine('firewall-ok')
} catch {
    $failure = $_.Exception
    $kind = 'script'
    $cimStatus = -1
    if ($failure -is [System.Management.Automation.ParameterBindingException]) {
        $kind = 'parameter-binding'
    } elseif ($failure.GetType().Name -eq 'CimException') {
        $kind = 'cim'
        $cimStatus = [int]$failure.StatusCode
    } elseif ($failure -is [UnauthorizedAccessException]) {
        $kind = 'unauthorized'
    } elseif ($failure -is [IO.IOException]) {
        $kind = 'io'
    }
    $detail = 'unclassified'
    if ($failure.Message -cin @('path-shape', 'path-custody', 'path-reparse', 'services', 'profiles',
                               'profile-policy', 'rule-custody', 'active-count', 'active-enforcement',
                               'active-filters', 'authenticated-bypass', 'host', 'admin', 'cleanup-admission',
                               'cleanup-ambiguous', 'cleanup-missing-admission', 'cleanup-readback',
                               'install-collision')) {
        $detail = $failure.Message
    }
    $line = "$stage|${kind}|$($failure.HResult)|$cimStatus|$detail"
    if ($detail -ceq 'active-enforcement' -and $null -ne $activeRuleFacts) {
        $line += '|' + (ConvertTo-Json -InputObject $activeRuleFacts -Compress -Depth 4)
    }
    [Console]::Out.WriteLine($line)
    exit 1
}
