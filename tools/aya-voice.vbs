' 4555: голосовой мост Аи (Piper TTS). Свёрнутое окно python.exe нужно,
' чтобы OBS мог ловить голос как «Захват звука приложения».
Option Explicit
Dim fso, sh, toolsDir, py
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
toolsDir = fso.GetParentFolderName(WScript.ScriptFullName)
py = "C:\Users\Angel\AppData\Local\Programs\Python\Python312\python.exe"
sh.CurrentDirectory = toolsDir
sh.Run """" & py & """ """ & toolsDir & "\aya-voice.py""", 2, False
