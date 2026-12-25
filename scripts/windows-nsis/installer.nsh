; Import the upstream install/upgrade macros and specialize only offline 7z extraction.
!cd "${PROJECT_DIR}\node_modules\app-builder-lib\templates\nsis"
!include "${PROJECT_DIR}\node_modules\app-builder-lib\templates\nsis\include\installer.nsh"
!include "${PROJECT_DIR}\scripts\windows-setup\window.nsh"
!define FORMICAND_INSTALL_SECTION

!ifdef ZIP_COMPRESSION | APP_PACKAGE_URL | APP_BUILD_DIR | APP_32 | APP_ARM64
  ; Only the offline x64 installer splits its archive.
!else
  ; Keep the upstream uninstaller, signing and blockmap. Only replace the
  ; embedded x64 archive with two independently decodable parts.
  !macroundef x64_app_files
  !macro x64_app_files
    !tempfile FORMICAND_RUNTIME
    !tempfile FORMICAND_RESOURCES
    !system 'node "${PROJECT_DIR}\scripts\windows-nsis\split.mjs" "${APP_64}" "${FORMICAND_RUNTIME}" "${FORMICAND_RESOURCES}"' = 0
    File /oname=$PLUGINSDIR\runtime.7z "${FORMICAND_RUNTIME}"
    File /oname=$PLUGINSDIR\resources.7z "${FORMICAND_RESOURCES}"
    !delfile "${FORMICAND_RUNTIME}"
    !delfile "${FORMICAND_RESOURCES}"
  !macroend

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

  ; The install section removes the old version before it unpacks the new one. When Formicand moves
  ; to another folder, `decompress` below does that once the new files are complete.
  !macroundef uninstallOldVersion
  !macro uninstallOldVersion ROOT_KEY
    ${If} $formicandPrevious == ""
      ; Out of the folder, so that the uninstaller can rename it.
      SetOutPath "$PLUGINSDIR"
      Push "${ROOT_KEY}"
      Call uninstallOldVersion
    ${Else}
      ; Existing shortcuts are redirected at the end; upstream would create the missing ones again.
      StrCpy $keepShortcuts "true"
      StrCpy $R0 0
      ClearErrors
    ${EndIf}
  !macroend

  !macro formicandDiscardMove
    ${If} $formicandPrevious != ""
      SetOutPath "$PLUGINSDIR"
      RMDir /r "$INSTDIR"
    ${EndIf}
  !macroend

  !macro formicandRemovePrevious
    ${If} $formicandPrevious != ""
      SetOutPath "$PLUGINSDIR"
      Push SHELL_CONTEXT
      Call uninstallOldVersion
      ${If} $R0 != 0
        !insertmacro formicandSetupLog "Formicand could not leave $formicandPrevious ($R0)"
        ; The old version put its files back, so it stays installed there.
        StrCpy $R9 $R0
        !insertmacro formicandDiscardMove
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R9" /SD IDOK
        SetErrorLevel $R9
        Quit
      ${EndIf}
      ClearErrors
      SetOutPath "$INSTDIR"
    ${EndIf}
  !macroend

  !macroundef decompress
  !macro decompress
    !insertmacro formicandInstallPhase "Extracting Formicand..." "正在解压 Formicand…"
    ; Upgrades have already stopped running processes and uninstalled the old
    ; version. Only use the rename path if the destination is now provably empty.
    ${DirState} "$INSTDIR" $0
    StrCpy $2 "unavailable"
    ${If} $0 == 0
    ${AndIf} ${FileExists} "$WINDIR\Sysnative\tar.exe"
      ; Older system tar builds lack LZMA. Decode one small shipped file to
      ; stdout and check the exit code, including when no console is attached.
      ; Keep non-ASCII temporary paths out of tar's command line.
      SetOutPath "$PLUGINSDIR"
      nsExec::Exec '"$WINDIR\Sysnative\tar.exe" -xqOf runtime.7z LICENSE.electron.txt'
      Pop $2
      SetOutPath "$INSTDIR"
    ${EndIf}
    ${If} $2 == "0"
      !insertmacro formicandExtractStaged
      ${If} ${Errors}
        ; The previous version may already be gone. Retry both embedded
        ; archives without depending on PowerShell or the system tar.
        DetailPrint "Retrying Formicand extraction with the bundled 7z plugin."
        !insertmacro formicandSetupLog "Retrying Formicand extraction with the bundled 7z plugin."
        StrCpy $2 "retry"
        ClearErrors
      ${EndIf}
    ${EndIf}
    ${If} $2 != "0"
      ; With nothing in the way, as on a first install, unpack in place. Upstream
      ; unpacks to the temporary folder and copies every file from there, which
      ; writes the app twice. A failed attempt above may have left files behind.
      ${DirState} "$INSTDIR" $R3
      StrCpy $R2 "runtime"
      ${Do}
        ${If} $R3 == 0
          SetOutPath "$INSTDIR"
          Nsis7z::Extract "$PLUGINSDIR\$R2.7z"
        ${Else}
          ; Upstream uses fixed labels and one temporary output directory. Reuse
          ; the macro in a loop, clearing its output before copying the next part.
          !insertmacro extractUsing7za "$PLUGINSDIR\$R2.7z"
          RMDir /r "$PLUGINSDIR\7z-out"
        ${EndIf}
        ${If} $R2 == "resources"
          ${Break}
        ${EndIf}
        StrCpy $R2 "resources"
      ${Loop}
      ; Nsis7z can silently skip files. Never register an unusable install.
      IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 formicandInstallFailed
      IfFileExists "$INSTDIR\resources\app\desktop\main.cjs" formicandInstalled 0
      formicandInstallFailed:
        !insertmacro formicandSetupLog "Formicand's files are incomplete in $INSTDIR"
        !insertmacro formicandDiscardMove
        MessageBox MB_OK|MB_ICONSTOP "$(decompressionFailed)$\r$\n$INSTDIR" /SD IDOK
        SetErrorLevel 1
        Quit
      formicandInstalled:
    ${EndIf}
    !insertmacro formicandRemovePrevious
    !insertmacro formicandInstallPhase "Finishing installation..." "正在完成安装…"
  !macroend

  !macro formicandExtractStaged
    ; Staging under the destination keeps renames on one volume, including /D=.
    ; CreateDirectoryW succeeds only if this invocation owns the new directory.
    StrCpy $R2 "$INSTDIR\.formicand-installing"
    System::Call 'kernel32::CreateDirectoryW(w R2, p 0)i.r0'
    StrCmp $0 0 formicandRetry
    ; The legacy NSIS extractor silently skips files beyond MAX_PATH. The native
    ; Windows tar supports long member paths and returns an exit code on failure.
    File /oname=$PLUGINSDIR\extract.ps1 "${PROJECT_DIR}\scripts\windows-nsis\extract.ps1"
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\extract.ps1" -Stage "$R2"'
    Pop $0
    Pop $1
    ${If} $0 != "0"
      DetailPrint "Formicand extraction failed ($0): $1"
      !insertmacro formicandSetupLog "Formicand extraction failed ($0): $1"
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
    IfErrors formicandRetry formicandStageDone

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
    formicandRetry:
      SetErrors
    formicandStageDone:
  !macroend
!endif
