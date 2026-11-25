@echo off
REM Installs Kobo Tester for the current Windows user (no admin rights needed):
REM copies the app to %LOCALAPPDATA%\Programs\Kobo Tester, adds Start-menu and desktop
REM shortcuts, and an entry in Settings > Apps so it can be uninstalled.
REM Your forms and test entries live in %USERPROFILE%\.kobo-tester and are never touched.
setlocal
set "SYS=%SystemRoot%\System32"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "SRC=%~dp0app"
set "DEST=%LOCALAPPDATA%\Programs\Kobo Tester"

if not exist "%SRC%\server.cjs" (
  echo Please extract the whole zip file first, then run this installer from the extracted folder.
  pause
  exit /b 1
)

set "NODE="
for /f "delims=" %%N in ('"%SYS%\where.exe" node.exe 2^>nul') do if not defined NODE set "NODE=%%N"
if not defined NODE (
  echo Kobo Tester needs Node.js 18 or newer, which is not installed.
  echo Opening https://nodejs.org - install the LTS version, then run this installer again.
  start "" https://nodejs.org/en/download
  pause
  exit /b 1
)
"%NODE%" -e "process.exit(+process.versions.node.split('.')[0] >= 18 ? 0 : 1)"
if errorlevel 1 (
  echo Your Node.js is too old. Kobo Tester needs Node.js 18 or newer: https://nodejs.org
  pause
  exit /b 1
)

echo Installing Kobo Tester to "%DEST%" ...
REM Close a running copy so the new version is used next time it starts.
"%PS%" -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*\Kobo Tester\server.cjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
if exist "%DEST%" rmdir /s /q "%DEST%"
"%SYS%\xcopy.exe" "%SRC%" "%DEST%\" /e /i /q /y >nul
if errorlevel 1 (
  echo Copying the files failed.
  pause
  exit /b 1
)

set "VERSION="
if exist "%DEST%\VERSION" set /p VERSION=<"%DEST%\VERSION"

REM Uninstaller
> "%DEST%\Uninstall Kobo Tester.cmd" (
  echo @echo off
  echo echo Removing Kobo Tester. Your forms and test entries in %%USERPROFILE%%\.kobo-tester are kept.
  echo "%PS%" -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*\Kobo Tester\server.cjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
  echo del "%%APPDATA%%\Microsoft\Windows\Start Menu\Programs\Kobo Tester.lnk" 2^>nul
  echo "%PS%" -NoProfile -Command "Remove-Item -ErrorAction SilentlyContinue (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Kobo Tester.lnk')"
  echo "%PS%" -NoProfile -Command "Remove-Item -ErrorAction SilentlyContinue 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\KoboTester'"
  echo cd /d "%%TEMP%%"
  echo echo Done.
  echo "%SYS%\timeout.exe" /t 2 ^>nul
  echo ^(goto^) 2^>nul ^& rmdir /s /q "%DEST%"
)

REM Shortcuts: run launch.cjs with the installed Node.js (minimised, so no console window shows).
set "LNK_ARGS="%DEST%\launch.cjs""
"%PS%" -NoProfile -ExecutionPolicy Bypass -Command ^
  "$sh = New-Object -ComObject WScript.Shell;" ^
  "foreach ($dir in [Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop')) {" ^
  "  $l = $sh.CreateShortcut((Join-Path $dir 'Kobo Tester.lnk'));" ^
  "  $l.TargetPath = $env:NODE; $l.Arguments = $env:LNK_ARGS; $l.WorkingDirectory = $env:DEST;" ^
  "  $l.IconLocation = (Join-Path $env:DEST 'app.ico') + ',0'; $l.WindowStyle = 7;" ^
  "  $l.Description = 'Fill KoboToolbox forms on this computer for testing'; $l.Save() }"
if errorlevel 1 echo Warning: could not create the shortcuts.

REM Settings > Apps entry (per user; written with PowerShell because reg.exe is often disabled by IT)
"%PS%" -NoProfile -ExecutionPolicy Bypass -Command ^
  "$k = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\KoboTester';" ^
  "New-Item -Path $k -Force | Out-Null;" ^
  "$v = @{ DisplayName = 'Kobo Tester'; DisplayVersion = $env:VERSION; Publisher = 'kobo-tester-desktop';" ^
  "  DisplayIcon = (Join-Path $env:DEST 'app.ico'); InstallLocation = $env:DEST;" ^
  "  UninstallString = '\"' + (Join-Path $env:DEST 'Uninstall Kobo Tester.cmd') + '\"' };" ^
  "foreach ($n in $v.Keys) { Set-ItemProperty -Path $k -Name $n -Value $v[$n] };" ^
  "foreach ($n in 'NoModify', 'NoRepair') { Set-ItemProperty -Path $k -Name $n -Value 1 -Type DWord }"
if errorlevel 1 echo Note: could not add Kobo Tester to Settings ^> Apps. To uninstall, run "%DEST%\Uninstall Kobo Tester.cmd".

echo.
echo Kobo Tester %VERSION% is installed. Start it from the Start menu or the desktop shortcut.
echo Starting it now...
start "" "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Kobo Tester.lnk"
"%SYS%\timeout.exe" /t 5 >nul
