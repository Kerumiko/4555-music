' Скрытый запуск локального агента глубокого досмотра (без окна консоли).
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "D:\Projects\4555-new"
node = "node.exe"
On Error Resume Next
sh.Run """" & node & """ ""D:\Projects\4555-new\tools\deep-agent.cjs""", 0, False
