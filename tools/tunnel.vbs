' Скрытый запуск хранителя туннеля без окна PowerShell/консоли.
' True = ждём завершения, иначе Планировщик убьёт дочерние процессы вместе с задачей.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
toolsDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(toolsDir)
sh.CurrentDirectory = rootDir
sh.Run "node """ & toolsDir & "\tunnel-keeper.cjs""", 0, True
