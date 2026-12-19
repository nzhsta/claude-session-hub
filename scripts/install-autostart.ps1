$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$vbs = Join-Path $root 'start-hub-hidden.vbs'
if (-not (Test-Path -LiteralPath $vbs)) { throw "找不到启动脚本：$vbs" }

$startup = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startup 'Claude Session Hub.lnk'
$wscript = Join-Path $env:WINDIR 'System32\wscript.exe'

$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($shortcutPath)
$sc.TargetPath = $wscript
$sc.Arguments = '"' + $vbs + '"'
$sc.WorkingDirectory = $root
$sc.Description = 'Claude Session Hub - local background service'
$sc.WindowStyle = 7
$sc.Save()

Write-Host '已启用：登录 Windows 后会在后台自动启动会话中心（不弹出窗口）。'
Write-Host ('启动项位置：' + $shortcutPath)
Write-Host '服务地址：http://127.0.0.1:4317'
Write-Host '如果要取消，请运行 uninstall-autostart.cmd。'
