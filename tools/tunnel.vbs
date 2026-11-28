' Скрытый запуск хранителя туннеля без окна PowerShell/консоли.
' True = ждём завершения, иначе Планировщик убьёт дочерние процессы вместе с задачей.
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "D:\Projects\4555-new"
sh.Run """D:\programs\nide\node.exe"" ""D:\Projects\4555-new\tools\tunnel-keeper.cjs""", 0, True
