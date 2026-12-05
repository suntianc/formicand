; Import the upstream install/upgrade macros and specialize only offline 7z extraction.
!cd "${PROJECT_DIR}\node_modules\app-builder-lib\templates\nsis"
!include "${PROJECT_DIR}\node_modules\app-builder-lib\templates\nsis\include\installer.nsh"
!define FORMICAND_INSTALL_SECTION

!ifdef ZIP_COMPRESSION | APP_PACKAGE_URL | APP_BUILD_DIR
  ; Other archive formats keep their own upstream decompressor.
!else
  !macro formicandInstallPhase english chinese
    ${IfNot} ${Silent}
      FindWindow $0 "#32770" "" $hwndparent
      FindWindow $0 "#32770" "" $hwndparent $0
      GetDlgItem $0 $0 1000
      ${If} $LANGUAGE == ${LANG_SIMPCHINESE}
        SendMessage $0 ${WM_SETTEXT} 0 "STR:${chinese}"
      ${Else}
        SendMessage $0 ${WM_SETTEXT} 0 "STR:${english}"
      ${EndIf}
    ${EndIf}
  !macroend

  !macroundef decompress
  !macro decompress
    !insertmacro formicandInstallPhase "Extracting Formicand..." "正在解压 Formicand…"
    ; Recheck after the old-version handler and before creating a staging directory.
    ${DirState} "$INSTDIR" $0
    StrCpy $2 "unavailable"
    ${If} $formicandFreshInstall == 1
    ${AndIf} $0 == 0
    ${AndIf} ${FileExists} "$WINDIR\Sysnative\tar.exe"
      ; Older system tar builds lack LZMA. Decode one small shipped file to
      ; stdout and check the exit code, including when no console is attached.
      nsExec::Exec '"$WINDIR\Sysnative\tar.exe" -xqOf "$PLUGINSDIR\app-$packageArch.7z" LICENSE.electron.txt'
      Pop $2
    ${EndIf}
    ${If} $2 == "0"
      !insertmacro formicandExtractFresh
    ${Else}
      !insertmacro extractUsing7za "$PLUGINSDIR\app-$packageArch.7z"
    ${EndIf}
    !insertmacro formicandInstallPhase "Finishing installation..." "正在完成安装…"
  !macroend

  !macro formicandExtractFresh
    ; Staging under the destination keeps renames on one volume, including /D=.
    ; CreateDirectoryW succeeds only if this invocation owns the new directory.
    StrCpy $R2 "$INSTDIR\.formicand-installing"
    System::Call 'kernel32::CreateDirectoryW(w R2, p 0)i.r0'
    StrCmp $0 0 formicandInstallFailed
    ; The legacy NSIS extractor silently skips files beyond MAX_PATH. The native
    ; Windows tar supports long member paths and returns an exit code on failure.
    nsExec::ExecToStack '"$WINDIR\Sysnative\tar.exe" -xf "$PLUGINSDIR\app-$packageArch.7z" -C "$R2"'
    Pop $0
    Pop $1
    ${If} $0 != "0"
      DetailPrint "Formicand extraction failed ($0): $1"
      Goto formicandCleanStage
    ${EndIf}
    IfFileExists "$R2\${APP_EXECUTABLE_FILENAME}" 0 formicandCleanStage
    IfFileExists "$R2\resources\app\desktop\main.cjs" 0 formicandCleanStage
    SetOutPath "$INSTDIR"

    ; Move only the top-level entries. Track them until the whole tree is in place.
    Push ""
    FindFirst $R3 $R4 "$R2\*"
    ${DoWhile} $R4 != ""
      ${If} $R4 != "."
      ${AndIf} $R4 != ".."
        ClearErrors
        Rename "$R2\$R4" "$INSTDIR\$R4"
        IfErrors formicandRollBack
        Push $R4
      ${EndIf}
      FindNext $R3 $R4
    ${Loop}
    FindClose $R3
    ${Do}
      Pop $R4
    ${LoopUntil} $R4 == ""
    ClearErrors
    RMDir "$R2"
    IfErrors formicandInstallFailed formicandInstalled

    formicandRollBack:
      FindClose $R3
      ${Do}
        Pop $R4
        StrCmp $R4 "" formicandCleanStage
        Rename "$INSTDIR\$R4" "$R2\$R4"
      ${Loop}
    formicandCleanStage:
      SetOutPath "$INSTDIR"
      RMDir /r "$R2"
    formicandInstallFailed:
      MessageBox MB_OK|MB_ICONSTOP "$(decompressionFailed)$\r$\n$INSTDIR" /SD IDOK
      SetErrorLevel 1
      Quit
    formicandInstalled:
  !macroend
!endif
