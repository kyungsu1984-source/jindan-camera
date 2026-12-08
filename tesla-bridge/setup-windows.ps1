# Tesla Bridge installer for Windows. No administrator rights needed.
# Run in PowerShell:
#   powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/kyungsu1984-source/jindan-camera/main/tesla-bridge/setup-windows.ps1 | iex"
# Installs into %USERPROFILE%\tesla-bridge: the app, portable Node.js, Android platform-tools (adb)
# and scrcpy-server, then creates run.bat and a desktop shortcut. Messages are ASCII on purpose:
# Windows PowerShell 5.1 misreads UTF-8 scripts without a BOM.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # the progress bar makes downloads very slow on PowerShell 5.1
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Env-Or($name, $default) { $v = [Environment]::GetEnvironmentVariable($name); if ($v) { $v } else { $default } }
$ServerVersion = '5.0.1'
$Root = Env-Or 'TB_ROOT' (Join-Path $env:USERPROFILE 'tesla-bridge')
$RepoUrl = Env-Or 'TB_REPO_URL' 'https://codeload.github.com/kyungsu1984-source/jindan-camera/zip/refs/heads/main'
$NodeBase = Env-Or 'TB_NODE_BASE' 'https://nodejs.org/dist/latest-v22.x'
$PlatformToolsUrl = Env-Or 'TB_PT_URL' 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip'
$ServerUrl = Env-Or 'TB_SERVER_URL' "https://github.com/Genymobile/scrcpy/releases/download/v$ServerVersion/scrcpy-server-v$ServerVersion"
$Tools = Join-Path $Root 'tools'

function Step($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Get-File($url, $out) { Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $out }

New-Item -ItemType Directory -Force -Path $Tools | Out-Null
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('tesla-bridge-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null

try {
  Step 'Downloading Tesla Bridge'
  $zip = Join-Path $tmp 'repo.zip'
  Get-File $RepoUrl $zip
  Expand-Archive -Path $zip -DestinationPath (Join-Path $tmp 'repo')
  $src = Get-ChildItem (Join-Path $tmp 'repo') -Directory | Select-Object -First 1
  Copy-Item -Path (Join-Path $src.FullName 'tesla-bridge\*') -Destination $Root -Recurse -Force

  Step 'Downloading Node.js (portable)'
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
  $sums = (Invoke-WebRequest -UseBasicParsing -Uri "$NodeBase/SHASUMS256.txt").Content
  if ($sums -is [byte[]]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
  $line = ($sums -split "`n") | ForEach-Object { $_.Trim() } | Where-Object { $_ -match "node-v[\d.]+-win-$arch\.zip$" } | Select-Object -First 1
  if (-not $line) { throw "Node.js win-$arch package not found in $NodeBase" }
  $hash, $name = $line -split '\s+'
  $nodeZip = Join-Path $tmp $name
  Get-File "$NodeBase/$name" $nodeZip
  if ((Get-FileHash $nodeZip -Algorithm SHA256).Hash -ne $hash) { throw "Node.js checksum mismatch" }
  $nodeDir = Join-Path $Tools 'node'
  if (Test-Path $nodeDir) { Remove-Item $nodeDir -Recurse -Force }
  Expand-Archive -Path $nodeZip -DestinationPath $tmp
  Move-Item (Join-Path $tmp ($name -replace '\.zip$', '')) $nodeDir

  Step 'Downloading Android platform-tools (adb)'
  $ptDir = Join-Path $Tools 'platform-tools'
  # A running adb from an earlier install would lock the folder; stop it (it may print to stderr).
  if (Test-Path (Join-Path $ptDir 'adb.exe')) {
    try { $ErrorActionPreference = 'Continue'; & (Join-Path $ptDir 'adb.exe') kill-server *>$null } catch { } finally { $ErrorActionPreference = 'Stop' }
  }
  if (Test-Path $ptDir) { Remove-Item $ptDir -Recurse -Force }
  $ptZip = Join-Path $tmp 'platform-tools.zip'
  Get-File $PlatformToolsUrl $ptZip
  Expand-Archive -Path $ptZip -DestinationPath $Tools

  Step "Downloading scrcpy-server v$ServerVersion"
  $server = Join-Path $Root "scrcpy-server-v$ServerVersion"
  Get-File $ServerUrl $server
  $head = [IO.File]::ReadAllBytes($server)[0..1]
  if ($head[0] -ne 0x50 -or $head[1] -ne 0x4B) { throw "Downloaded scrcpy-server is not a valid file: $ServerUrl" }

  Step 'Creating run.bat and desktop shortcut'
  $bat = @'
@echo off
setlocal
cd /d "%~dp0"
set "PATH=%~dp0tools\node;%~dp0tools\platform-tools;%PATH%"
adb start-server >nul 2>&1
adb devices
set FOUND=
for /f "skip=1 tokens=1,2" %%a in ('adb devices') do if "%%b"=="device" set FOUND=1
if not defined FOUND (
  echo.
  echo [!] No authorized phone. Turn on USB debugging, plug in the USB cable,
  echo     and tap "Allow" on the phone. Samsung phones may need the Samsung USB driver.
  pause
  exit /b 1
)
start "" cmd /c "timeout /t 3 >nul & start http://localhost:8080/?mode=mse"
node relay\relay.js --push scrcpy-server-v5.0.1 %*
pause
'@
  Set-Content -Path (Join-Path $Root 'run.bat') -Value $bat -Encoding ASCII

  $desktop = [Environment]::GetFolderPath('Desktop')
  $ws = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut((Join-Path $desktop 'Tesla Bridge.lnk'))
  $lnk.TargetPath = Join-Path $Root 'run.bat'
  $lnk.WorkingDirectory = $Root
  $lnk.Save()

  Step 'Checking tools'
  & (Join-Path $nodeDir 'node.exe') --version
  $ErrorActionPreference = 'Continue'
  & (Join-Path $ptDir 'adb.exe') version 2>&1 | Select-Object -First 1
  $ErrorActionPreference = 'Stop'

  Write-Host ''
  Write-Host "Done. Installed in $Root" -ForegroundColor Green
  Write-Host 'Next: connect the phone by USB (USB debugging on), then double-click "Tesla Bridge" on the desktop.'
} catch {
  Write-Host ''
  Write-Host "Install failed: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host 'Copy this message and send it to Claude.'
} finally {
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
