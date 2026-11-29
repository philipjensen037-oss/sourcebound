# Creates Desktop and Start Menu shortcuts for Sourcebound Admin. Run from the install folder.
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$vbs = Join-Path $dir 'Sourcebound Admin.vbs'
$ico = Join-Path $dir 'sourcebound.ico'
$ws = New-Object -ComObject WScript.Shell
foreach ($folder in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))) {
  $lnk = $ws.CreateShortcut((Join-Path $folder 'Sourcebound Admin.lnk'))
  $lnk.TargetPath = "$env:WINDIR\System32\wscript.exe"
  $lnk.Arguments = '"' + $vbs + '"'
  $lnk.WorkingDirectory = $dir
  $lnk.IconLocation = "$ico,0"
  $lnk.Description = 'Sourcebound Admin dashboard'
  $lnk.Save()
  Write-Output "Shortcut: $($lnk.FullName)"
}
