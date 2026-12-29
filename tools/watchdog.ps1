<#
.SYNOPSIS
  Factory watchdog: checks that an effort's orchestrator session is alive; restarts it once; else notifies the owner.
  It is also the usage-limit alarm clock: it holds the effort while the account is limited and resumes it after.

.DESCRIPTION
  Design: docs/design.md section 13.3. Run by a Windows scheduled task every 10 minutes, one task per effort.
  - Reads the orchestrator's name and id from the first lines of <EffortDir>\state.md:
        orchestrator_name: <name>
        orchestrator_id: <id>
  - Lists sessions with `claude agents --json --all` and finds the orchestrator by name or id.
  - Usage limit (D65-D67): every tick, tools/usage-limit.mjs surveys the effort: the tail of `claude logs <name>`
    for the orchestrator and every session not busy (a message like "You've hit your session limit - resets
    6:30am (UTC)"), and, with no message, the fallback (every working session idle with no activity for 20 min
    while the orchestrator is idle). Either records the machine-wide hold <FACTORY_HOME>\machine\usage-hold.json
    (one Windows notification when a new hold starts). While the hold is active: no restart, no restart counting,
    no "died again" alert. The first tick after resets_at + 2 min resumes the orchestrator with
    `claude --bg --resume <id>` (no flags, same id) and the usage-limit wake prompt (it runs its restart protocol,
    which resumes its stopped sessions), marks the effort woken (the hold file goes once every held effort woke)
    and notifies the owner. A wake that fails with the limit message again re-holds with the new reset time.
    With no reset time known, each tick re-checks the logs and, when the orchestrator is gone, probes with the
    same resume; the hold ends when the probe works or activity comes back.
  - Alive (status busy or idle): nothing to do.
  - Waiting inside a tool for a human (status waiting / state blocked): notify; it is unreachable.
  - Gone: restart it ONCE with `claude --bg --resume <id>` (no flags, so it keeps its id). If that fails, or the
    orchestrator has been restarted by the watchdog before and died again, notify the owner instead. A restart that
    fails with a usage-limit message holds instead (and does not count as the one restart).
  - Every resume (restart, wake, probe) passes the FULL session id (D69): state.md keeps the short id `claude --bg`
    printed, and tools/agents.mjs resolves it against the listing (by id prefix and name; not found or ambiguous =>
    nothing resumed, one notification), because a short id can open the interactive resume picker, which blocks
    the background session forever. After every resume the listing is read again: blocked (status waiting or
    state blocked) is a failure, notified once and never retried.
  Its own record is <EffortDir>\watchdog.json (restarts and notifications); its log is <EffortDir>\watchdog.log.
  To re-arm the one restart after the owner has dealt with a failure, delete watchdog.json.
  To drop a usage hold by hand: node C:\factory\tools\usage-limit.mjs hold clear
  The script never registers itself. Example registration (run by the owner, once per effort):

  # $effort   = 'C:\factory-home\efforts\my-app\phase-3'
  # $action   = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File C:\factory\tools\watchdog.ps1 -EffortDir $effort"
  # $trigger  = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 10) -RepetitionDuration (New-TimeSpan -Days 365)
  # $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable
  # Register-ScheduledTask -TaskName 'factory-watchdog-my-app-phase-3' -Action $action -Trigger $trigger -Settings $settings
  #
  # It must run as the owner, only when they are logged on (the default above), so that `claude` and `node` are on PATH
  # and the notification reaches their desktop. Remove it with: Unregister-ScheduledTask -TaskName '...' -Confirm:$false

.PARAMETER EffortDir
  The effort folder, e.g. C:\factory-home\efforts\my-app\phase-3.

.PARAMETER WaitSeconds
  How long to wait after a restart before checking it took. Default 60.

.PARAMETER FactoryHome
  FACTORY_HOME (for the usage hold file). Default: the FACTORY_HOME environment variable, else C:\factory-home.

.PARAMETER Now
  For checks only: the time (ISO) the usage-limit decisions use instead of the clock.
#>
param(
  [Parameter(Mandatory = $true)][string]$EffortDir,
  [int]$WaitSeconds = 60,
  [string]$FactoryHome = $env:FACTORY_HOME,
  [string]$Now = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$stateFile = Join-Path $EffortDir 'state.md'
$recordFile = Join-Path $EffortDir 'watchdog.json'
$logFile = Join-Path $EffortDir 'watchdog.log'
$agentsFile = Join-Path $EffortDir 'watchdog-agents.json'
$usageLimit = Join-Path $PSScriptRoot 'usage-limit.mjs'
$agentsTool = Join-Path $PSScriptRoot 'agents.mjs'

# Prompts carry no quotes (spike: quoting breaks prompts in PowerShell).
$restartPrompt = 'Watchdog restart: you were stopped. Run the restart protocol in your brief now, then carry on.'
# The wake prompt is self-contained (D66): an orchestrator launched before D66 runs on a brief rendered at its launch,
# without the interrupted-child step, so the prompt spells that step out. The quoted child message comes last.
$wakePrompt = 'Watchdog wake: a usage limit stopped every session of this effort and has reset now. Run the restart protocol in your brief now, with this addition. ' +
  "A child that is missing, stopped by the limit, gets the missing-session policy in your brief: claude --bg --resume with its FULL id and no flags, never the short id, its inbox rung after. Get the full id with node $agentsTool resolve and the child id and --name and the child name, and right after the resume run node $agentsTool check with the full id: blocked or gone goes to the owner, never retried. " +
  'A child that is listed idle in a working state, launching, planning, building or checking, not final and not holding, whose heartbeat file is older than 20 minutes was interrupted: ' +
  'send it this exact text, which is the rest of this prompt: You were interrupted. Re-read your status file and inbox, then carry on.'

function Write-WatchLog([string]$text) {
  $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $text
  Add-Content -Path $logFile -Value $line -Encoding UTF8
}

function Send-Notification([string]$title, [string]$text) {
  Write-WatchLog "NOTIFY: $title - $text"
  if ($env:FACTORY_WATCHDOG_NO_TOAST) { return }   # checks only: log the notification, show nothing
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

# Run a native command, capturing stdout and stderr as text (PowerShell 5.1 wraps stderr lines in ErrorRecords).
function Invoke-Native([string]$exe, [string[]]$argList) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $lines = & $exe @argList 2>&1
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prev
  }
  $text = (@($lines) | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" } }) -join "`n"
  return [pscustomobject]@{ code = $code; out = $text }
}

# tools/usage-limit.mjs with --home and --now; returns the parsed JSON (throws on failure).
function Invoke-UsageLimit([string[]]$argList) {
  $all = @($usageLimit) + $argList
  if ($FactoryHome) { $all += @('--home', $FactoryHome) }
  if ($Now) { $all += @('--now', $Now) }
  $r = Invoke-Native 'node' $all
  if ($r.code -ne 0) { throw "usage-limit.mjs $($argList -join ' ') failed (exit $($r.code)): $($r.out)" }
  return ($r.out | ConvertFrom-Json)
}

# An ISO string from a JSON value (PowerShell 7 turns ISO strings into DateTime; 5.1 keeps strings).
function ConvertTo-Iso($v) {
  if ($null -eq $v) { return $null }
  if ($v -is [DateTime]) { return $v.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }
  return "$v"
}

function Format-Local($iso) {
  if (-not $iso) { return 'unknown' }
  try { return ([DateTime]::Parse($iso, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)).ToLocalTime().ToString('ddd HH:mm') } catch { return $iso }
}

function Send-HoldNotice($held) {
  if ($null -eq $held -or -not $held.created) { return }
  $h = $held.hold
  $resets = ConvertTo-Iso $h.resets_at
  if ($resets) {
    $when = "The watchdog resumes the effort automatically after the reset ($(Format-Local $resets), plus 2 min)."
  } else {
    $when = 'Reset time unknown: the watchdog re-checks every tick and resumes the effort when a probe works.'
  }
  Send-Notification 'Factory: usage limit, sessions stopped' "$($h.kind) limit ($($h.source)). $when"
}

function Get-Listing {
  $raw = (& claude agents --json --all | Out-String)
  if ($LASTEXITCODE -ne 0) { throw "claude agents --json --all failed with exit code $LASTEXITCODE" }
  Set-Content -Path $agentsFile -Value $raw -Encoding UTF8
  return $raw
}

function Find-Orchestrator([string]$raw, [string]$name, [string]$id) {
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

function Get-Orchestrator([string]$name, [string]$id) {
  return Find-Orchestrator (Get-Listing) $name $id
}

function Test-Alive($agent) {
  if ($null -eq $agent) { return 'gone' }
  $status = "$($agent.status)".ToLower()
  $state = "$($agent.state)".ToLower()
  if ($status -eq 'waiting' -or $state -eq 'blocked') { return 'blocked' }
  if ($status -eq 'busy' -or $status -eq 'idle') { return 'alive' }
  return 'gone'
}

# The orchestrator's FULL session id from the saved listing (D69): `claude --bg --resume <short id>` can open the
# interactive resume picker inside the background session, which then blocks forever. tools/agents.mjs resolve
# fails closed (not found, ambiguous, no full id); returns @{ id; error }.
function Resolve-FullId([string]$name, [string]$id) {
  $argList = @($agentsTool, 'resolve', $id, '--agents-file', $agentsFile)
  if ($name) { $argList += @('--name', $name) }
  $r = Invoke-Native 'node' $argList
  if ($r.code -ne 0) { return [pscustomobject]@{ id = $null; error = "$($r.out)".Trim() } }
  try { $j = $r.out | ConvertFrom-Json } catch { return [pscustomobject]@{ id = $null; error = "unreadable resolve output: $($r.out)" } }
  return [pscustomobject]@{ id = "$($j.id)"; error = $null }
}

# Resume the orchestrator (no flags, same id) with a prompt; the output is checked for a usage-limit message, which
# holds (re-holds with -Replace: the new reset time replaces the passed one). Returns { code, out, limit, held }.
function Resume-Orchestrator([string]$id, [string]$prompt, [string]$source, [switch]$Replace) {
  $r = Invoke-Native 'claude' @('--bg', '--resume', $id, $prompt)
  $tmp = Join-Path $EffortDir 'watchdog-resume.txt'
  Set-Content -Path $tmp -Value $r.out -Encoding UTF8
  $argList = @('parse', '--file', $tmp, '--hold-effort', $EffortDir, '--source', $source)
  if ($Replace) { $argList += '--replace' }
  $p = $null
  try { $p = Invoke-UsageLimit $argList } catch { Write-WatchLog "parse failed: $($_.Exception.Message)" }
  Remove-Item -Path $tmp -Force -ErrorAction SilentlyContinue
  $limit = $null; $held = $null
  if ($null -ne $p) { $limit = $p.limit; $held = $p.held }
  return [pscustomobject]@{ code = $r.code; out = $r.out; limit = $limit; held = $held }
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

# --- usage-limit hold (D65-D67) ---
$hs = $null
try { $hs = Invoke-UsageLimit @('hold', 'show', '--effort', $EffortDir) } catch { Write-WatchLog "hold check failed: $($_.Exception.Message)" }
$surveyArgs = @('survey', '--effort-dir', $EffortDir, '--orchestrator', $name, '--orchestrator-id', $id, '--agents-file', $agentsFile)

if ($null -ne $hs -and $null -ne $hs.hold -and $hs.held_effort) {
  # This effort is held and not woken yet.
  $resets = ConvertTo-Iso $hs.hold.resets_at
  $probe = $false
  if (-not $resets) {
    # Reset time unknown: look again for a message with a time; probe when the orchestrator is gone.
    try {
      $s = Invoke-UsageLimit ($surveyArgs + @('--hold-on-limit', '--upgrade-only'))
      if ($null -ne $s.held) { Write-WatchLog "hold: reset time found in $($s.limit.session)'s log: $(ConvertTo-Iso $s.held.hold.resets_at)"; exit 0 }
      if ($health -ne 'gone' -and -not $s.stalled) {
        Invoke-UsageLimit @('hold', 'woken', '--effort', $EffortDir, '--lifted') | Out-Null
        Write-WatchLog 'hold: activity is back (no longer stalled); effort marked woken'
        Send-Notification 'Factory: usage hold ended' "Effort $(Split-Path $EffortDir -Leaf): sessions are active again; the watchdog stopped holding it."
        exit 0
      }
    } catch { Write-WatchLog "survey failed: $($_.Exception.Message)" }
    if ($health -ne 'gone') { Write-WatchLog 'hold: reset time unknown, orchestrator listed and effort still stalled; waiting'; exit 0 }
    $probe = $true
  } elseif (-not $hs.wake_due) {
    Write-WatchLog "hold: usage limit until $resets; wake after +2 min. Nothing else done."
    exit 0
  }
  # Wake (or probe).
  if ($health -ne 'gone') {
    Invoke-UsageLimit @('hold', 'woken', '--effort', $EffortDir) | Out-Null
    Write-WatchLog "wake: orchestrator is already $health (resumed by hand?); effort marked woken, nothing resumed"
    Send-Notification 'Factory: usage limit reset' "Orchestrator $name is already $health; the watchdog resumed nothing. Check it: claude attach $name"
    exit 0
  }
  $what = 'wake'; if ($probe) { $what = 'probe' }
  $full = Resolve-FullId $name $id
  if (-not $full.id) {
    # Nothing resumed; the effort stays held and the next tick tries the lookup again (one notification).
    Write-WatchLog "${what}: no full session id for $name ($id): $($full.error); nothing resumed"
    Send-NotificationOnce $record $id 'resolve-failed' "Watchdog could not find the full session id of orchestrator $name ($id) in claude agents --json --all, so it resumed nothing: $($full.error)"
    exit 1
  }
  Write-WatchLog "${what}: resuming $name ($($full.id)) with claude --bg --resume and the usage-limit wake prompt"
  $res = Resume-Orchestrator $full.id $wakePrompt $what -Replace
  Write-WatchLog "$what resume exit $($res.code) : $("$($res.out)".Trim())"
  if ($null -ne $res.limit) {
    Write-WatchLog "${what}: still limited ($($res.limit.raw)); hold now until $(ConvertTo-Iso $res.held.hold.resets_at)"
    exit 0
  }
  if ($res.code -ne 0) {
    Invoke-UsageLimit @('hold', 'woken', '--effort', $EffortDir) | Out-Null
    Send-NotificationOnce $record $id 'wake-failed' "Watchdog could not resume orchestrator $name ($id) after the usage limit: exit $($res.code). Restart it yourself."
    exit 1
  }
  if ($probe) { $w = Invoke-UsageLimit @('hold', 'woken', '--effort', $EffortDir, '--lifted') } else { $w = Invoke-UsageLimit @('hold', 'woken', '--effort', $EffortDir) }
  Write-WatchLog "${what}: orchestrator resumed; effort woken (hold cleared: $($w.cleared))"
  # Right after the resume (D69): blocked (waiting in a tool or the resume picker) or gone is a failure. Report it
  # once; never resume again from here (a blocked one is left to the owner; a gone one gets the normal path's one restart).
  Start-Sleep -Seconds $WaitSeconds
  try { $agent = Get-Orchestrator $name $id } catch { $agent = $null }
  $after = Test-Alive $agent
  Write-WatchLog "after ${what}: $after"
  if ($after -eq 'blocked') {
    Send-NotificationOnce $record $id 'blocked' "Orchestrator $name was resumed after the usage limit but is blocked, waiting in a tool or picker; it hears nobody. Not retried. Attach: claude attach $name"
    exit 1
  }
  if ($after -ne 'alive') {
    Send-NotificationOnce $record $id 'wake-failed' "Watchdog resumed orchestrator $name after the usage limit but it is $after. Check it: claude attach $name"
    exit 1
  }
  Send-Notification 'Factory: effort resumed after usage limit' "Orchestrator $name was resumed and runs its restart protocol. Watch: claude attach $name"
  exit 0
}

if ($null -ne $hs -and $hs.active -and $health -eq 'gone') {
  # A hold is active (another effort found it, or this one woke too early): every session is stopped. Join it.
  $j = Invoke-UsageLimit @('hold', 'set', '--effort', $EffortDir, '--source', 'watchdog')
  Write-WatchLog "hold active until $(ConvertTo-Iso $j.hold.resets_at); orchestrator gone: effort added to the hold, no restart"
  exit 0
}

# Detection, every tick: a limit message in a log tail, or (orchestrator listed, no message) a stalled effort.
$survey = $null
try {
  $sa = $surveyArgs + @('--hold-on-limit')
  if ($health -ne 'gone') { $sa += '--hold-on-stall' }
  $survey = Invoke-UsageLimit $sa
} catch { Write-WatchLog "survey failed: $($_.Exception.Message)" }
if ($null -ne $survey -and $null -ne $survey.held) {
  if ($null -ne $survey.limit) { Write-WatchLog "usage limit in $($survey.limit.session)'s log: $($survey.limit.raw); hold until $(ConvertTo-Iso $survey.held.hold.resets_at)" }
  else { Write-WatchLog 'no limit message, but every working session is idle with stale activity: hold with unknown reset time' }
  Send-HoldNotice $survey.held
  exit 0
}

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

$full = Resolve-FullId $name $id
if (-not $full.id) {
  Write-WatchLog "no full session id for $name ($id): $($full.error); not restarting"
  Send-NotificationOnce $record $id 'resolve-failed' "Watchdog could not find the full session id of orchestrator $name ($id) in claude agents --json --all, so it did not restart it: $($full.error)"
  exit 1
}
Write-WatchLog "restarting $name ($($full.id)) with claude --bg --resume"
$record.restarts = @($record.restarts) + [pscustomobject]@{ id = $id; name = $name; at = (Get-Date).ToUniversalTime().ToString('o') }
Save-Record $record
$res = Resume-Orchestrator $full.id $restartPrompt 'restart'
$code = $res.code
Write-WatchLog "resume exit $code : $("$($res.out)".Trim())"
if ($null -ne $res.limit) {
  # Stopped by a usage limit: a hold, not the one restart.
  $record.restarts = @($record.restarts | Where-Object { $_.id -ne $id })
  Save-Record $record
  Write-WatchLog "restart hit the usage limit ($($res.limit.raw)); hold until $(ConvertTo-Iso $res.held.hold.resets_at); restart not counted"
  Send-HoldNotice $res.held
  exit 0
}
if ($code -ne 0) {
  Send-NotificationOnce $record $id 'restart-failed' "Watchdog could not restart orchestrator $name ($id): exit $code. Restart it yourself."
  exit 1
}

Start-Sleep -Seconds $WaitSeconds
try { $agent = Get-Orchestrator $name $id } catch { $agent = $null }
$health = Test-Alive $agent
Write-WatchLog "after restart: $health"
if ($health -eq 'blocked') {
  # D69: the same key as the main path's blocked notice, so the owner gets one notification, and no further resume.
  Send-NotificationOnce $record $id 'blocked' "Watchdog restarted orchestrator $name ($id) but it is blocked, waiting in a tool or picker; it hears nobody. Not retried. Attach: claude attach $name"
  exit 1
}
if ($health -ne 'alive') {
  Send-NotificationOnce $record $id 'restart-failed' "Watchdog restarted orchestrator $name ($id) but it is $health. Check it: claude attach $name"
  exit 1
}
exit 0
