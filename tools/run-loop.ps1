<# Run by the scheduled task that autostart.ps1 adds. Exit code 75 means the factory was updated: start again on the new code. #>
param([Parameter(Mandatory = $true)][string]$FactoryHome, [string]$Node = 'node')
$found = Get-Command node -ErrorAction SilentlyContinue
if ($found) { $Node = $found.Source }
Set-Location $FactoryHome
$tick = Join-Path $PSScriptRoot 'tick.mjs'
do {
  & $Node $tick --loop --home $FactoryHome --log
  $code = $LASTEXITCODE
} while ($code -eq 75)
exit $code
