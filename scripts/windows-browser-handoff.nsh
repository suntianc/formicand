!define FORMICAND_HANDOFF_DIR "$INSTDIR\resources\browser-handoff"

!macro customInstall
  ; An installer started from PowerShell 7 passes on its module path, which
  ; hides Windows PowerShell's own cmdlets such as Get-FileHash.
  System::Call 'kernel32::SetEnvironmentVariable(t "PSModulePath", p 0)'
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${FORMICAND_HANDOFF_DIR}\install.ps1" -InstalledApp'
  Pop $0 ; exit code, or "error" if PowerShell could not start
  Pop $1 ; diagnostic output
  ${If} $0 != "0"
    DetailPrint "Formicand browser host registration failed ($0): $1"
    ; Silent installs show nothing, so leave the reason where support and CI can read it.
    FileOpen $2 "$TEMP\Formicand-browser-host-error.log" w
    FileWrite $2 "($0) $1"
    FileClose $2
    MessageBox MB_OK|MB_ICONSTOP "Formicand browser host registration failed ($0).$\r$\n$1" /SD IDOK
    SetErrorLevel 1
    Quit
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
