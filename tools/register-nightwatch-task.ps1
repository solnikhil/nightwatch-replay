<#
.SYNOPSIS
    Registers (or unregisters) the Nightwatch Replay overnight shift in Windows Task Scheduler.

.DESCRIPTION
    Creates a daily Windows Scheduled Task that launches `node dist/cli.js shift` unattended
    against a local target repository checkout with hard spend pacing and Omega durability.
    This script is intended for explicit operator approval and execution; it is not run automatically.

.EXAMPLE
    # Preview the scheduled task configuration without registering it:
    .\tools\register-nightwatch-task.ps1 -RepoPath ..\umami-reference -StateDir .\.nightwatch-overnight -Duration 6h -BudgetUsd 3 -DryRun

.EXAMPLE
    # Register the daily 01:00 overnight shift:
    .\tools\register-nightwatch-task.ps1 -RepoPath ..\umami-reference -StateDir .\.nightwatch-overnight -Duration 6h -BudgetUsd 3 -StartTime 01:00

.EXAMPLE
    # Unregister the task:
    .\tools\register-nightwatch-task.ps1 -Unregister
#>
[CmdletBinding()]
param(
    [string]$TaskName = 'NightwatchReplayOvernightShift',
    [string]$NightwatchDir = '',
    [string]$RepoPath = '',
    [string]$StateDir = '',
    [string]$Duration = '6h',
    [double]$BudgetUsd = 8.0,
    [double]$PerSessionCapUsd = 0.35,
    [string]$StartTime = '01:00',
    [string]$Lanes = 'sonar,lane-a,lane-b',
    [string]$SonarProject = 'solnikhil_umami',
    [string]$SonarBranch = 'master',
    [string]$GitHubRepo = 'solnikhil/umami',
    [string]$GitHubBase = 'master',
    [string]$TirionModel = 'claude-haiku-4-5-20251001',
    [string]$NodeExe = '',
    [switch]$AtLogOn,
    [switch]$DryRun,
    [switch]$Unregister
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($Unregister) {
    if ($DryRun) {
        Write-Host "[DryRun] Would unregister scheduled task '$TaskName'."
        exit 0
    }
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($null -eq $existing) {
        Write-Host "Scheduled task '$TaskName' is not registered."
        exit 0
    }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "Unregistered scheduled task '$TaskName'."
    exit 0
}

if ([string]::IsNullOrWhiteSpace($NightwatchDir)) {
    $scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
    $NightwatchDir = (Resolve-Path (Join-Path $scriptDir '..')).Path
}

$resolvedNightwatchDir = (Resolve-Path $NightwatchDir).Path
$cliPath = Join-Path $resolvedNightwatchDir 'dist\cli.js'

if ([string]::IsNullOrWhiteSpace($RepoPath)) {
    $RepoPath = Join-Path (Split-Path $resolvedNightwatchDir -Parent) 'umami-reference'
}
if ([string]::IsNullOrWhiteSpace($StateDir)) {
    $StateDir = Join-Path $resolvedNightwatchDir '.nightwatch-overnight'
}

if ([string]::IsNullOrWhiteSpace($NodeExe)) {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($null -eq $nodeCmd) {
        throw 'Could not locate node.exe on PATH. Pass -NodeExe explicitly.'
    }
    $NodeExe = $nodeCmd.Source
}

if ($BudgetUsd -le 0) {
    throw "BudgetUsd must be positive (got $BudgetUsd)."
}
if ($PerSessionCapUsd -le 0 -or $PerSessionCapUsd -gt $BudgetUsd) {
    throw "PerSessionCapUsd ($PerSessionCapUsd) must be > 0 and <= BudgetUsd ($BudgetUsd)."
}

if (-not $DryRun) {
    if (-not (Test-Path $cliPath)) {
        throw "Built CLI not found at '$cliPath'. Run 'npm run build' in '$resolvedNightwatchDir' first."
    }
    if (-not (Test-Path $RepoPath)) {
        throw "Target repository path not found: '$RepoPath'."
    }
}

$resolvedRepoPath = if (Test-Path $RepoPath) { (Resolve-Path $RepoPath).Path } else { $RepoPath }
$resolvedStateDir = [System.IO.Path]::GetFullPath($StateDir)

$cliArgs = @(
    "`"$cliPath`""
    'shift'
    '--repo', "`"$resolvedRepoPath`""
    '--state-dir', "`"$resolvedStateDir`""
    '--duration', $Duration
    '--budget-usd', ($BudgetUsd.ToString([System.Globalization.CultureInfo]::InvariantCulture))
    '--per-session-cap-usd', ($PerSessionCapUsd.ToString([System.Globalization.CultureInfo]::InvariantCulture))
    '--publish', 'github'
    '--lanes', $Lanes
    '--source', 'sonarcloud'
    '--sonar-project', $SonarProject
    '--sonar-branch', $SonarBranch
    '--github-repo', $GitHubRepo
    '--github-base', $GitHubBase
    '--tirion-model', $TirionModel
)
$argumentString = $cliArgs -join ' '

Write-Host "Task Name:   $TaskName"
Write-Host "Schedule:    Daily at $StartTime (duration $Duration)"
Write-Host "Budget Cap:  `$$BudgetUsd USD (per-session cap `$$PerSessionCapUsd USD)"
Write-Host "Executable:  $NodeExe"
Write-Host "Arguments:   $argumentString"
Write-Host "Working Dir: $resolvedNightwatchDir"
Write-Host "State Dir:   $resolvedStateDir"

if ($DryRun) {
    Write-Host "[DryRun] Task was NOT registered. Re-run without -DryRun after operator approval."
    exit 0
}

$action = New-ScheduledTaskAction -Execute $NodeExe -Argument $argumentString -WorkingDirectory $resolvedNightwatchDir
$triggers = @(New-ScheduledTaskTrigger -Daily -At $StartTime)
if ($AtLogOn) {
    $triggers += New-ScheduledTaskTrigger -AtLogOn
}
$settings = New-ScheduledTaskSettingsSet `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Hours 12) `
    -RestartCount 0

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $triggers `
    -Settings $settings `
    -Description 'Nightwatch Replay autonomous overnight repair shift with spend pacing and Omega durable checkpoints.' `
    -Force | Out-Null

Write-Host "Registered Windows Scheduled Task '$TaskName'."
