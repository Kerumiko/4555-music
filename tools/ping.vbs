' Скрытый пинг Render без PowerShell и без мелькания консоли.
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "D:\Projects\4555-new"
sh.Run """D:\programs\nide\node.exe"" ""D:\Projects\4555-new\tools\ping.cjs""", 0, True
