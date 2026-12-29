<#
.SYNOPSIS
  Registers (or removes) the factory watchdog as a scheduled task for one effort: every 10 minutes, as the
  current user, only while logged on. Run by the owner. See tools/watchdog.ps1 and docs/design.md section 13.3.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File C:\factory\tools\register-watchdog.ps1 -EffortDir C:\factory-home\efforts\my-app\phase-3
.EXAMPLE
  ... register-watchdog.ps1 -EffortDir <dir> -Remove
#>
param(
  [Parameter(Mandatory = $true)][string]$EffortDir,
  [switch]$Remove
)
$ErrorActionPreference = 'Stop'

$EffortDir = (Resolve-Path -LiteralPath $EffortDir).Path
$effort = Split-Path -Leaf $EffortDir
$repo = Split-Path -Leaf (Split-Path -Parent $EffortDir)
$name = "factory-watchdog-$repo-$effort"

if ($Remove) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
  Write-Output "removed: $name"
  return
}

if (-not (Test-Path -LiteralPath (Join-Path $EffortDir 'state.md'))) {
  throw "No state.md in $EffortDir - is this an effort folder?"
}

$watchdog = Join-Path $PSScriptRoot 'watchdog.ps1'
$arg = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$watchdog`" -EffortDir `"$EffortDir`""
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
$every = New-TimeSpan -Minutes 10
$for = New-TimeSpan -Days 365
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval $every -RepetitionDuration $for
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable

Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Output "registered: $name (every 10 minutes, as $env:USERNAME, while logged on)"

Start-ScheduledTask -TaskName $name
Start-Sleep -Seconds 20
$info = Get-ScheduledTaskInfo -TaskName $name
Write-Output "first run: $($info.LastRunTime)  result: $($info.LastTaskResult) (0 = ok, 267009 = still running)"
$log = Join-Path $EffortDir 'watchdog.log'
if (Test-Path -LiteralPath $log) {
  Write-Output "--- watchdog.log (last 10 lines)"
  Get-Content -LiteralPath $log -Tail 10
}
