<#
.SYNOPSIS
  Factory watchdog: checks that an effort's orchestrator session is alive; restarts it once; else notifies Patrick.

.DESCRIPTION
  Design: docs/design.md section 13.3. Run by a Windows scheduled task every 10 minutes, one task per effort.
  - Reads the orchestrator's name and id from the first lines of <EffortDir>\state.md:
        orchestrator_name: <name>
        orchestrator_id: <id>
  - Lists sessions with `claude agents --json --all` and finds the orchestrator by name or id.
  - Alive (status busy or idle): nothing to do.
  - Waiting inside a tool for a human (status waiting / state blocked): notify; it is unreachable.
  - Gone: restart it ONCE with `claude --bg --resume <id>` (no flags, so it keeps its id). If that fails, or the
    orchestrator has been restarted by the watchdog before and died again, notify Patrick instead.
  Its own record is <EffortDir>\watchdog.json (restarts and notifications); its log is <EffortDir>\watchdog.log.
  To re-arm the one restart after Patrick has dealt with a failure, delete watchdog.json.
  The script never registers itself. Example registration (run by Patrick, once per effort):

  # $effort   = 'C:\factory-home\efforts\my-app\phase-3'
  # $action   = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File C:\factory\tools\watchdog.ps1 -EffortDir $effort"
  # $trigger  = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 10) -RepetitionDuration (New-TimeSpan -Days 365)
  # $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable
  # Register-ScheduledTask -TaskName 'factory-watchdog-my-app-phase-3' -Action $action -Trigger $trigger -Settings $settings
  #
  # It must run as Patrick, only when he is logged on (the default above), so that `claude` is on PATH and the
  # notification reaches his desktop. Remove it with: Unregister-ScheduledTask -TaskName '...' -Confirm:$false

.PARAMETER EffortDir
  The effort folder, e.g. C:\factory-home\efforts\my-app\phase-3.

.PARAMETER WaitSeconds
  How long to wait after a restart before checking it took. Default 60.
#>
param(
  [Parameter(Mandatory = $true)][string]$EffortDir,
  [int]$WaitSeconds = 60
)

$ErrorActionPreference = 'Stop'
$stateFile = Join-Path $EffortDir 'state.md'
$recordFile = Join-Path $EffortDir 'watchdog.json'
$logFile = Join-Path $EffortDir 'watchdog.log'

function Write-WatchLog([string]$text) {
  $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $text
  Add-Content -Path $logFile -Value $line -Encoding UTF8
}

function Send-Notification([string]$title, [string]$text) {
  Write-WatchLog "NOTIFY: $title - $text"
  $shown = $false
  try {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
    $nodes = $xml.GetElementsByTagName('text')
    $nodes.Item(0).AppendChild($xml.CreateTextNode($title)) | Out-Null
    $nodes.Item(1).AppendChild($xml.CreateTextNode($text)) | Out-Null
    $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
    $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
    $shown = $true
  } catch {
    Write-WatchLog "toast failed: $($_.Exception.Message)"
  }
  if (-not $shown) {
    $msgExe = Join-Path $env:SystemRoot 'System32\msg.exe'
    if (Test-Path $msgExe) {
      & $msgExe $env:USERNAME "$title - $text"
    }
  }
}

function Read-Record {
  if (Test-Path $recordFile) {
    $r = Get-Content $recordFile -Raw | ConvertFrom-Json
    if ($null -eq $r.restarts) { $r | Add-Member -NotePropertyName restarts -NotePropertyValue @() }
    if ($null -eq $r.notified) { $r | Add-Member -NotePropertyName notified -NotePropertyValue @() }
    return $r
  }
  return [pscustomobject]@{ restarts = @(); notified = @() }
}

function Save-Record($r) {
  $tmp = "$recordFile.tmp"
  ($r | ConvertTo-Json -Depth 5) | Set-Content -Path $tmp -Encoding UTF8
  Move-Item -Path $tmp -Destination $recordFile -Force
}

# Notify once per (id, reason), so a dead orchestrator doesn't ping every 10 minutes.
function Send-NotificationOnce($record, [string]$id, [string]$reason, [string]$text) {
  $key = "$id|$reason"
  if (@($record.notified) -contains $key) { Write-WatchLog "already notified: $key"; return }
  Send-Notification "Factory: orchestrator needs you" $text
  $record.notified = @($record.notified) + $key
  Save-Record $record
}

function Get-Orchestrator([string]$name, [string]$id) {
  $raw = (& claude agents --json --all | Out-String)
  if ($LASTEXITCODE -ne 0) { throw "claude agents --json --all failed with exit code $LASTEXITCODE" }
  $parsed = $raw | ConvertFrom-Json
  $list = @()
  if ($parsed -is [System.Array]) { $list = $parsed }
  elseif ($null -ne $parsed.agents) { $list = @($parsed.agents) }
  elseif ($null -ne $parsed.sessions) { $list = @($parsed.sessions) }
  else { $list = @($parsed) }
  $found = $null
  foreach ($a in $list) {
    $aid = @($a.id, $a.sessionId, $a.session_id) | Where-Object { $_ } | Select-Object -First 1
    $aname = @($a.name, $a.sessionName) | Where-Object { $_ } | Select-Object -First 1
    $idMatch = $id -and $aid -and ("$aid".StartsWith($id) -or $id.StartsWith("$aid"))
    if ($idMatch -or ($name -and $aname -eq $name)) {
      $found = $a
      if ($idMatch) { break }   # prefer the id match over an older session with the same name
    }
  }
  return $found
}

function Test-Alive($agent) {
  if ($null -eq $agent) { return 'gone' }
  $status = "$($agent.status)".ToLower()
  $state = "$($agent.state)".ToLower()
  if ($status -eq 'waiting' -or $state -eq 'blocked') { return 'blocked' }
  if ($status -eq 'busy' -or $status -eq 'idle') { return 'alive' }
  return 'gone'
}

# --- main ---
if (-not (Test-Path $stateFile)) {
  Send-Notification 'Factory watchdog' "No state.md in $EffortDir; cannot check the orchestrator."
  exit 1
}
$head = Get-Content $stateFile -TotalCount 20
$name = ($head | Where-Object { $_ -match '^\s*orchestrator_name:\s*(\S+)' } | Select-Object -First 1) -replace '^\s*orchestrator_name:\s*', ''
$id = ($head | Where-Object { $_ -match '^\s*orchestrator_id:\s*(\S+)' } | Select-Object -First 1) -replace '^\s*orchestrator_id:\s*', ''
$name = "$name".Trim(); $id = "$id".Trim()
if (-not $id) {
  Send-Notification 'Factory watchdog' "state.md in $EffortDir has no orchestrator_id line; cannot check or restart."
  exit 1
}

$record = Read-Record
try {
  $agent = Get-Orchestrator $name $id
} catch {
  Write-WatchLog "listing failed: $($_.Exception.Message)"
  Send-NotificationOnce $record $id 'listing' "Watchdog could not list sessions: $($_.Exception.Message)"
  exit 1
}
$health = Test-Alive $agent
Write-WatchLog "orchestrator $name ($id): $health"

if ($health -eq 'alive') { exit 0 }

if ($health -eq 'blocked') {
  Send-NotificationOnce $record $id 'blocked' "Orchestrator $name is waiting inside a tool for a human and hears no messages. Attach: claude attach $name"
  exit 0
}

# Gone. Restart once; never twice for the same id.
$already = @($record.restarts | Where-Object { $_.id -eq $id })
if ($already.Count -gt 0) {
  Send-NotificationOnce $record $id 'died-again' "Orchestrator $name ($id) stopped again after a watchdog restart. Not restarting. Check the effort and restart it yourself."
  exit 0
}

Write-WatchLog "restarting $name ($id) with claude --bg --resume"
$record.restarts = @($record.restarts) + [pscustomobject]@{ id = $id; name = $name; at = (Get-Date).ToUniversalTime().ToString('o') }
Save-Record $record
$out = (& claude --bg --resume $id 'Watchdog restart: you were stopped. Run the restart protocol in your brief now, then carry on.' | Out-String)
$code = $LASTEXITCODE
Write-WatchLog "resume exit $code : $($out.Trim())"
if ($code -ne 0) {
  Send-NotificationOnce $record $id 'restart-failed' "Watchdog could not restart orchestrator $name ($id): exit $code. Restart it yourself."
  exit 1
}

Start-Sleep -Seconds $WaitSeconds
try { $agent = Get-Orchestrator $name $id } catch { $agent = $null }
$health = Test-Alive $agent
Write-WatchLog "after restart: $health"
if ($health -ne 'alive') {
  Send-NotificationOnce $record $id 'restart-failed' "Watchdog restarted orchestrator $name ($id) but it is $health. Check it: claude attach $name"
  exit 1
}
exit 0
