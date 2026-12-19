using System;
using System.Diagnostics;
using System.IO;

// Configured as Termius' "Local Terminal Path" on Windows.
// A queued launch script (written by the session hub) runs once, then the tab
// stays open as a normal PowerShell session. Without a pending item it behaves
// exactly like a normal PowerShell local terminal.
internal static class Program
{
    private static readonly TimeSpan QueueLifetime = TimeSpan.FromMinutes(5);

    private static int Main(string[] args)
    {
        string root = Environment.GetEnvironmentVariable("HUB_TERMIUS_DIR");
        if (string.IsNullOrEmpty(root))
        {
            root = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "ClaudeSessionHub",
                "termius");
        }
        root = Path.GetFullPath(root);

        string script = ClaimQueuedScript(root);
        string arguments = "-NoLogo";
        if (script != null)
        {
            arguments = "-NoProfile -NoExit -ExecutionPolicy Bypass -File \"" + script.Replace("\"", "") + "\"";
        }

        try
        {
            ProcessStartInfo info = new ProcessStartInfo("powershell.exe", arguments);
            info.UseShellExecute = false;
            info.WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            using (Process child = Process.Start(info))
            {
                if (child == null) return 1;
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch
        {
            return 1;
        }
    }

    private static string ClaimQueuedScript(string root)
    {
        string queue = Path.Combine(root, "queue.txt");
        try
        {
            if (!File.Exists(queue)) return null;
            DateTime written = File.GetLastWriteTimeUtc(queue);
            if (DateTime.UtcNow - written > QueueLifetime)
            {
                TryDelete(queue);
                return null;
            }

            // Exactly one local terminal may claim a pending launch.
            string claimed = queue + "." + Process.GetCurrentProcess().Id + ".claimed";
            try
            {
                File.Move(queue, claimed);
            }
            catch
            {
                return null;
            }

            try
            {
                string candidate = File.ReadAllText(claimed).Trim();
                if (candidate.Length == 0) return null;
                string scriptsDir = Path.GetFullPath(Path.Combine(root, "scripts")) + Path.DirectorySeparatorChar;
                string full = Path.GetFullPath(candidate);
                if (!full.StartsWith(scriptsDir, StringComparison.OrdinalIgnoreCase)) return null;
                if (!File.Exists(full)) return null;
                return full;
            }
            finally
            {
                TryDelete(claimed);
            }
        }
        catch
        {
            return null;
        }
    }

    private static void TryDelete(string path)
    {
        try
        {
            if (File.Exists(path)) File.Delete(path);
        }
        catch
        {
        }
    }
}
