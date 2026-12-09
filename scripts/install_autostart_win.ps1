$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$PythonExe = Join-Path $RootDir "backend\.venv\Scripts\python.exe"
$Port = "8000"

$EnvFile = Join-Path $RootDir ".env"
if (Test-Path $EnvFile) {
    Get-Content $EnvFile | ForEach-Object {
        if ($_ -match '^PORT=(.+)$') { $Port = $Matches[1].Trim() }
    }
}

if (-not (Test-Path $PythonExe)) {
    Write-Host "Creating backend\.venv..."
    python -m venv (Join-Path $RootDir "backend\.venv")
    & (Join-Path $RootDir "backend\.venv\Scripts\pip.exe") install --upgrade -r (Join-Path $RootDir "backend\requirements.txt")
}

$TaskName = "BinMusicPWAServer"
$Args = "-m uvicorn backend.main:app --host 0.0.0.0 --port $Port --proxy-headers --forwarded-allow-ips=*"

$Action = New-ScheduledTaskAction -Execute $PythonExe -Argument $Args -WorkingDirectory $RootDir
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

Write-Host "✅ Scheduled Task '$TaskName' installed and started on port $Port."
