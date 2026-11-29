; On upgrade, remove only bundled resources that NSIS otherwise merges with the
; new payload. Keep the executable, installer settings, and all user data.
!macro NSIS_HOOK_PREINSTALL
  RMDir /r "$INSTDIR\web"
  RMDir /r "$INSTDIR\gateway"
  RMDir /r "$INSTDIR\node"
  Delete "$INSTDIR\build-manifest.json"
!macroend

; Remove only the Run value created by Fangcun. User data is intentionally
; left untouched by uninstallation.
!macro NSIS_HOOK_PREUNINSTALL
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Fangcun"
!macroend
