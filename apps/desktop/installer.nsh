!macro customInstallMode
  StrCpy $isForceCurrentInstall 1
!macroend

!macro customCheckAppRunning
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${If} $R0 == 0
    IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 +2
    ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --installer-quit'
    StrCpy $R1 0
    ${Do}
      Sleep 250
      ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
      ${If} $R0 != 0
        ${ExitDo}
      ${EndIf}
      IntOp $R1 $R1 + 1
    ${LoopUntil} $R1 >= 48
    ${If} $R0 == 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "Quit Smart Monitor from its system tray, then run setup again." /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    ${IfNot} ${Silent}
      MessageBox MB_YESNO|MB_DEFBUTTON2|MB_ICONQUESTION "Erase local posts, watchlists, and saved sign-ins before uninstalling? Select No to keep them for a later installation." IDNO keepMonitorProfile
      System::Call 'kernel32::SetEnvironmentVariableW(w "MONITOR_PROFILE", p 0)'
      ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --erase-for-uninstall' $R0
      ${If} $R0 != 0
        MessageBox MB_OK|MB_ICONEXCLAMATION "Smart Monitor could not finish erasing the local profile. The app is still installed so you can retry."
        SetErrorLevel 2
        Quit
      ${EndIf}
      keepMonitorProfile:
    ${EndIf}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "local.smartmonitor.app"
  ${EndIf}
!macroend
