' Скрытый пинг Render без PowerShell и без мелькания консоли.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
toolsDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(toolsDir)
sh.CurrentDirectory = rootDir
sh.Run "node """ & toolsDir & "\ping.cjs""", 0, True
