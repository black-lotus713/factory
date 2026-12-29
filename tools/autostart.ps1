<#
  The Windows half of autostart.mjs, which runs it: node C:\factory\tools\autostart.mjs install | status | remove (D84).
  It adds one scheduled task for your own Windows account. No admin rights and no stored password. Every 5 minutes, while you are
  signed in, Windows starts the loop if it isn't running. It can't run before you sign in: the sync app, git, and claude
  all use your sign-in.
#>
param(
  [Parameter(Position = 0)][ValidateSet('install', 'remove', 'status')][string]$Action = 'status',
  [Parameter(Mandatory = $true)][string]$FactoryHome,
  [Parameter(Mandatory = $true)][string]$Node
)
$ErrorActionPreference = 'Stop'
$name = 'Factory loop'
$FactoryHome = [IO.Path]::GetFullPath($FactoryHome).TrimEnd('\')
$log = Join-Path $FactoryHome 'machine\tick.log'
$task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue

if ($Action -eq 'install') {
  $runner = Join-Path $PSScriptRoot 'run-loop.ps1'
  $arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -FactoryHome "{1}" -Node "{2}"' -f $runner, $FactoryHome, $Node
  $run = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments
  $when = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
  $who = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  $how = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $name -Action $run -Trigger $when -Principal $who -Settings $how -Force | Out-Null
  Start-ScheduledTask -TaskName $name
  Write-Output "Installed the '$name' task for $($who.UserId), and started it. Log: $log"
}
elseif ($Action -eq 'remove') {
  if (-not $task) { Write-Output "There is no '$name' task."; exit 0 }
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
  # Stop only the loop itself. Stopping the task could take down the claude sessions it started.
  $file = Join-Path $FactoryHome 'machine\loop.json'
  if (Test-Path $file) {
    $loop = Get-Content $file -Raw | ConvertFrom-Json
    $running = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$loop.pid)"
    if ($running -and $running.CommandLine -like '*tick.mjs*--loop*') { Stop-Process -Id $loop.pid -Force }
  }
  Write-Output "Stopped and removed the '$name' task."
}
else {
  if (-not $task) { Write-Output "Not installed: there is no '$name' task."; exit 1 }
  Write-Output "Task: $($task.State)"
  if (Test-Path $log) { Write-Output "Last lines of ${log}:"; Get-Content $log -Tail 5 }
  else { Write-Output "No log yet at $log" }
}
