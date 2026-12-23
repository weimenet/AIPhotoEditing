; AI 图层工作台 · NSIS 安装钩子
; 联网精简版与完整版共用：安装完成后运行依赖安装脚本。
;   - 完整版：runtime/python、runtime/codex 已随包安装，脚本检测到后直接跳过下载；
;   - 精简版：脚本按 resources 里锁定的清单联网下载 Python、Codex CLI，并检查 WebView2；
;             任一项失败都会被记录并继续，向导首次启动时给出缺失组件与手动安装入口。
!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "正在检测 Codex 代理连接并安装可选组件 (Python / Codex CLI / WebView2) ..."
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\installer\install-dependencies.ps1" -InstallDir "$INSTDIR"'
  Pop $0
  Pop $R9
  StrCmp $0 "0" aiphoto_deps_ok
  DetailPrint "部分可选组件未能下载或安装，首次启动时可在设置向导中查看缺失项并重试。"
  MessageBox MB_ICONINFORMATION|MB_OK "部分可选组件（Python / Codex CLI / WebView2）未能联网下载或安装。$\r$\n$\r$\n工作台仍会完成安装：本地编辑、保存与导出可以直接使用；首次启动时会在设置向导中列出缺失组件、受影响功能和手动安装入口，也可以在那里重试下载。"
  aiphoto_deps_ok:
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; 应用运行时会在退出时自行结束本机授权服务；这里无需额外清理。
!macroend
