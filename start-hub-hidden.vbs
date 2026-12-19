Option Explicit
' Starts the local session hub without a console window. Safe to run repeatedly:
' if the service is already answering on 127.0.0.1:4317, it exits immediately.

Dim sh, fso, root, nodeExe, npmCmd, serverJs, q
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
q = Chr(34)

root = fso.GetParentFolderName(WScript.ScriptFullName)
serverJs = root & "\dist\server\src\server\index.js"

Function ServiceIsUp()
  Dim req
  On Error Resume Next
  Set req = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  req.setTimeouts 300, 300, 300, 700
  req.Open "GET", "http://127.0.0.1:4317/api/bootstrap", False
  req.Send
  If Err.Number = 0 Then
    ServiceIsUp = (req.Status = 200)
  Else
    ServiceIsUp = False
  End If
  On Error GoTo 0
End Function

If ServiceIsUp() Then WScript.Quit 0

nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then nodeExe = "node.exe"

' First run after code changes: build once, still hidden.
If Not fso.FileExists(serverJs) Then
  npmCmd = "C:\Program Files\nodejs\npm.cmd"
  If fso.FileExists(npmCmd) Then
    sh.CurrentDirectory = root
    sh.Run "cmd.exe /d /c " & q & q & npmCmd & q & " run build" & q, 0, True
  End If
End If

If Not fso.FileExists(serverJs) Then WScript.Quit 1

sh.CurrentDirectory = root
sh.Run q & nodeExe & q & " " & q & serverJs & q, 0, False
