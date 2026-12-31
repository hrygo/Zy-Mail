; Optional NSIS post-install hook for silent desktop updates.
; Normal quit-time silent updates run with `/S /UPDATE /NORESTART` and stay closed.
; User-initiated "Restart to update" additionally passes `/RELAUNCH`.
!include "FileFunc.nsh"

!macro NSIS_HOOK_POSTINSTALL
  IfSilent 0 zymail_postinstall_done
    ${GetParameters} $R0
    ${GetOptions} $R0 "/RELAUNCH" $R1
    IfErrors zymail_postinstall_done
      Exec '"$INSTDIR\${MAINBINARYNAME}.exe"'
  zymail_postinstall_done:
!macroend
