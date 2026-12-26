' Скрытый запуск агента obs-tunnel без окна консоли.
' False = не ждём завершения: wscript сразу выходит, а node живёт сам.
Dim nodeExe
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
toolsDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(toolsDir)
nodeExe = "C:\Users\Angel\.workbuddy-ai\binaries\node\versions\22.23.4-6\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node"
sh.CurrentDirectory = rootDir
sh.Run """" & nodeExe & """ """ & toolsDir & "\obs-tunnel.cjs""", 0, False
