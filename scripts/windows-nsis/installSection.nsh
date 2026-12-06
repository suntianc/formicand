; Only the installer includes this wrapper. An empty, newly selected directory
; has no running installed binaries. Stop this installation's processes on
; upgrades, repairs, nonempty destinations and if anything appeared after customInit.
!macro customCheckAppRunning
  StrCpy $0 1
  ${If} $formicandFreshInstall == 1
    ; DirState returns -1 for both a missing directory and an enumeration error.
    ; Only skip the scan after enumerating the actual destination successfully.
    CreateDirectory "$INSTDIR"
    ${DirState} "$INSTDIR" $0
  ${EndIf}
  ${If} $0 != 0
    ; Upstream declares $pid for its own check when this macro is defined this late.
    ${GetProcessInfo} 0 $pid $1 $2 $3 $4
    !insertmacro formicandStopInstalledProcesses $pid
  ${EndIf}
!macroend

!include "${PROJECT_DIR}\node_modules\app-builder-lib\templates\nsis\installSection.nsh"
