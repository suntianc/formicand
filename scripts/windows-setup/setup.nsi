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
;   AGENT_ARCHIVE    compressed ZIP with component hashes in the adjacent .json
;   ICON             Formicand for the combined setup, Queen for its own setup
;   AGENT_ICON       both setups write the same Queen uninstaller
;   WINDOW           the window shown to someone who starts the setup by hand
;   WINDOW_PRODUCTS  its options for what this setup installs, with the sizes
;
; The window runs this program again for each product: /S, and in the setup
; with a choice also --only=formicand or --only=queen. The pages below are for
; a computer where the window does not open.
;
; /D=<folder>, last and without quotes, chooses where to install. In the setup
; with a choice each product gets its own folder inside it; in Formicand
; Agent's own setup it is that program's folder. Without it a product stays
; where it is installed. One that is installed elsewhere moves: its old files
; go once the new ones are in place.

Unicode true
; Each component can be read independently, even when only the Agent is selected.
SetCompressor lzma
RequestExecutionLevel user
ManifestDPIAware true

!include MUI2.nsh
!include LogicLib.nsh
!include Sections.nsh
!include FileFunc.nsh
!include window.nsh

!define AGENT_NAME "Formicand Agent"
!define AGENT_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\FormicandAgent"
!define RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define MENU_EXE "$INSTDIR\app\dist\agent\native\formicand-agent-menu.exe"
!define HOST_MANIFEST "app\browser-handoff\native-host.json"
!define POWERSHELL `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass`

!ifdef FORMICAND_SETUP
  Name "Formicand ${VERSION}"
!else
  Name "Formicand Agent ${VERSION}"
!endif
OutFile "${OUTFILE}"
; Empty unless /D= names a folder; .onInit fills it in.
InstallDir ""
; Without this NSIS drops /D=D:\ and nothing tells. The products get their own folders there.
AllowRootDirInstall true
BrandingText "Formicand ${VERSION}"
; The folder the Agent moves out of, or empty.
Var agentPrevious
!ifdef FORMICAND_SETUP
  ; What Formicand's installer is told about the folder, or empty.
  Var formicandFolder
!endif

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${AGENT_ICON}"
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
LangString agentExtract ${LANG_SIMPCHINESE} "正在解压 Formicand Agent…"
LangString agentExtract ${LANG_ENGLISH} "Extracting Formicand Agent..."
LangString agentFinish ${LANG_SIMPCHINESE} "正在完成 Formicand Agent 安装…"
LangString agentFinish ${LANG_ENGLISH} "Finishing Formicand Agent installation..."
LangString agentBusy ${LANG_SIMPCHINESE} "另一个 Formicand Agent 安装程序正在运行，请稍后重试。"
LangString agentBusy ${LANG_ENGLISH} "Another Formicand Agent setup is running. Try again later."
LangString agentFailed ${LANG_SIMPCHINESE} "Formicand Agent 安装失败（$0）。$\r$\n$1"
LangString agentFailed ${LANG_ENGLISH} "Formicand Agent installation failed ($0).$\r$\n$1"
LangString agentStopFailed ${LANG_SIMPCHINESE} "Formicand Agent 还在运行，没能停下。请从托盘图标退出它后重试。"
LangString agentStopFailed ${LANG_ENGLISH} "Formicand Agent is still running. Quit it from its tray icon and try again."
LangString agentFilesInUse ${LANG_SIMPCHINESE} "有文件正被占用，Formicand Agent 没有卸载干净。请退出 Formicand Agent 后重新卸载。"
LangString agentFilesInUse ${LANG_ENGLISH} "Some files are in use, so Formicand Agent was not fully removed. Quit Formicand Agent and uninstall again."
LangString hostFailed ${LANG_SIMPCHINESE} "浏览器扩展的本机通信程序没有登记（$0），Formicand Agent 暂时用不了浏览器扩展。"
LangString hostFailed ${LANG_ENGLISH} "The browser extension's host was not registered ($0); Formicand Agent cannot use the extension for now."
LangString nothingChosen ${LANG_SIMPCHINESE} "请至少选择一项。"
LangString nothingChosen ${LANG_ENGLISH} "Choose at least one item."

!macro agentScript arguments
  InitPluginsDir
  File "/oname=$PLUGINSDIR\install-agent.ps1" "install-agent.ps1"
  ; An installer started from PowerShell 7 passes on its module path, which hides Windows PowerShell's cmdlets.
  System::Call 'kernel32::SetEnvironmentVariable(t "PSModulePath", p 0)'
  nsExec::ExecToStack '${POWERSHELL} -File "$PLUGINSDIR\install-agent.ps1" ${arguments}'
  Pop $0
  Pop $1
!macroend

!macro runAgentSetup arguments
  ; Hold the mutex through the folder swap, registration and launch (or uninstall).
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\FormicandAgentSetup") p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    !insertmacro formicandSetupLog "$(agentBusy)"
    MessageBox MB_OK|MB_ICONSTOP "$(agentBusy)" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  !insertmacro agentScript '-Destination "$INSTDIR" ${arguments}'
!macroend

; The browser's registration of the extension's host, when it is the one in this folder.
!macro removeHost vendor folder
  ReadRegStr $0 HKCU "Software\${vendor}\NativeMessagingHosts\com.formicand.browser_handoff" ""
  ${If} $0 == "${folder}\${HOST_MANIFEST}"
    DeleteRegKey HKCU "Software\${vendor}\NativeMessagingHosts\com.formicand.browser_handoff"
  ${EndIf}
!macroend

!macro removeAgentFiles folder
  RMDir /r "${folder}\app"
  RMDir /r "${folder}\node"
  ; The queen command its service put there and added to PATH.
  RMDir /r "${folder}\bin"
!macroend

!ifdef FORMICAND_SETUP
Section "Formicand" SecFormicand
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  ; The embedded installer is already compressed.
  SetCompress off
  File "/oname=formicand-setup.exe" "${FORMICAND_SETUP}"
  SetCompress auto
  DetailPrint "$(formicandRunning)"
  ExecWait '"$PLUGINSDIR\formicand-setup.exe" /S$formicandFolder' $0
  ${If} $0 != 0
    !insertmacro formicandSetupLog "$(formicandFailed)"
    MessageBox MB_OK|MB_ICONSTOP "$(formicandFailed)" /SD IDOK
    SetErrorLevel $0
    Quit
  ${EndIf}
  Delete "$PLUGINSDIR\formicand-setup.exe"
SectionEnd
!endif

Section "Formicand Agent" SecAgent
  InitPluginsDir
  DetailPrint "$(agentExtract)"
  SetDetailsPrint none
  SetCompress off
  File "/oname=$PLUGINSDIR\agent.zip" "${AGENT_ARCHIVE}"
  SetCompress auto
  File "/oname=$PLUGINSDIR\agent.zip.json" "${AGENT_ARCHIVE}.json"
  ${If} $agentPrevious == ""
    !insertmacro runAgentSetup '-Archive "$PLUGINSDIR\agent.zip"'
  ${Else}
    !insertmacro runAgentSetup '-Archive "$PLUGINSDIR\agent.zip" -Previous "$agentPrevious"'
    ${If} $0 != "0"
      ; It stays where it was. The new folder goes unless something is in it.
      SetOutPath "$TEMP"
      RMDir "$INSTDIR"
    ${EndIf}
  ${EndIf}
  SetDetailsPrint both
  ${If} $0 == 11
    !insertmacro formicandSetupLog "$(agentStopFailed)"
    MessageBox MB_OK|MB_ICONSTOP "$(agentStopFailed)" /SD IDOK
    ; The window tells this apart from other failures.
    SetErrorLevel 11
    Quit
  ${ElseIf} $0 != "0"
    !insertmacro formicandSetupLog "$(agentFailed)"
    MessageBox MB_OK|MB_ICONSTOP "$(agentFailed)" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  DetailPrint "$(agentFinish)"
  ; An update keeps the owner's choice about opening at login.
  ReadRegStr $2 HKCU "${AGENT_KEY}" "DisplayVersion"
  SetOutPath "$INSTDIR"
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
  ReadRegStr $0 HKCU "${RUN_KEY}" "${AGENT_NAME}"
  ${If} $2 == ""
  ${OrIf} $0 != ""
    WriteRegStr HKCU "${RUN_KEY}" "${AGENT_NAME}" '"${MENU_EXE}" --background'
  ${EndIf}
  ${If} $agentPrevious != ""
    Call removePreviousAgent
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
      !insertmacro formicandSetupLog "$(hostFailed) $1"
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(hostFailed)" /SD IDOK
    ${EndIf}
  ${EndIf}
  ${If} ${Silent}
    Exec '"${MENU_EXE}" --background'
  ${Else}
    Exec '"${MENU_EXE}"'
  ${EndIf}
SectionEnd

; The Agent is registered in its new folder; take the old one and what points to it away.
Function removePreviousAgent
  ; Before the programs are stopped, or the browser starts its host again. The section registers the new one.
  !insertmacro removeHost "Google\Chrome" "$agentPrevious"
  !insertmacro removeHost "Microsoft\Edge" "$agentPrevious"
  ; Also takes the old folder with the queen command off PATH; the new service adds its own.
  !insertmacro agentScript '-Destination "$agentPrevious" -StopOnly'
  ; Its owner may have deleted it without the uninstaller.
  ${IfNot} ${FileExists} "$agentPrevious\app\*.*"
    Return
  ${EndIf}
  !insertmacro removeAgentFiles "$agentPrevious"
  Delete "$agentPrevious\Uninstall Formicand Agent.exe"
  RMDir "$agentPrevious"
  ${If} ${FileExists} "$agentPrevious\*.*"
    !insertmacro formicandSetupLog "Files left in $agentPrevious"
  ${EndIf}
FunctionEnd

; Where the Agent goes: a folder given with /D=, or where it is installed, or the standard one.
Function agentFolder
  ReadRegStr $agentPrevious HKCU "${AGENT_KEY}" "InstallLocation"
  ${If} $INSTDIR == ""
    StrCpy $INSTDIR $agentPrevious
    ${If} $INSTDIR == ""
      StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Formicand Agent"
    ${EndIf}
  ${Else}
    ; NSIS keeps the backslash of a drive's root.
    StrCpy $0 $INSTDIR 1 -1
    ${If} $0 == "\"
      StrCpy $INSTDIR $INSTDIR -1
    ${EndIf}
    !ifdef FORMICAND_SETUP
      StrCpy $formicandFolder " /D=$INSTDIR\Formicand"
      StrCpy $INSTDIR "$INSTDIR\Formicand Agent"
    !endif
  ${EndIf}
  StrLen $0 "$agentPrevious\"
  StrCpy $0 "$INSTDIR\" $0
  ${If} $agentPrevious == $INSTDIR
    StrCpy $agentPrevious ""
  ${ElseIf} $agentPrevious != ""
  ${AndIf} $0 == "$agentPrevious\"
    ; The new files would go with the old ones. The window does not offer such a folder.
    !insertmacro formicandSetupLog "$INSTDIR is inside $agentPrevious"
    SetErrorLevel 1
    Quit
  ${EndIf}
FunctionEnd

Function .onInit
  SetShellVarContext current
  Call agentFolder
  !insertmacro formicandSetupWindow "${WINDOW}" "${WINDOW_PRODUCTS}"
  !ifdef FORMICAND_SETUP
    ${GetParameters} $0
    ${GetOptions} $0 "--only=" $1
    ${If} $1 == "formicand"
      !insertmacro UnselectSection ${SecAgent}
    ${ElseIf} $1 == "queen"
      !insertmacro UnselectSection ${SecFormicand}
    ${EndIf}
  !endif
FunctionEnd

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

Section "Uninstall"
  !insertmacro runAgentSetup "-StopOnly"
  ${If} $0 == "11"
    MessageBox MB_OK|MB_ICONSTOP "$(agentStopFailed)" /SD IDOK
    SetErrorLevel 1
    Quit
  ${ElseIf} $0 != "0"
    DetailPrint "Could not check Formicand Agent processes ($0): $1"
  ${EndIf}
  DeleteRegValue HKCU "${RUN_KEY}" "${AGENT_NAME}"
  !insertmacro removeHost "Google\Chrome" "$INSTDIR"
  !insertmacro removeHost "Microsoft\Edge" "$INSTDIR"
  Delete "$SMPROGRAMS\${AGENT_NAME}.lnk"
  !insertmacro removeAgentFiles "$INSTDIR"
  ; Files still in use stay behind. Keep the uninstaller and its entry so it can run again.
  ${If} ${FileExists} "$INSTDIR\app\*.*"
  ${OrIf} ${FileExists} "$INSTDIR\node\*.*"
    MessageBox MB_OK|MB_ICONSTOP "$(agentFilesInUse)" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  Delete "$INSTDIR\Uninstall Formicand Agent.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${AGENT_KEY}"
SectionEnd
