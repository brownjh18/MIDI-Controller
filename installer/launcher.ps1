# Starts the newest installed MIDI Bridge build.
#
# The bridge can live in two places:
#   * %LOCALAPPDATA%\MidiBridge  (preferred: always writable)
#   * %ProgramFiles%\MidiBridge  (classic install; may be locked by Windows)
#
# This launcher picks whichever MidiBridge.exe was built most recently, so an
# update that could only be written to LOCALAPPDATA still wins over an older,
# locked copy in Program Files.
#
# If a running bridge is an older build than the newest installed one, it is
# stopped and replaced. That makes the watchdog (see MIDI Bridge hidden.vbs)
# upgrade the bridge on its own after an update.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File launch_midibridge.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File launch_midibridge.ps1 -Restart
#
# -Restart always stops a running bridge first, then starts the newest build.

param([switch]$Restart)

$ErrorActionPreference = 'SilentlyContinue'

$candidates = @(
    (Join-Path $env:LOCALAPPDATA 'MidiBridge\MidiBridge.exe'),
    (Join-Path $env:ProgramFiles 'MidiBridge\MidiBridge.exe')
)
if (${env:ProgramFiles(x86)}) {
    $candidates += (Join-Path ${env:ProgramFiles(x86)} 'MidiBridge\MidiBridge.exe')
}

$installed = @()
foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) {
        $installed += Get-Item -LiteralPath $candidate
    }
}

if ($installed.Count -eq 0) {
    Write-Error 'MidiBridge.exe was not found in any known install location.'
    exit 1
}

$newest = $installed | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$running = @(Get-Process -Name MidiBridge -ErrorAction SilentlyContinue)

$needsRestart = $Restart
if (-not $needsRestart -and $running.Count -gt 0) {
    # Restart when every running copy is an older build than the newest file.
    $current = @($running | Where-Object {
        $_.Path -and ($_.Path -ieq $newest.FullName)
    })
    if ($current.Count -eq 0) { $needsRestart = $true }
}

if ($needsRestart -and $running.Count -gt 0) {
    $running | Stop-Process -Force
    for ($i = 0; $i -lt 20; $i++) {
        if (-not (Get-Process -Name MidiBridge -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 500
    }
}

# Never run two copies: the second one fails to bind its ports.
if (Get-Process -Name MidiBridge -ErrorAction SilentlyContinue) {
    exit 0
}

Start-Process -FilePath $newest.FullName `
    -WorkingDirectory $newest.DirectoryName `
    -WindowStyle Minimized
exit 0
