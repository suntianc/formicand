using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

/// Keeps a service installed by its install command running on Windows, without a window: started at login
/// (src/kit/install/windows.ts), it runs `current`, writes what that prints to service.log and starts it again
/// five seconds after it ends. The fifth start within two minutes of a version an update just put in place goes
/// back instead, with the command of the version before it, as run.sh does on a Mac.
///
/// It lives beside `current` as <product>.exe and is given the program's command line inside the app folder.
/// keeper.pid is there while it runs, and `stop` asks it to end: "now" ends the service too, anything else
/// waits for whoever asked to have ended that.
static class Keeper
{
    const long LogBytes = 8 * 1024 * 1024;
    static readonly string root = Path.GetDirectoryName(System.Reflection.Assembly.GetExecutingAssembly().Location);
    static readonly string stop = Path.Combine(root, "stop");
    static readonly string log = Path.Combine(root, "service.log");
    static readonly string starts = Path.Combine(root, "starts");
    static readonly object gate = new object();
    static string entry;

    static string Node(string link) { return Path.Combine(root, link, "node", "node.exe"); }
    static string Entry(string link) { return Path.Combine(root, link, "app", entry); }

    static void Log(string line)
    {
        lock (gate)
            try { File.AppendAllText(log, line + Environment.NewLine, new UTF8Encoding(false)); }
            // Someone else holds the log for a moment; the line is dropped.
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
    }

    /// Starts one of the program's commands; `said` is set once all it prints has been written down.
    static Process Run(string link, string command, CountdownEvent said)
    {
        var info = new ProcessStartInfo(Node(link), "\"" + Entry(link) + "\" " + command)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
            // A folder inside `current` would keep the version there from being removed.
            WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
        };
        info.EnvironmentVariables["SERVICE_KEEPER"] = Path.GetFileNameWithoutExtension(
            System.Reflection.Assembly.GetExecutingAssembly().Location);
        var process = new Process { StartInfo = info };
        DataReceivedEventHandler write = (sender, e) => { if (e.Data != null) Log(e.Data); else said.Signal(); };
        process.OutputDataReceived += write;
        process.ErrorDataReceived += write;
        process.Start();
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        return process;
    }

    /// Whether this is the fifth start within two minutes, counting only while an update keeps the way back.
    static bool KeepsFailing()
    {
        if (!File.Exists(Node("previous")))
        {
            File.Delete(starts);
            return false;
        }
        var recent = new List<string>();
        var since = DateTime.UtcNow.AddMinutes(-2).Ticks;
        long at;
        if (File.Exists(starts))
            foreach (var line in File.ReadAllLines(starts))
                if (long.TryParse(line, out at) && at > since) recent.Add(line);
        recent.Add(DateTime.UtcNow.Ticks.ToString());
        File.WriteAllLines(starts, recent.ToArray());
        return recent.Count >= 5;
    }

    static void GoBack()
    {
        File.Delete(starts);
        try
        {
            using (var process = Run("previous", "rollback", new CountdownEvent(2))) process.WaitForExit();
        }
        catch (System.ComponentModel.Win32Exception error)
        {
            Log("无法退回上一版：" + error.Message);
        }
    }

    /// Runs the service until it ends. False once it should not be started again.
    static bool Serve()
    {
        Process process;
        var said = new CountdownEvent(2);
        try
        {
            process = Run("current", "serve", said);
        }
        catch (System.ComponentModel.Win32Exception error)
        {
            Log("无法启动服务：" + error.Message);
            return !File.Exists(stop);
        }
        using (process)
        {
            DateTime? asked = null;
            while (!process.WaitForExit(250))
            {
                if (!File.Exists(stop)) continue;
                if (asked == null) asked = DateTime.UtcNow;
                if (!EndNow() && (DateTime.UtcNow - asked.Value).TotalSeconds < 75) continue;
                // Either says that it is ending on its own already.
                try { process.Kill(); }
                catch (InvalidOperationException) { }
                catch (System.ComponentModel.Win32Exception) { }
            }
            // The rest of what it printed; what it left at work may hold its output open.
            said.Wait(2000);
            return !File.Exists(stop);
        }
    }

    static bool EndNow()
    {
        try { return File.ReadAllText(stop).Trim() == "now"; }
        // Still being written.
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    /// Once the log is this long the next start begins another, and keeps this one as the last.
    static void TurnLog()
    {
        if (!File.Exists(log) || new FileInfo(log).Length <= LogBytes) return;
        File.Delete(log + ".1");
        File.Move(log, log + ".1");
    }

    /// Does what the service can start without; a file that someone else holds is left for the next time.
    static void Try(Action step)
    {
        try { step(); }
        catch (IOException error) { Log(error.Message); }
        catch (UnauthorizedAccessException error) { Log(error.Message); }
    }

    static int Main(string[] args)
    {
        if (args.Length != 1) return 2;
        entry = args[0];
        FileStream mine;
        try
        {
            mine = new FileStream(Path.Combine(root, "keeper.pid"), FileMode.Create, FileAccess.Write,
                FileShare.Read, 64, FileOptions.DeleteOnClose);
        }
        // Another one keeps it running already, as when Windows started one before anyone logged in.
        catch (IOException) { return 0; }
        using (mine)
        {
            var pid = Encoding.ASCII.GetBytes(Process.GetCurrentProcess().Id.ToString());
            mine.Write(pid, 0, pid.Length);
            mine.Flush();
            File.Delete(stop);
            for (;;)
            {
                Try(TurnLog);
                Try(() => { if (KeepsFailing()) GoBack(); });
                if (!Serve()) break;
                for (var waited = 0; waited < 20 && !File.Exists(stop); waited++) Thread.Sleep(250);
                if (File.Exists(stop)) break;
            }
        }
        // Gone once it has ended, which is what whoever asked waits for.
        File.Delete(stop);
        return 0;
    }
}
