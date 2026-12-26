' Скрытый запуск локального агента глубокого досмотра (без окна консоли).
Dim fso, sh, nodeExe
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
nodeExe = "C:\Users\Angel\.workbuddy-ai\binaries\node\versions\22.23.4-6\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "D:\programs\nide\node.exe"
sh.CurrentDirectory = "D:\Projects\4555-new"
sh.Run """" & nodeExe & """ ""D:\Projects\4555-new\tools\deep-agent.cjs""", 0, False
