; Only the installer includes this wrapper. An empty, newly selected directory
; has no running installed binaries. Preserve the upstream check on upgrades,
; repairs, nonempty destinations and if anything appeared after customInit.
!macro customCheckAppRunning
  StrCpy $0 1
  ${If} $formicandFreshInstall == 1
    ; DirState returns -1 for both a missing directory and an enumeration error.
    ; Only skip the scan after enumerating the actual destination successfully.
    CreateDirectory "$INSTDIR"
    ${DirState} "$INSTDIR" $0
  ${EndIf}
  ${If} $0 != 0
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  ${EndIf}
!macroend

!include "${PROJECT_DIR}\node_modules\app-builder-lib\templates\nsis\installSection.nsh"
