@echo off
powershell -NoProfile -Command "$c = Get-NetTCPConnection -LocalPort 4317 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if (-not $c) { Write-Host 'Session Hub is not running.'; exit 0 }; $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force; Write-Host 'Session Hub stopped.' } else { Write-Host 'Port 4317 is used by another program; nothing was stopped.' }"
echo.
pause
