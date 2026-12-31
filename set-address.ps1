# 讓這台電腦可以用 http://moonshine.wms 打開夢想倉庫：在系統的 hosts 檔登記名稱，其他內容不變
param([string]$Ip, [string]$File = "$env:SystemRoot\System32\drivers\etc\hosts", [switch]$Quiet)
$name = 'moonshine.wms'
function Stop-Setup($text, $code) { Write-Host $text; if (-not $Quiet) { Read-Host '按 Enter 關閉' | Out-Null }; exit $code }

if (-not $Ip -and -not $Quiet) {
  Write-Host "讓這台電腦可以用 http://$name 打開夢想倉庫。`n`n如果後台就在這台電腦執行，請直接按 Enter。"
  $Ip = Read-Host '否則請輸入後台電腦的 IP（例如 192.168.1.20）'
}
$Ip = "$Ip".Trim()
if (-not $Ip) { $Ip = '127.0.0.1' }
if ($Ip -notmatch '^(\d{1,3}\.){3}\d{1,3}$' -or -not ($Ip -as [Net.IPAddress])) { Stop-Setup 'IP 格式不正確，沒有變更任何設定。' 1 }

$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $PSBoundParameters.ContainsKey('File') -and -not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host 'Windows 會詢問是否允許變更，請按「是」。'
  try { Start-Process powershell -Verb RunAs -ErrorAction Stop -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Ip $Ip" }
  catch { Stop-Setup '沒有取得系統管理員權限，沒有變更任何設定。' 1 }
  exit 0
}

try {
  $enc = [Text.Encoding]::GetEncoding(28591) # 逐位元組保留原本的內容
  $old = $enc.GetString([IO.File]::ReadAllBytes($File))
  $keep = [regex]::Replace($old, '(?m)^[ \t]*[0-9a-fA-F.:]+[ \t]+moonshine\.wms[ \t]*(\r?\n|\z)', '')
  if ($keep -and -not $keep.EndsWith("`n")) { $keep += "`r`n" }
  [IO.File]::WriteAllBytes($File, $enc.GetBytes("$keep$Ip $name`r`n"))
} catch { Stop-Setup "無法寫入設定：$($_.Exception.Message)" 1 }
ipconfig /flushdns | Out-Null
Stop-Setup "設定完成：http://$name 會連到 $Ip" 0
