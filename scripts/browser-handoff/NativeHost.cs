using System;
using System.IO;
using System.IO.Pipes;
using System.Diagnostics;
using System.Collections.Generic;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

// Native Messaging is launched by Chrome/Edge with inherited binary stdio.
// The host only discovers this Windows user's live receivers and relays one pipe.
internal static class NativeHost {
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly string DirectoryPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "sessions");
    static readonly Stream Output = Console.OpenStandardOutput();
    sealed class Registration { public string label { get; set; } public string key { get; set; } public int pid { get; set; } public long startedAt { get; set; } }
    sealed class Request { public string type { get; set; } public string id { get; set; } }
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
    static Registration Find(string id) {
        Guid valid;
        if (!Guid.TryParseExact(id, "D", out valid)) return null;
        var record = new FileInfo(Path.Combine(DirectoryPath, valid.ToString("D") + ".json"));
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
    public static int Main() {
        try {
            var input = Console.OpenStandardInput();
            var request = Json.Deserialize<Request>(Encoding.UTF8.GetString(ReadFrame(input)));
            if (request.type == "list") {
                var tasks = new List<object>();
                if (Directory.Exists(DirectoryPath)) foreach (var file in Directory.EnumerateFiles(DirectoryPath, "*.json")) {
                    var id = Path.GetFileNameWithoutExtension(file);
                    var entry = Find(id);
                    if (entry != null) tasks.Add(new { id, label = entry.label });
                }
                Send(Output, new { tasks }); return 0;
            }
            if (request.type != "connect") throw new InvalidDataException();
            var target = Find(request.id);
            if (target == null) throw new InvalidDataException();
            using (var pipe = new NamedPipeClientStream(".", "formicand-browser-" + request.id, PipeDirection.InOut, PipeOptions.Asynchronous)) {
                pipe.Connect(2500);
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
