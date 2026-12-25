!include "${PROJECT_DIR}\scripts\windows-setup\window.nsh"

!define FORMICAND_HANDOFF_DIR "$INSTDIR\resources\browser-handoff"

; Processes started from this installation's files, never the running setup
; program. The upstream check reads .Count from the pipeline result, which is
; empty for a single match, so a lone resident backend kept the files open.
; Exit 0 when none run, 10 when some run, 11 when they did not stop.
!define FORMICAND_OWNED_PROCESSES `$$ErrorActionPreference = 'Stop'; $$d = $$env:FORMICAND_INSTALL_DIR.TrimEnd('\') + '\'; $$o = [int]$$env:FORMICAND_INSTALL_OWNER; $$q = { Get-CimInstance Win32_Process | Where-Object { $$_.ProcessId -ne $$o -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) } };`
!define FORMICAND_POWERSHELL `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command`
!define FORMICAND_FIND_OWNED `${FORMICAND_POWERSHELL} "${FORMICAND_OWNED_PROCESSES} if (@(& $$q).Count) { exit 10 }; exit 0"`
; Wait until the processes are gone so their executable and module handles are closed.
!define FORMICAND_STOP_OWNED `${FORMICAND_POWERSHELL} "${FORMICAND_OWNED_PROCESSES} for ($$i = 0; $$i -lt 40; $$i++) { $$p = @(& $$q); if (!$$p.Count) { exit 0 }; foreach ($$x in $$p) { Stop-Process -Id $$x.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 250 }; exit 11"`

!macro formicandProcessEnvironment owner
  System::Call 'kernel32::SetEnvironmentVariable(t "FORMICAND_INSTALL_OWNER", t "${owner}")'
  System::Call 'kernel32::SetEnvironmentVariable(t "FORMICAND_INSTALL_DIR", t "$INSTDIR")'
  ; A setup program started from PowerShell 7 passes on its module path, which
  ; hides Windows PowerShell's own cmdlets.
  System::Call 'kernel32::SetEnvironmentVariable(t "PSModulePath", p 0)'
!macroend

; The desktop window leaves its backend running on exit, so an uninstall or
; upgrade usually finds that one process holding Formicand.exe and its modules.
!macro formicandStopInstalledProcesses owner
  !insertmacro formicandProcessEnvironment "${owner}"
  nsExec::Exec `${FORMICAND_FIND_OWNED}`
  Pop $R0
  ${If} $R0 == 10
    ${IfNot} ${isUpdated}
      ${IfNot} ${Cmd} `MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK`
        SetErrorLevel 1
        Quit
      ${EndIf}
    ${EndIf}
    DetailPrint "$(appClosing)"
    ${Do}
      nsExec::Exec `${FORMICAND_STOP_OWNED}`
      Pop $R0
      ${If} $R0 == 0
        ${Break}
      ${EndIf}
      DetailPrint "Formicand processes did not stop ($R0)"
      !insertmacro formicandSetupLog "Formicand processes did not stop ($R0)"
      ${IfNot} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY`
        ; The setup window tells this apart from other failures.
        SetErrorLevel 11
        Quit
      ${EndIf}
    ${Loop}
  ${ElseIf} $R0 != 0
    ; Without a process list, stop this product's executable by name as upstream does.
    DetailPrint "Formicand could not list running processes ($R0)"
    nsExec::Exec `"$SYSDIR\cmd.exe" /C taskkill /F /IM "${APP_EXECUTABLE_FILENAME}" /FI "PID ne ${owner}" /FI "USERNAME eq %USERNAME%"`
    Pop $R0
    Sleep 2000
  ${EndIf}
!macroend

!ifndef BUILD_UNINSTALLER
  ; electron-builder inserts preInit before it looks for another running setup.
  !macro preInit
    !insertmacro formicandSetupWindow "${PROJECT_DIR}\build\${FORMICAND_SETUP_WINDOW}" "--formicand=${APP_GUID},${APP_64_UNPACKED_SIZE}"
  !macroend

  Var formicandFreshInstall
  ; The folder Formicand moves out of, or empty. Then the old files go after the new ones are in place.
  Var formicandPrevious
  !macro customInit
    ; With /D= the folder can differ from the one Formicand is installed in. A folder that holds
    ; something, or lies inside the old one, is installed into as in an update: the old files first.
    ${If} $perUserInstallationFolder != ""
      StrCpy $0 $perUserInstallationFolder
      StrCpy $1 $0 1 -1
      ${If} $1 == "\"
        StrCpy $0 $0 -1
      ${EndIf}
      StrLen $2 "$0\"
      StrCpy $2 "$INSTDIR\" $2
      ${DirState} "$INSTDIR" $3
      ${If} $2 != "$0\"
      ${AndIf} $3 != 1
      ${AndIf} ${FileExists} "$0\${APP_EXECUTABLE_FILENAME}"
        StrCpy $formicandPrevious $0
        StrCpy $formicandFreshInstall 1
      ${EndIf}
    ${EndIf}
    ; Check before electron-builder removes a previous installation.
    ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ${IfNot} ${isUpdated}
    ${AndIf} $perUserInstallationFolder == ""
    ${AndIf} $0 == ""
      ${DirState} "$INSTDIR" $0
      ${If} $0 != 1
        StrCpy $formicandFreshInstall 1
      ${EndIf}
    ${EndIf}

    ; The stock install section includes installer.nsh before expanding its
    ; file macros. Give that include a wrapper while keeping the signed uninstaller.
    !addincludedir "${PROJECT_DIR}\node_modules\app-builder-lib\templates\nsis"
    !cd "${PROJECT_DIR}\scripts\windows-nsis"
  !macroend
!endif

!macro customInstall
  !ifndef FORMICAND_INSTALL_SECTION
    !error "The NSIS install section did not load the Formicand installer include."
  !endif
  ; First, as the old folder is gone: trying again after a failure below is no longer a move.
  ${If} $formicandPrevious != ""
    !insertmacro formicandRedirectShortcut "$newStartMenuLink"
    !insertmacro formicandRedirectShortcut "$newDesktopLink"
    !insertmacro formicandRedirectShortcut "$APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar\${SHORTCUT_NAME}.lnk"
    System::Call 'shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
  ${EndIf}
  ; An installer started from PowerShell 7 passes on its module path, which
  ; hides Windows PowerShell's own cmdlets such as Get-FileHash.
  System::Call 'kernel32::SetEnvironmentVariable(t "PSModulePath", p 0)'
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${FORMICAND_HANDOFF_DIR}\install.ps1" -InstalledApp'
  Pop $0 ; exit code, or "error" if PowerShell could not start
  Pop $1 ; diagnostic output
  ${If} $0 != "0"
    DetailPrint "Formicand browser host registration failed ($0): $1"
    !insertmacro formicandSetupLog "Formicand browser host registration failed ($0): $1"
    ; Silent installs show nothing, so leave the reason where support and CI can read it.
    FileOpen $2 "$TEMP\Formicand-browser-host-error.log" w
    FileWrite $2 "($0) $1"
    FileClose $2
    MessageBox MB_OK|MB_ICONSTOP "Formicand browser host registration failed ($0).$\r$\n$1" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
!macroend

; Points a shortcut at the folder Formicand moved to. One the owner deleted stays away, and the
; one on the taskbar keeps its place there.
!macro formicandRedirectShortcut link
  ${If} ${FileExists} "${link}"
    CreateShortCut "${link}" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "${link}" "${APP_ID}"
  ${EndIf}
!macroend

!macro removeFormicandHost vendor
  !define FORMICAND_HOST_KEY "Software\${vendor}\NativeMessagingHosts\com.formicand.browser_handoff"
  ReadRegStr $0 HKCU "${FORMICAND_HOST_KEY}" ""
  ${If} $0 == "${FORMICAND_HANDOFF_DIR}\native-host.json"
    DeleteRegValue HKCU "${FORMICAND_HOST_KEY}" ""
    DeleteRegKey /ifempty HKCU "${FORMICAND_HOST_KEY}"
  ${EndIf}
  !undef FORMICAND_HOST_KEY
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    !insertmacro removeFormicandHost "Google\Chrome"
    !insertmacro removeFormicandHost "Microsoft\Edge"
  ${EndIf}
!macroend

!ifdef BUILD_UNINSTALLER
  !macro customCheckAppRunning
    System::Call 'kernel32::GetCurrentProcessId()i.r1'
    !insertmacro formicandStopInstalledProcesses $1
  !macroend

  ; An uninstaller run in place cannot delete itself; anything else left behind was in use.
  !macro formicandRemainingEntry result
    StrCpy ${result} ""
    ClearErrors
    FindFirst $R1 $R2 "$INSTDIR\*"
    ${DoUntil} ${Errors}
      ${If} $R2 != "."
      ${AndIf} $R2 != ".."
      ${AndIf} $R2 != "${UNINSTALL_FILENAME}"
        StrCpy ${result} $R2
        ${Break}
      ${EndIf}
      FindNext $R1 $R2
    ${Loop}
    FindClose $R1
  !macroend

  ; Upstream removal, then a check: RMDir /r reports nothing, and the section
  ; would go on to delete the uninstall entry and exit 0 over files still in use.
  !macro customRemoveFiles
    ${Do}
      ; A browser may restart its host from this installation before the
      ; registration above is removed.
      System::Call 'kernel32::GetCurrentProcessId()i.r1'
      !insertmacro formicandProcessEnvironment $1
      nsExec::Exec `${FORMICAND_STOP_OWNED}`
      Pop $R0
      ; Renaming the whole folder succeeds only when nothing in it is in use, and takes no copy
      ; when the temporary folder is on another drive.
      SetOutPath $TEMP
      RMDir /r "$INSTDIR.removing"
      ClearErrors
      Rename "$INSTDIR" "$INSTDIR.removing"
      ${IfNot} ${Errors}
        RMDir /r "$INSTDIR.removing"
        ${Break}
      ${EndIf}
      ${If} ${isUpdated}
        CreateDirectory "$PLUGINSDIR\old-install"
        Push ""
        Call un.atomicRMDir
        Pop $R0
        ${If} $R0 != 0
          DetailPrint "File is busy, aborting: $R0"
          Push ""
          Call un.restoreFiles
          Pop $R0
          Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
        ${EndIf}
      ${EndIf}
      SetOutPath $TEMP
      RMDir /r $INSTDIR
      !insertmacro formicandRemainingEntry $R0
      ${If} $R0 == ""
        ${Break}
      ${EndIf}
      DetailPrint "Formicand could not remove $INSTDIR\$R0"
      ; One-click uninstall turns silent after its prompts; still ask unless /S was given.
      ClearErrors
      ${GetParameters} $R1
      ${GetOptions} $R1 "/S" $R2
      ${If} ${Errors}
      ${AndIf} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" IDRETRY`
        ${Continue}
      ${EndIf}
      ; Keep the uninstall entry so the remaining files can still be removed.
      SetErrorLevel 1
      Quit
    ${Loop}
  !macroend
!endif
