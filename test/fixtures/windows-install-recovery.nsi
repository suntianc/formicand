; Run only the production extraction step after the old version has been removed.
Unicode true
RequestExecutionLevel user
SilentInstall silent
Name "Formicand recovery test"
OutFile "${FIXTURE}\recovery.exe"
InstallDir "${FIXTURE}\installed"
!define PRODUCT_NAME "Formicand"
!define APP_EXECUTABLE_FILENAME "Formicand.exe"
!define LANG_SIMPCHINESE 2052
!addincludedir "${PROJECT_DIR}\node_modules\app-builder-lib\templates\nsis\include"
!addplugindir "${PLUGINS}"
!include LogicLib.nsh
!include FileFunc.nsh
!include WinMessages.nsh
!include "${PROJECT_DIR}\scripts\windows-nsis\installer.nsh"
LangString decompressionFailed 1033 "Extraction failed"
LangString appCannotBeClosed 1033 "File in use"

; The test supplies a failing extract.ps1 and two intact 7z archives.
!undef PROJECT_DIR
!define PROJECT_DIR "${FIXTURE}"
Section
  InitPluginsDir
  SetOutPath "$INSTDIR"
  File "/oname=$PLUGINSDIR\runtime.7z" "${FIXTURE}\runtime.7z"
  File "/oname=$PLUGINSDIR\resources.7z" "${FIXTURE}\resources.7z"
  !insertmacro decompress
  ; Prove this was recovery, not a machine that skipped the fast path.
  IfFileExists "$PLUGINSDIR\attempted" +2 0
    SetErrorLevel 9
SectionEnd
