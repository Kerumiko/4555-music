' 4555: periodic uptime check, hidden (no console window).
Option Explicit
Dim fso, sh, toolsDir, rootDir
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
toolsDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(toolsDir)
sh.CurrentDirectory = rootDir
sh.Run "node """ & toolsDir & "\uptime-guard.cjs""", 0, True
