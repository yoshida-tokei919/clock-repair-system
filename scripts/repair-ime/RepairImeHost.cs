// Compile as a .NET Framework Windows application. Chromium supplies framed stdin/stdout.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

internal static class RepairImeHost
{
    private const uint WM_IME_CONTROL = 0x0283;
    private const uint IMC_GETOPENSTATUS = 5;
    private const uint IMC_SETOPENSTATUS = 6;
    private const uint SMTO_ABORTIFHUNG = 2;
    private const uint GA_ROOT = 2;
    private static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

    [StructLayout(LayoutKind.Sequential)]
    private struct GuiThreadInfo
    {
        public uint cbSize;
        public uint flags;
        public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
        public RECT rcCaret;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int left, top, right, bottom; }

    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] private static extern bool GetGUIThreadInfo(uint threadId, ref GuiThreadInfo info);
    [DllImport("user32.dll")] private static extern IntPtr GetKeyboardLayout(uint threadId);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("imm32.dll")] private static extern IntPtr ImmGetDefaultIMEWnd(IntPtr hwnd);
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, IntPtr wParam,
        IntPtr lParam, uint flags, uint timeout, out IntPtr result);

    private static long NowMs() { return (long)(DateTime.UtcNow - Epoch).TotalMilliseconds; }

    private static bool TryRead(Stream input, out Dictionary<string, object> request)
    {
        request = null;
        byte[] length = new byte[4];
        if (ReadExact(input, length, 4) != 4) return false;
        uint size = BitConverter.ToUInt32(length, 0);
        if (size == 0 || size > 512) return false;
        byte[] bytes = new byte[size];
        if (ReadExact(input, bytes, (int)size) != size) return false;
        try { request = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(
            new UTF8Encoding(false, true).GetString(bytes)); }
        catch { return false; }
        return request != null;
    }

    private static int ReadExact(Stream input, byte[] bytes, int count)
    {
        int total = 0;
        while (total < count)
        {
            int n = input.Read(bytes, total, count - total);
            if (n <= 0) break;
            total += n;
        }
        return total;
    }

    private static bool SendImeCommand(IntPtr ime, uint command, bool desired, out bool actual)
    {
        actual = false;
        IntPtr result;
        if (SendMessageTimeout(ime, WM_IME_CONTROL, (IntPtr)command,
            desired ? (IntPtr)1 : IntPtr.Zero, SMTO_ABORTIFHUNG, 100, out result) == IntPtr.Zero)
            return false;
        actual = result != IntPtr.Zero;
        return true;
    }

    private static bool StillFocused(IntPtr foreground, uint thread, IntPtr focus, long deadline)
    {
        if (NowMs() > deadline || GetForegroundWindow() != foreground) return false;
        GuiThreadInfo latest = new GuiThreadInfo();
        latest.cbSize = (uint)Marshal.SizeOf(typeof(GuiThreadInfo));
        return GetGUIThreadInfo(thread, ref latest) && latest.hwndFocus == focus &&
            GetAncestor(latest.hwndFocus, GA_ROOT) == foreground;
    }

    private static string ProcessRequest(Dictionary<string, object> request)
    {
        if (request.Count != 2 || !request.ContainsKey("mode") || !request.ContainsKey("deadlineMs"))
            return "invalid_request";
        string mode = request["mode"] as string;
        if (mode != "ascii" && mode != "japanese") return "invalid_request";
        long deadline;
        try { deadline = Convert.ToInt64(request["deadlineMs"]); }
        catch { return "invalid_request"; }
        if (deadline < NowMs() || deadline - NowMs() > 500) return "expired";

        IntPtr foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero) return "unsupported";
        uint pid;
        uint thread = GetWindowThreadProcessId(foreground, out pid);
        if (pid == 0 || thread == 0) return "unsupported";
        try
        {
            using (Process process = Process.GetProcessById((int)pid))
                if (!string.Equals(process.ProcessName, "msedge", StringComparison.OrdinalIgnoreCase))
                    return "unsupported";
        }
        catch { return "unsupported"; }
        GuiThreadInfo info = new GuiThreadInfo();
        info.cbSize = (uint)Marshal.SizeOf(typeof(GuiThreadInfo));
        if (!GetGUIThreadInfo(thread, ref info) || info.hwndFocus == IntPtr.Zero ||
            GetAncestor(info.hwndFocus, GA_ROOT) != foreground) return "unsupported";
        uint focusPid;
        uint focusThread = GetWindowThreadProcessId(info.hwndFocus, out focusPid);
        if (focusPid != pid || focusThread == 0) return "unsupported";
        // Japanese HKL primary language ID. Other layouts are deliberately untouched.
        if (((long)GetKeyboardLayout(focusThread) & 0x3ff) != 0x11) return "unsupported";
        IntPtr ime = ImmGetDefaultIMEWnd(info.hwndFocus);
        if (ime == IntPtr.Zero || !StillFocused(foreground, thread, info.hwndFocus, deadline))
            return "unsupported";
        bool current;
        if (!SendImeCommand(ime, IMC_GETOPENSTATUS, false, out current)) return "unsupported";
        bool desired = mode == "japanese";
        if (current != desired)
        {
            if (!StillFocused(foreground, thread, info.hwndFocus, deadline)) return "unsupported";
            bool ignored;
            if (!SendImeCommand(ime, IMC_SETOPENSTATUS, desired, out ignored)) return "unsupported";
        }
        bool actual;
        if (!StillFocused(foreground, thread, info.hwndFocus, deadline)) return "unsupported";
        if (!SendImeCommand(ime, IMC_GETOPENSTATUS, false, out actual)) return "unsupported";
        return actual == desired && StillFocused(foreground, thread, info.hwndFocus, deadline)
            ? "ok" : "unsupported";
    }

    private static void Main()
    {
        try
        {
            Stream input = Console.OpenStandardInput();
            Stream output = Console.OpenStandardOutput();
            Dictionary<string, object> request;
            string status = TryRead(input, out request) ? ProcessRequest(request) : "invalid_request";
            byte[] payload = Encoding.UTF8.GetBytes("{\"status\":\"" + status + "\"}");
            byte[] length = BitConverter.GetBytes((uint)payload.Length);
            output.Write(length, 0, length.Length);
            output.Write(payload, 0, payload.Length);
            output.Flush();
        }
        catch { /* No UI or fallback channel. */ }
    }
}
