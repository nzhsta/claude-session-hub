$ErrorActionPreference = 'Stop'
$startup = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startup 'Claude Session Hub.lnk'
if (Test-Path -LiteralPath $shortcutPath) {
  Remove-Item -LiteralPath $shortcutPath -Force
  Write-Host '已取消登录后自动启动。'
} else {
  Write-Host '没有找到自启动项，可能已经取消过了。'
}
Write-Host '当前正在运行的服务不会被停止；需要停止请运行 stop-hub.cmd。'
