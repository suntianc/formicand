!define FORMICAND_HANDOFF_DIR "$INSTDIR\resources\browser-handoff"

!macro customInstall
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${FORMICAND_HANDOFF_DIR}\install.ps1" -InstalledApp'
  Pop $0 ; exit code, or "error" if PowerShell could not start
  Pop $1 ; diagnostic output
  ${If} $0 != "0"
    DetailPrint "Formicand browser host registration failed ($0): $1"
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
