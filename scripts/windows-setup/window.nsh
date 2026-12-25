; The window (window.cs) that Formicand's setup programs open when someone
; starts them by hand. Included by setup.nsi and, through electron-builder's
; include, by Formicand's own installer.
!ifndef FORMICAND_SETUP_WINDOW
!define FORMICAND_SETUP_WINDOW "formicand-setup-window.exe"

; A setup program started without a single argument shows the window, which
; installs by starting the same program again with /S. Any argument, as in an
; update (/S), a chosen folder (/D=) or a script, keeps to this program alone.
; Call it before the setup program takes its single-instance lock.
!macro formicandSetupWindow program products
  System::Call 'kernel32::GetCommandLineW() p.R0'
  System::Call 'shell32::CommandLineToArgvW(p R0, *i .R1) p.R0'
  System::Call 'kernel32::LocalFree(p R0)'
  ${If} $R1 == 1
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    File "/oname=${FORMICAND_SETUP_WINDOW}" "${program}"
    StrCpy $R0 ""
    ExecWait `"$PLUGINSDIR\${FORMICAND_SETUP_WINDOW}" "--setup=$EXEPATH" "--version=${VERSION}" ${products}` $R0
    ${If} $R0 == 0
    ${OrIf} $R0 == 1
      SetErrorLevel $R0
      Quit
    ${EndIf}
    ; The window did not open, so go on with this program's own pages.
    ClearErrors
  ${EndIf}
!macroend

; Adds a line to the log that the window offers when something did not install.
!macro formicandSetupLog text
  Push $R8
  Push $R9
  ReadEnvStr $R8 "FORMICAND_SETUP_LOG"
  ${If} $R8 != ""
    FileOpen $R9 $R8 a
    FileSeek $R9 0 END
    FileWriteUTF16LE $R9 `${text}$\r$\n`
    FileClose $R9
  ${EndIf}
  ClearErrors
  Pop $R9
  Pop $R8
!macroend
!endif
