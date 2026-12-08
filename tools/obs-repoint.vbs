' Переключение источника «4555 плеер» в OBS на актуальный ключ из .env.
' Запускать при открытом OBS: двойной клик по этому файлу.
' Если OBS ещё не открыт, окно останется висеть и скрипт подхватит OBS сам.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
sh.CurrentDirectory = root
sh.Run "node """ & root & "\tools\obs-repoint.cjs""", 1, True
