; Atermio NSIS Installer Hooks
; Automatically terminates any lingering Atermio process before replacing binaries
; so manual upgrades never stall on file-lock prompts.

!macro NSIS_HOOK_PREINSTALL
  DetailPrint "Closing running instances of ${MAINBINARYNAME}..."
  nsExec::ExecToLog 'taskkill /IM "${MAINBINARYNAME}.exe" /T'
  Sleep 400
  nsExec::ExecToLog 'taskkill /F /IM "${MAINBINARYNAME}.exe" /T'
!macroend
