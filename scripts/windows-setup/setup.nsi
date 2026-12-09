; One Windows setup program with a choice of what to install: Formicand (its
; own electron-builder installer, run silently, so its install and updates stay
; as they are) and Formicand Agent (the personal Agent: Node, the service and
; its tray program, in its own folder with its own uninstaller).
;
; The same script without FORMICAND_SETUP builds Formicand Agent's own setup
; program, which the installed Agent downloads and runs silently to update.
;
; scripts/package-windows-setup.mjs passes:
;   VERSION          the release version
;   OUTFILE          the setup program to write
;   FORMICAND_SETUP  Formicand's installer (only in the setup with a choice)
;   AGENT_STAGE      the staged node\ and app\ folders
;   ICON             the brand icon

Unicode true
SetCompressor /SOLID lzma
RequestExecutionLevel user
ManifestDPIAware true

!include MUI2.nsh
!include LogicLib.nsh
!include Sections.nsh

!define AGENT_NAME "Formicand Agent"
!define AGENT_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\FormicandAgent"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define MENU_EXE "$INSTDIR\app\dist\agent\native\formicand-agent-menu.exe"
!define HOST_MANIFEST "$INSTDIR\app\browser-handoff\native-host.json"
!define POWERSHELL `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass`
; Processes started from the Agent's folder: its tray program and Node service.
!define STOP_AGENT `${POWERSHELL} -Command "$$d = $$env:FORMICAND_AGENT_DIR.TrimEnd('\') + '\'; for ($$i = 0; $$i -lt 40; $$i++) { $$p = @(Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) }); if (!$$p.Count) { exit 0 }; foreach ($$x in $$p) { Stop-Process -Id $$x.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 250 }; exit 11"`

!ifdef FORMICAND_SETUP
  Name "Formicand ${VERSION}"
!else
  Name "Formicand Agent ${VERSION}"
!endif
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\Formicand Agent"
BrandingText "Formicand ${VERSION}"

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!ifdef FORMICAND_SETUP
  !define MUI_COMPONENTSPAGE_NODESC
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE ComponentsLeave
  !insertmacro MUI_PAGE_COMPONENTS
!endif
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

LangString formicandRunning ${LANG_SIMPCHINESE} "正在安装 Formicand…"
LangString formicandRunning ${LANG_ENGLISH} "Installing Formicand..."
LangString formicandFailed ${LANG_SIMPCHINESE} "Formicand 没有装好（退出码 $0）。"
LangString formicandFailed ${LANG_ENGLISH} "Formicand did not install (exit code $0)."
LangString agentStopFailed ${LANG_SIMPCHINESE} "Formicand Agent 还在运行，没能停下。请从托盘图标退出它后重试。"
LangString agentStopFailed ${LANG_ENGLISH} "Formicand Agent is still running. Quit it from its tray icon and try again."
LangString hostFailed ${LANG_SIMPCHINESE} "浏览器扩展的本机通信程序没有登记（$0），Formicand Agent 暂时用不了浏览器扩展。"
LangString hostFailed ${LANG_ENGLISH} "The browser extension's host was not registered ($0); Formicand Agent cannot use the extension for now."
LangString nothingChosen ${LANG_SIMPCHINESE} "请至少选择一项。"
LangString nothingChosen ${LANG_ENGLISH} "Choose at least one item."

Function .onInit
  SetShellVarContext current
FunctionEnd

!macro stopAgent
  System::Call 'kernel32::SetEnvironmentVariable(t "FORMICAND_AGENT_DIR", t "$INSTDIR")'
  ; An installer started from PowerShell 7 passes on its module path, which hides Windows PowerShell's cmdlets.
  System::Call 'kernel32::SetEnvironmentVariable(t "PSModulePath", p 0)'
  nsExec::Exec `${STOP_AGENT}`
  Pop $0
!macroend

!ifdef FORMICAND_SETUP
Section "Formicand" SecFormicand
  SetOutPath "$PLUGINSDIR"
  File "/oname=formicand-setup.exe" "${FORMICAND_SETUP}"
  DetailPrint "$(formicandRunning)"
  ExecWait '"$PLUGINSDIR\formicand-setup.exe" /S' $0
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "$(formicandFailed)" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  Delete "$PLUGINSDIR\formicand-setup.exe"
SectionEnd
!endif

Section "Formicand Agent" SecAgent
  !insertmacro stopAgent
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "$(agentStopFailed)" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  ; A new version replaces the program folders whole; the data home is elsewhere and stays.
  ; An update keeps the owner's choice about opening at login.
  ReadRegStr $2 HKCU "${AGENT_KEY}" "DisplayVersion"
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\node"
  SetOutPath "$INSTDIR"
  File /r "${AGENT_STAGE}\*"
  WriteUninstaller "$INSTDIR\Uninstall Formicand Agent.exe"
  WriteRegStr HKCU "${AGENT_KEY}" "DisplayName" "${AGENT_NAME}"
  WriteRegStr HKCU "${AGENT_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${AGENT_KEY}" "Publisher" "Formicand contributors"
  WriteRegStr HKCU "${AGENT_KEY}" "DisplayIcon" "${MENU_EXE}"
  WriteRegStr HKCU "${AGENT_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${AGENT_KEY}" "UninstallString" '"$INSTDIR\Uninstall Formicand Agent.exe"'
  WriteRegStr HKCU "${AGENT_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall Formicand Agent.exe" /S'
  WriteRegDWORD HKCU "${AGENT_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${AGENT_KEY}" "NoRepair" 1
  CreateShortCut "$SMPROGRAMS\${AGENT_NAME}.lnk" "${MENU_EXE}"
  ; Opens at login with only the tray icon; the tray menu can turn this off.
  ${If} $2 == ""
    WriteRegStr HKCU "${RUN_KEY}" "${AGENT_NAME}" '"${MENU_EXE}" --background'
  ${EndIf}
  ; The extension's host is shared with Formicand: register it only when no working one is in place.
  ReadRegStr $0 HKCU "Software\Google\Chrome\NativeMessagingHosts\com.formicand.browser_handoff" ""
  ${If} $0 == ""
  ${OrIfNot} ${FileExists} "$0"
    nsExec::ExecToStack `${POWERSHELL} -File "$INSTDIR\app\browser-handoff\install.ps1" -InstalledApp`
    Pop $0
    Pop $1
    ${If} $0 != "0"
      DetailPrint "browser host: ($0) $1"
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(hostFailed)" /SD IDOK
    ${EndIf}
  ${EndIf}
  ${If} ${Silent}
    Exec '"${MENU_EXE}" --background'
  ${Else}
    Exec '"${MENU_EXE}"'
  ${EndIf}
SectionEnd

!ifdef FORMICAND_SETUP
Function ComponentsLeave
  ${IfNot} ${SectionIsSelected} ${SecFormicand}
  ${AndIfNot} ${SectionIsSelected} ${SecAgent}
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(nothingChosen)"
    Abort
  ${EndIf}
FunctionEnd
!endif

Function un.onInit
  SetShellVarContext current
FunctionEnd

!macro removeHost vendor
  ReadRegStr $0 HKCU "Software\${vendor}\NativeMessagingHosts\com.formicand.browser_handoff" ""
  ${If} $0 == "${HOST_MANIFEST}"
    DeleteRegKey HKCU "Software\${vendor}\NativeMessagingHosts\com.formicand.browser_handoff"
  ${EndIf}
!macroend

Section "Uninstall"
  !insertmacro stopAgent
  DeleteRegValue HKCU "${RUN_KEY}" "${AGENT_NAME}"
  !insertmacro removeHost "Google\Chrome"
  !insertmacro removeHost "Microsoft\Edge"
  Delete "$SMPROGRAMS\${AGENT_NAME}.lnk"
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\node"
  Delete "$INSTDIR\Uninstall Formicand Agent.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${AGENT_KEY}"
SectionEnd
