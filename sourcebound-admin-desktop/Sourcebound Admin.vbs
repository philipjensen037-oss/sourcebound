' Sourcebound Admin launcher: starts the local dashboard server hidden and opens it in an Edge app window.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
node = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(node) Then node = "node"
sh.CurrentDirectory = dir
sh.Run """" & node & """ """ & dir & "\server.mjs""", 0, False
