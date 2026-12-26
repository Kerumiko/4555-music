' Переключение источника «4555 плеер» в OBS на актуальный ключ из .env.
' Запускать при открытом OBS: двойной клик по этому файлу.
' Если OBS ещё не открыт, окно останется висеть и скрипт подхватит OBS сам.
Dim nodeExe
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
nodeExe = "C:\Users\Angel\.workbuddy-ai\binaries\node\versions\22.23.4-6\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node"
sh.CurrentDirectory = root
sh.Run """" & nodeExe & """ """ & root & "\tools\obs-repoint.cjs""", 1, True
