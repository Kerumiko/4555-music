' 4555: periodic uptime check, hidden (no console window).
Option Explicit
Dim fso, sh, toolsDir, rootDir, nodeExe
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
toolsDir = fso.GetParentFolderName(WScript.ScriptFullName)
rootDir = fso.GetParentFolderName(toolsDir)
nodeExe = "C:\Users\Angel\.workbuddy-ai\binaries\node\versions\22.23.4-6\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node"
sh.CurrentDirectory = rootDir
sh.Run """" & nodeExe & """ """ & toolsDir & "\uptime-guard.cjs""", 0, True
