; VicBot Windows x64 NSIS Installer
; Build after `bun scripts/package-windows.ts` using:
;   makensis -DAPP_VERSION=1.7.0 packaging/windows/vicbot.nsi

!include "MUI2.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "1.7.0"
!endif

!define APP_NAME "VicBot"
!define APP_PUBLISHER "VicBot"
!define STAGE_DIR "..\..\dist\release\windows-x64"
!define OUT_FILE "..\..\dist\release\VicBot-${APP_VERSION}-Windows-x64-Setup.exe"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
Unicode True
InstallDir "$LOCALAPPDATA\Programs\VicBot"
InstallDirRegKey HKCU "Software\VicBot" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma

!define MUI_ICON "${STAGE_DIR}\AppIcon.ico"
!define MUI_UNICON "${STAGE_DIR}\AppIcon.ico"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$WINDIR\System32\wscript.exe"
!define MUI_FINISHPAGE_RUN_PARAMETERS "$\"$INSTDIR\VicBot.vbs$\""
!define MUI_FINISHPAGE_RUN_TEXT "启动 VicBot"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

!macro StopInstalledVicBot
  ; Pass the path as data. Never terminate a different user's or portable vic.exe.
  System::Call 'kernel32::SetEnvironmentVariable(t "VICBOT_INSTALL_TARGET", t "$INSTDIR\vic.exe") i.r0'
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Get-Process -Name vic -ErrorAction SilentlyContinue | Where-Object { $$_.Path -eq $$env:VICBOT_INSTALL_TARGET } | Stop-Process -Force"'
  Pop $0
!macroend

Section "VicBot Core" SecCore
  ; An update starts this setup while the old daemon still owns vic.exe. Windows locks a running
  ; executable, so replacing it would fail with "file in use". Stop it only after the person has
  ; confirmed on the wizard pages above: the updater launched this setup, not the other way round.
  !insertmacro StopInstalledVicBot
  SetOutPath "$INSTDIR"
  File "${STAGE_DIR}\vic.exe"
  File "${STAGE_DIR}\vicbot.cmd"
  File "${STAGE_DIR}\VicBot.vbs"
  File "${STAGE_DIR}\VicBot-Console.bat"
  File "${STAGE_DIR}\VicBot-Pair.bat"
  File "${STAGE_DIR}\AppIcon.ico"
  File "${STAGE_DIR}\README-Windows.txt"

  ; Start Menu & Desktop shortcuts
  CreateDirectory "$SMPROGRAMS\VicBot"
  CreateShortcut "$SMPROGRAMS\VicBot\VicBot.lnk" "$WINDIR\System32\wscript.exe" '"$INSTDIR\VicBot.vbs"' "$INSTDIR\AppIcon.ico"
  CreateShortcut "$SMPROGRAMS\VicBot\VicBot 控制台日志.lnk" "$INSTDIR\VicBot-Console.bat" "" "$INSTDIR\AppIcon.ico"
  CreateShortcut "$SMPROGRAMS\VicBot\VicBot 手机配对.lnk" "$INSTDIR\VicBot-Pair.bat" "" "$INSTDIR\AppIcon.ico"
  CreateShortcut "$SMPROGRAMS\VicBot\卸载 VicBot.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\VicBot.lnk" "$WINDIR\System32\wscript.exe" '"$INSTDIR\VicBot.vbs"' "$INSTDIR\AppIcon.ico"

  ; Uninstall metadata
  WriteRegStr HKCU "Software\VicBot" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\VicBot" "DisplayName" "${APP_NAME} ${APP_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\VicBot" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\VicBot" "DisplayIcon" "$INSTDIR\AppIcon.ico"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\VicBot" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\VicBot" "Publisher" "${APP_PUBLISHER}"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
SectionEnd

Section "Uninstall"
  !insertmacro StopInstalledVicBot
  Delete "$DESKTOP\VicBot.lnk"
  RMDir /r "$SMPROGRAMS\VicBot"
  Delete "$INSTDIR\vic.exe"
  Delete "$INSTDIR\vicbot.cmd"
  Delete "$INSTDIR\VicBot.vbs"
  Delete "$INSTDIR\VicBot-Console.bat"
  Delete "$INSTDIR\VicBot-Pair.bat"
  Delete "$INSTDIR\AppIcon.ico"
  Delete "$INSTDIR\README-Windows.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\VicBot"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\VicBot"
SectionEnd
