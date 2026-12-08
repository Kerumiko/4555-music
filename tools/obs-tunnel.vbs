' Скрытый запуск агента obs-tunnel без окна консоли.
' False = не ждём завершения: wscript сразу выходит, а node живёт сам.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
toolsDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(toolsDir)
sh.CurrentDirectory = rootDir
sh.Run "node """ & toolsDir & "\obs-tunnel.cjs""", 0, False
