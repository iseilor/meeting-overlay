# Сбрасывает «залипшие» кнопки мыши: Windows иногда считает кнопку нажатой после сна/пробуждения.
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class M { [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, UIntPtr e); }
"@
foreach ($up in 0x0004, 0x0010, 0x0040, 0x0100) { [M]::mouse_event($up, 0, 0, 0, [UIntPtr]::Zero) }  # LEFTUP, RIGHTUP, MIDDLEUP, XUP
