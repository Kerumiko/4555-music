' Скрытый запуск Cloudflare Quick Tunnel без окна PowerShell.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
toolsDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(toolsDir)
cfExe = sh.ExpandEnvironmentStrings("%CLOUDFLARED_EXE%")
If cfExe = "%CLOUDFLARED_EXE%" Or cfExe = "" Then cfExe = fso.GetParentFolderName(rootDir) & "\4555\deploy\cloudflared.exe"
sh.CurrentDirectory = rootDir
cmd = "cmd /c """ & cfExe & """ tunnel --url http://127.0.0.1:3000 > """ & toolsDir & "\tunnel-cf.log"" 2>&1"
sh.Run cmd, 0, False
