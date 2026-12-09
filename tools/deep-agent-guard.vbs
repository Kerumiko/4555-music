' 4555: silently restart the local deep-check agent if it is not running.
' Intended to be launched by Task Scheduler; wscript never shows a console.
Option Explicit
Dim fso, sh, svc, procs, p, cmd, running, here, root
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
here = fso.GetParentFolderName(WScript.ScriptFullName)
root = fso.GetParentFolderName(here)
Set svc = GetObject("winmgmts:\\.\root\cimv2")
Set procs = svc.ExecQuery("SELECT CommandLine FROM Win32_Process WHERE Name='node.exe'")
running = False
For Each p In procs
  cmd = ""
  If Not IsNull(p.CommandLine) Then cmd = LCase(p.CommandLine)
  If InStr(cmd, "deep-agent.cjs") > 0 Then running = True
Next
If Not running Then
  sh.CurrentDirectory = root
  sh.Run """C:\Windows\System32\wscript.exe"" """ & here & "\deep-agent.vbs""", 0, False
End If
