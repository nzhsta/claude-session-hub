using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

// Brings the existing Termius window to the foreground. With --open-local it
// also sends Ctrl+L (the "New Local Terminal" shortcut) after confirming that
// Termius itself owns the foreground window. It never types commands; the
// queued script is executed by the bridge configured as Termius' local shell.
internal static class Program
{
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern uint MapVirtualKey(uint code, uint type);
    [DllImport("user32.dll")] private static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);

    private const int SW_SHOW = 5;
    private const int SW_RESTORE = 9;
    private const uint KEYUP = 2;
    private const uint GA_ROOT = 2;
    private const byte VK_CONTROL = 0x11;
    private const byte VK_L = 0x4C;
    private const byte VK_MENU = 0x12;

    private static bool ForegroundIs(uint targetPid)
    {
        IntPtr fg = GetForegroundWindow();
        if (fg == IntPtr.Zero) return false;
        uint pid;
        GetWindowThreadProcessId(fg, out pid);
        if (pid == targetPid) return true;
        IntPtr root = GetAncestor(fg, GA_ROOT);
        if (root == IntPtr.Zero) return false;
        uint rootPid;
        GetWindowThreadProcessId(root, out rootPid);
        return rootPid == targetPid;
    }

    private static int Main(string[] args)
    {
        bool sendShortcut = args.Length > 0 && args[0] == "--open-local";
        IntPtr hwnd = IntPtr.Zero;
        uint pid = 0;

        // The app may have just been started; wait for its main window.
        for (int i = 0; i < 100 && hwnd == IntPtr.Zero; i++)
        {
            foreach (Process p in Process.GetProcessesByName("Termius"))
            {
                try
                {
                    if (p.MainWindowHandle != IntPtr.Zero)
                    {
                        hwnd = p.MainWindowHandle;
                        pid = (uint)p.Id;
                        break;
                    }
                }
                catch
                {
                }
            }
            if (hwnd == IntPtr.Zero) Thread.Sleep(120);
        }
        if (hwnd == IntPtr.Zero) return 2;

        if (!ForegroundIs(pid))
        {
            ShowWindowAsync(hwnd, IsIconic(hwnd) ? SW_RESTORE : SW_SHOW);
            IntPtr fg = GetForegroundWindow();
            uint ignored;
            uint fgThread = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, out ignored);
            uint targetThread = GetWindowThreadProcessId(hwnd, out ignored);
            uint me = GetCurrentThreadId();
            bool attachedFg = fgThread != 0 && AttachThreadInput(me, fgThread, true);
            bool attachedTarget = targetThread != 0 && targetThread != fgThread && AttachThreadInput(me, targetThread, true);

            // Tapping Alt releases Windows' foreground lock in the common case.
            keybd_event(VK_MENU, 0, 0, UIntPtr.Zero);
            keybd_event(VK_MENU, 0, KEYUP, UIntPtr.Zero);
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);

            if (attachedTarget) AttachThreadInput(me, targetThread, false);
            if (attachedFg) AttachThreadInput(me, fgThread, false);
            for (int i = 0; i < 30 && !ForegroundIs(pid); i++) Thread.Sleep(80);
        }

        if (!ForegroundIs(pid)) return 3;
        if (!sendShortcut) return 0;

        Thread.Sleep(150);
        // Re-check right before sending: keyboard input must only go to Termius.
        if (!ForegroundIs(pid)) return 4;

        byte ctrlScan = (byte)MapVirtualKey(VK_CONTROL, 0);
        byte lScan = (byte)MapVirtualKey(VK_L, 0);
        keybd_event(VK_CONTROL, ctrlScan, 0, UIntPtr.Zero);
        Thread.Sleep(90);
        keybd_event(VK_L, lScan, 0, UIntPtr.Zero);
        Thread.Sleep(60);
        keybd_event(VK_L, lScan, KEYUP, UIntPtr.Zero);
        keybd_event(VK_CONTROL, ctrlScan, KEYUP, UIntPtr.Zero);
        return 0;
    }
}
