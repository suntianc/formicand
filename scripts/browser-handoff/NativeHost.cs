using System;
using System.IO;
using System.IO.Pipes;
using System.Diagnostics;
using System.Collections.Generic;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

// Native Messaging is launched by Chrome/Edge with inherited binary stdio.
// The host only discovers this Windows user's live receivers and relays one pipe.
internal static class NativeHost {
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly string DirectoryPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "sessions");
    static readonly Stream Output = Console.OpenStandardOutput();
    sealed class Registration { public bool automatic { get; set; } public string label { get; set; } public string key { get; set; } public int pid { get; set; } public long startedAt { get; set; } }
    sealed class Request { public string type { get; set; } public string id { get; set; } public string version { get; set; } public bool sidebars { get; set; } }
    sealed class Contact { public string selected { get; set; } }
    static void RecordContact(Request request) {
        Version valid;
        if (!Version.TryParse(request.version, out valid)) return;
        string file = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "extension-contact.json");
        string temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try {
            string selected = request.id;
            if (selected == null && File.Exists(file)) selected = Json.Deserialize<Contact>(File.ReadAllText(file)).selected;
            File.WriteAllText(temp, Json.Serialize(new { version = request.version, seenAt = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"), selected }));
            if (File.Exists(file)) File.Replace(temp, file, null); else File.Move(temp, file);
        } catch (IOException) { /* Another host may be updating diagnostic metadata. */ }
          finally { if (File.Exists(temp)) File.Delete(temp); }
    }
    static byte[] ReadExact(Stream input, int count) {
        byte[] buffer = new byte[count];
        for (int offset = 0; offset < count;) {
            int read = input.Read(buffer, offset, count - offset);
            if (read == 0) throw new EndOfStreamException();
            offset += read;
        }
        return buffer;
    }
    static byte[] ReadFrame(Stream input) {
        int length = BitConverter.ToInt32(ReadExact(input, 4), 0);
        if (length < 1 || length > 262144) throw new InvalidDataException();
        return ReadExact(input, length);
    }
    static void Send(Stream output, object value) {
        byte[] body = Encoding.UTF8.GetBytes(Json.Serialize(value));
        output.Write(BitConverter.GetBytes(body.Length), 0, 4);
        output.Write(body, 0, body.Length);
        output.Flush();
    }
    static Registration Find(string id, bool sidebar = false) {
        Guid valid;
        if (!Guid.TryParseExact(id, "D", out valid)) return null;
        var record = new FileInfo(Path.Combine(DirectoryPath, (sidebar ? "sidebar-" : "") + valid.ToString("D") + ".json"));
        if (!record.Exists || record.Length > 4096) return null;
        try {
            var value = Json.Deserialize<Registration>(File.ReadAllText(record.FullName));
            if (value == null || value.pid < 1 || String.IsNullOrEmpty(value.label) || !Guid.TryParseExact(value.key, "D", out valid)) return null;
            using (var owner = Process.GetProcessById(value.pid)) {
                long epoch = (owner.StartTime.ToUniversalTime().Ticks - 621355968000000000L) / TimeSpan.TicksPerMillisecond;
                if (owner.HasExited || Math.Abs(epoch - value.startedAt) > 5000) return null;
            }
            return value;
        } catch (ArgumentException) { return null; }
          catch (InvalidOperationException) { return null; }
          catch (IOException) { return null; }
          catch (System.ComponentModel.Win32Exception) { return null; }
    }
    static List<object> Receivers() {
        var tasks = new List<object>();
        if (Directory.Exists(DirectoryPath)) foreach (var file in Directory.EnumerateFiles(DirectoryPath, "*.json")) {
            var id = Path.GetFileNameWithoutExtension(file);
            var entry = Find(id);
            if (entry != null && entry.automatic) tasks.Add(new { id, label = entry.label });
        }
        return tasks;
    }
    static List<string> Sidebars() {
        var panels = new List<string>();
        foreach (var file in Directory.EnumerateFiles(DirectoryPath, "sidebar-*.json")) {
            var id = Path.GetFileNameWithoutExtension(file).Substring(8);
            if (Find(id, true) != null) panels.Add(id);
        }
        panels.Sort();
        return panels;
    }
    // Registration is published by atomic rename. Rescan after notifications, including buffer overflow.
    static void Watch(Stream input, Request request) {
        Directory.CreateDirectory(DirectoryPath);
        using (var changed = new AutoResetEvent(false))
        using (var watcher = new FileSystemWatcher(DirectoryPath, "*.json")) {
            watcher.NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite;
            watcher.Created += (s,e) => changed.Set();
            watcher.Changed += (s,e) => changed.Set();
            watcher.Deleted += (s,e) => changed.Set();
            watcher.Renamed += (s,e) => changed.Set();
            watcher.Error += (s,e) => changed.Set();
            watcher.EnableRaisingEvents = true;
            var closed = Task.Run(() => input.ReadByte());
            var signals = new WaitHandle[]{((IAsyncResult)closed).AsyncWaitHandle, changed};
            RecordContact(request);
            do {
                if (request.sidebars) Send(Output, new { type = "receivers", tasks = Receivers(), sidebars = Sidebars() });
                else Send(Output, new { type = "receivers", tasks = Receivers() });
            } while (WaitHandle.WaitAny(signals) == 1);
        }
    }
    public static int Main() {
        try {
            var input = Console.OpenStandardInput();
            var request = Json.Deserialize<Request>(Encoding.UTF8.GetString(ReadFrame(input)));
            if (request.type == "watch") { Watch(input, request); return 0; }
            if (request.type != "connect" && request.type != "sidebar") throw new InvalidDataException();
            var target = Find(request.id, request.type == "sidebar");
            if (target == null) throw new InvalidDataException();
            using (var pipe = new NamedPipeClientStream(".", "formicand-browser-" + request.id, PipeDirection.InOut, PipeOptions.Asynchronous)) {
                pipe.Connect(2500);
                if (request.type == "connect") RecordContact(request);
                Send(pipe, new { key = target.key });
                var fromBrowser = Task.Run(() => input.CopyTo(pipe));
                var toBrowser = Task.Run(() => pipe.CopyTo(Output));
                Task.WaitAny(fromBrowser, toBrowser);
            }
            return 0;
        } catch (EndOfStreamException) { return 0; }
          catch (Exception) { Send(Output, new { error = "Receiver unavailable" }); return 1; }
    }
}
