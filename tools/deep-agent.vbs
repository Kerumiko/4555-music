' Скрытый запуск локального агента глубокого досмотра (без окна консоли).
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "D:\Projects\4555-new"
sh.Run """D:\programs\nide\node.exe"" ""D:\Projects\4555-new\tools\deep-agent.cjs""", 0, False
