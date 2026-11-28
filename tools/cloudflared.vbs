' Скрытый запуск Cloudflare Quick Tunnel без окна PowerShell.
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "D:\Projects\4555-new"
cmd = "cmd /c ""D:\Projects\4555\deploy\cloudflared.exe"" tunnel --url http://127.0.0.1:3000 > ""D:\Projects\4555-new\tools\tunnel-cf.log"" 2>&1"
sh.Run cmd, 0, False
