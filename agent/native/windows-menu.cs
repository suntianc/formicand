// The personal Agent's tray icon on Windows. Clicking it opens the pairing
// window: a web page from dist\agent\window, shown in WebView2 in a small
// borderless window next to the tray. The page asks the service for data
// through this program, which forwards https://formicand-agent.invalid/api/...
// to the service's named pipe.
//
// It is a separate program from formicand-agent-host, which seals secrets, so
// window changes never touch the code that handles them.
//
// Installed (node\node.exe four folders up, next to app\), it also keeps the
// Node service running: it starts the service when nothing answers on the
// pipe, restarts it when it stops, stops it on quit, and opens at login
// through the user's Run key. Run from a checkout it only shows the icon and
// the window; the service is started by hand.
//
//   formicand-agent-menu.exe               opens the window once started
//   formicand-agent-menu.exe --background  only shows the icon (start at login)
//
// Started again, from the Start menu or the setup window, it opens the window
// of the copy that already runs.
//
// Written for the C# 5 compiler that comes with Windows.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

// The name Windows gives this program in its startup notice, Settings and Task Manager.
[assembly: AssemblyTitle("Queen")]

sealed class Reply
{
    public int Status;
    public byte[] Body;

    public static Reply Error(int status, string message)
    {
        var body = new JavaScriptSerializer().Serialize(new Dictionary<string, string> { { "error", message } });
        return new Reply { Status = status, Body = Encoding.UTF8.GetBytes(body) };
    }
}

static class Service
{
    /// The data home the Node service uses; keep in step with agentHome in src/kit/link/local.ts.
    public static string Home()
    {
        var named = Environment.GetEnvironmentVariable("FORMICAND_AGENT_HOME");
        var home = string.IsNullOrEmpty(named)
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".formicand-agent")
            : named;
        var full = Path.GetFullPath(home);
        return full.Length > 3 ? full.TrimEnd('\\') : full;
    }

    /// Keep in step with controlAddress in src/kit/link/local.ts.
    static string PipeName()
    {
        using (var sha = SHA256.Create())
        {
            var digest = sha.ComputeHash(Encoding.UTF8.GetBytes(Home().ToLowerInvariant()));
            return "formicand-agent-" + Hex(digest).Substring(0, 24);
        }
    }

    static string Hex(byte[] bytes)
    {
        return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
    }

    /// Whether what answers on the pipe reads this data home. Anyone on the machine may create the
    /// pipe before the service does. Keep in step with controlProof in src/kit/link/local.ts.
    static async Task<bool> Proven(Stream pipe, System.Threading.CancellationToken late)
    {
        var random = new byte[32];
        using (var source = RandomNumberGenerator.Create()) source.GetBytes(random);
        var nonce = Hex(random);
        var request = Encoding.ASCII.GetBytes("GET /proof?nonce=" + nonce + " HTTP/1.1\r\nHost: agent\r\n\r\n");
        await pipe.WriteAsync(request, 0, request.Length, late).ConfigureAwait(false);
        var head = new StringBuilder();
        var next = new byte[1];
        while (head.Length < 16384 && !head.ToString().EndsWith("\r\n\r\n", StringComparison.Ordinal))
        {
            if (await pipe.ReadAsync(next, 0, 1, late).ConfigureAwait(false) == 0) return false;
            head.Append((char)next[0]);
        }
        if (!head.ToString().StartsWith("HTTP/1.1 200 ", StringComparison.Ordinal)) return false;
        // The proof is the whole body, so the next answer starts right after it.
        var answered = new byte[64];
        for (var read = 0; read < answered.Length; )
        {
            var count = await pipe.ReadAsync(answered, read, answered.Length - read, late).ConfigureAwait(false);
            if (count == 0) return false;
            read += count;
        }
        string key;
        // Read after the answer: a service that has just started writes the key before it gives one.
        try { key = File.ReadAllText(Path.Combine(Home(), "control-key")); }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
        using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(key)))
            return Hex(hmac.ComputeHash(Encoding.UTF8.GetBytes(nonce))) == Encoding.ASCII.GetString(answered);
    }

    /// The same, within PROOF_MS of src/kit/link/local.ts: what took the pipe first may never answer.
    /// .NET Framework looks at the token only before a pipe is read, so a read that waits ends with the pipe.
    static bool ProvenInTime(Stream pipe)
    {
        using (var late = new System.Threading.CancellationTokenSource(8000))
        using (late.Token.Register(pipe.Dispose))
            try { return Proven(pipe, late.Token).GetAwaiter().GetResult() && !late.IsCancellationRequested; }
            catch (Exception)
            {
                if (late.IsCancellationRequested) return false;
                throw;
            }
    }

    /// A stopped service's key would only serve a program that passes for it.
    public static void DropKey()
    {
        try { File.Delete(Path.Combine(Home(), "control-key")); }
        // A virus scanner looks at it; the next start writes another.
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    /// One HTTP request over the named pipe, once the service has proved itself on that connection;
    /// it closes the connection after answering.
    public static Reply Request(string method, string path, byte[] body)
    {
        using (var pipe = new NamedPipeClientStream(".", PipeName(), PipeDirection.InOut, PipeOptions.Asynchronous))
        {
            try
            {
                pipe.Connect(1500);
            }
            catch (TimeoutException)
            {
                return Reply.Error(503, "personal Agent 没有运行");
            }
            if (!ProvenInTime(pipe))
                return Reply.Error(502, "应答的程序不能证明它是你的 Queen，没有向它发送内容；请退出 Queen 后重新打开");
            var request = Encoding.ASCII.GetBytes(
                method + " " + path + " HTTP/1.1\r\nHost: agent\r\nConnection: close\r\n"
                + "Content-Type: application/json\r\nContent-Length: " + body.Length + "\r\n\r\n");
            pipe.Write(request, 0, request.Length);
            pipe.Write(body, 0, body.Length);
            pipe.Flush();
            byte[] response;
            using (var buffer = new MemoryStream())
            {
                pipe.CopyTo(buffer);
                response = buffer.ToArray();
            }
            var split = -1;
            for (var i = 0; i + 3 < response.Length; i++)
                if (response[i] == '\r' && response[i + 1] == '\n' && response[i + 2] == '\r' && response[i + 3] == '\n')
                {
                    split = i;
                    break;
                }
            if (split < 0) return Reply.Error(502, "personal Agent 的回应不完整");
            var head = Encoding.ASCII.GetString(response, 0, split);
            var parts = head.Split(new[] { "\r\n" }, StringSplitOptions.None)[0].Split(' ');
            int status;
            if (parts.Length < 2 || !int.TryParse(parts[1], out status))
                return Reply.Error(502, "personal Agent 的回应无法识别");
            if (head.IndexOf("transfer-encoding:", StringComparison.OrdinalIgnoreCase) >= 0)
                return Reply.Error(502, "personal Agent 的回应格式不支持");
            var content = new byte[response.Length - split - 4];
            Array.Copy(response, split + 4, content, 0, content.Length);
            return new Reply { Status = status, Body = content };
        }
    }
}

/// Keeps the installed copy's Node service running. It starts one only when
/// nothing answers on the pipe, so a service started from a terminal is left
/// alone; a service that stops is started again after a wait that doubles up
/// to a minute and resets once it has run for a minute.
sealed class Keeper
{
    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    const string RunName = "Formicand Agent";
    readonly string node;
    readonly string entry;
    readonly string app;
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 30000 };
    Process child;
    bool stopping;
    bool checking;
    int failures;
    DateTime startedAt;

    Keeper(string node, string app)
    {
        this.node = node;
        this.app = app;
        entry = Path.Combine(app, "dist", "agent", "cli.js");
        timer.Tick += delegate { EnsureRunning(); };
    }

    /// The keeper of an installed copy, or null when run from a checkout.
    public static Keeper Installed()
    {
        var native = Path.GetDirectoryName(Application.ExecutablePath);
        var app = Path.GetFullPath(Path.Combine(native, "..", "..", ".."));
        var node = Path.GetFullPath(Path.Combine(app, "..", "node", "node.exe"));
        if (!File.Exists(node)) return null;
        return new Keeper(node, app);
    }

    public void Start()
    {
        EnsureRunning();
        timer.Start();
        Task.Run(() => EnsureBrowserHost()).ContinueWith(task =>
        {
            if (task.IsFaulted) Log("登记浏览器扩展的本机通信程序失败：" + task.Exception.GetBaseException().Message);
        });
    }

    static string LogFile()
    {
        var logs = Path.Combine(Service.Home(), "logs");
        Directory.CreateDirectory(logs);
        return Path.Combine(logs, "service.log");
    }

    static void Log(string line)
    {
        try { File.AppendAllText(LogFile(), line + Environment.NewLine, Encoding.UTF8); }
        catch (IOException) { /* The service holds the log for a moment; the line is dropped. */ }
    }

    /// The browser extension's host is shared with Formicand. Register this copy's only when no working
    /// one is in place, such as after Formicand was removed; Formicand's own registration stays.
    void EnsureBrowserHost()
    {
        using (var key = Registry.CurrentUser.OpenSubKey(
            @"Software\Google\Chrome\NativeMessagingHosts\com.formicand.browser_handoff"))
        {
            var manifest = key == null ? null : key.GetValue("") as string;
            if (!string.IsNullOrEmpty(manifest) && File.Exists(manifest)) return;
        }
        var script = Path.Combine(app, "browser-handoff", "install.ps1");
        var info = new ProcessStartInfo(
            Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"),
            "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + script + "\" -InstalledApp")
        {
            UseShellExecute = false,
            CreateNoWindow = true
        };
        using (var process = Process.Start(info))
        {
            process.WaitForExit(120000);
            if (process.HasExited && process.ExitCode != 0) Log("登记浏览器扩展的本机通信程序失败：退出码 " + process.ExitCode);
        }
    }

    /// Starts the service unless it, or another copy, is already up.
    public void EnsureRunning()
    {
        if (stopping || checking || (child != null && !child.HasExited)) return;
        checking = true;
        Task.Run(() => Service.Request("GET", "/status", new byte[0]).Status == 200)
            .ContinueWith(task =>
            {
                checking = false;
                if (task.IsFaulted || !task.Result) Launch();
            }, TaskScheduler.FromCurrentSynchronizationContext());
    }

    void Launch()
    {
        if (stopping || (child != null && !child.HasExited)) return;
        var log = LogFile();
        var info = new ProcessStartInfo(node, "\"" + entry + "\" serve")
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
            WorkingDirectory = Path.GetDirectoryName(node)
        };
        var process = new Process { StartInfo = info, EnableRaisingEvents = true };
        var gate = new object();
        DataReceivedEventHandler write = (sender, e) =>
        {
            if (e.Data == null) return;
            lock (gate)
                try { File.AppendAllText(log, e.Data + Environment.NewLine, Encoding.UTF8); }
                catch (IOException) { /* Another writer holds the log for a moment; the line is dropped. */ }
        };
        process.OutputDataReceived += write;
        process.ErrorDataReceived += write;
        var ui = TaskScheduler.FromCurrentSynchronizationContext();
        process.Exited += delegate { Task.Factory.StartNew(Stopped, CancellationToken.None, TaskCreationOptions.None, ui); };
        try
        {
            process.Start();
        }
        catch (System.ComponentModel.Win32Exception error)
        {
            File.AppendAllText(log, "无法启动服务：" + error.Message + Environment.NewLine, Encoding.UTF8);
            Stopped();
            return;
        }
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        child = process;
        startedAt = DateTime.UtcNow;
    }

    void Stopped()
    {
        child = null;
        if (stopping) return;
        failures = (DateTime.UtcNow - startedAt).TotalSeconds > 60 ? 0 : failures + 1;
        var wait = Math.Min(60.0, Math.Pow(2, Math.Max(failures - 1, 0)));
        var again = new System.Windows.Forms.Timer { Interval = (int)(wait * 1000) };
        again.Tick += delegate
        {
            again.Stop();
            again.Dispose();
            EnsureRunning();
        };
        again.Start();
    }

    /// Stops the service it started.
    public void Stop()
    {
        stopping = true;
        timer.Stop();
        var process = child;
        if (process == null || process.HasExited) return;
        try
        {
            process.Kill();
            process.WaitForExit(10000);
            Service.DropKey();
        }
        catch (InvalidOperationException) { /* It stopped on its own meanwhile. */ }
    }

    public static bool OpensAtLogin
    {
        get
        {
            using (var key = Registry.CurrentUser.OpenSubKey(RunKey))
                return key != null && key.GetValue(RunName) != null;
        }
        set
        {
            using (var key = Registry.CurrentUser.CreateSubKey(RunKey))
                if (value) key.SetValue(RunName, "\"" + Application.ExecutablePath + "\" --background");
                else key.DeleteValue(RunName, false);
        }
    }
}

/// What the pairing window shows until its page is there: Queen's icon on the page's own background.
/// The first start after an install takes WebView2 several seconds.
sealed class Cover : Control
{
    readonly Bitmap mark;

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern uint PrivateExtractIcons(
        string file, int index, int width, int height, IntPtr[] icons, IntPtr ids, uint count, uint flags);
    [DllImport("user32.dll")]
    static extern bool DestroyIcon(IntPtr icon);

    public Cover()
    {
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint
            | ControlStyles.ResizeRedraw, true);
        SetStyle(ControlStyles.Selectable, false);
        Dock = DockStyle.Fill;
        int size;
        using (var graphics = Graphics.FromHwnd(IntPtr.Zero)) size = (int)(64 * graphics.DpiX / 96f);
        var icons = new IntPtr[1];
        if (PrivateExtractIcons(Application.ExecutablePath, 0, size, size, icons, IntPtr.Zero, 1, 0) != 1) return;
        using (var icon = Icon.FromHandle(icons[0])) mark = icon.ToBitmap();
        DestroyIcon(icons[0]);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        if (mark == null) return;
        // With its size, or the bitmap's own 96 DPI would enlarge it again on a scaled display.
        e.Graphics.DrawImage(mark, (Width - mark.Width) / 2, (Height - mark.Height) / 2, mark.Width, mark.Height);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && mark != null) mark.Dispose();
        base.Dispose(disposing);
    }
}

sealed class PopupForm : Form
{
    public Keeper Keeper;
    const string Origin = "https://formicand-agent.invalid";
    readonly WebView2 view = new WebView2();
    readonly Cover cover = new Cover();
    readonly string pages;
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    bool ready;
    public DateTime HiddenAt = DateTime.MinValue;

    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    public PopupForm()
    {
        var native = Path.GetDirectoryName(Application.ExecutablePath);
        pages = Path.GetFullPath(Path.Combine(native, "..", "window"));
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        StartPosition = FormStartPosition.Manual;
        Text = "Formicand Agent";
        // The page's --color-bg, dark and light.
        BackColor = DarkTheme() ? Color.FromArgb(0x10, 0x11, 0x13) : Color.FromArgb(0xf3, 0xf2, 0xee);
        view.DefaultBackgroundColor = BackColor;
        view.Dock = DockStyle.Fill;
        Controls.Add(view);
        Controls.Add(cover);
        cover.BringToFront();
        Deactivate += delegate { HidePopup(); };
        Start();
    }

    static bool DarkTheme()
    {
        using (var key = Registry.CurrentUser.OpenSubKey(
            @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
            return key != null && 0.Equals(key.GetValue("AppsUseLightTheme"));
    }

    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            parameters.ClassStyle |= 0x20000; // CS_DROPSHADOW
            return parameters;
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        // Rounded corners on Windows 11; earlier versions ignore the attribute.
        var round = 2;
        DwmSetWindowAttribute(Handle, 33, ref round, sizeof(int));
    }

    async void Start()
    {
        try
        {
            var data = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Formicand Agent", "WebView2");
            var environment = await CoreWebView2Environment.CreateAsync(null, data);
            await view.EnsureCoreWebView2Async(environment);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            MessageBox.Show(
                "配对窗口需要 Microsoft Edge WebView2 Runtime。请从微软官网安装后再打开。",
                "Formicand Agent", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            Application.Exit();
            return;
        }
        var core = view.CoreWebView2;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        core.AddWebResourceRequestedFilter(Origin + "/*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += OnRequest;
        core.WebMessageReceived += OnMessage;
        core.NavigationCompleted += delegate
        {
            ready = true;
            cover.Dispose();
            if (Visible) Script("window.agentShown && window.agentShown()");
        };
        core.Navigate(Origin + "/index.html");
    }

    void Script(string script)
    {
        if (ready) view.CoreWebView2.ExecuteScriptAsync(script);
    }

    CoreWebView2WebResourceResponse Respond(int status, string type, byte[] body)
    {
        return view.CoreWebView2.Environment.CreateWebResourceResponse(
            new MemoryStream(body), status, status == 200 ? "OK" : "Error",
            "Content-Type: " + type + "\r\nCache-Control: no-store");
    }

    void OnRequest(object sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        var uri = new Uri(e.Request.Uri);
        var path = uri.AbsolutePath;
        if (path.StartsWith("/api/", StringComparison.Ordinal))
        {
            var deferral = e.GetDeferral();
            var method = e.Request.Method;
            var target = path.Substring(4) + uri.Query;
            var body = new byte[0];
            if (e.Request.Content != null)
                using (var content = new MemoryStream())
                {
                    e.Request.Content.CopyTo(content);
                    body = content.ToArray();
                }
            Task.Run(() => Service.Request(method, target, body)).ContinueWith(task =>
            {
                var reply = task.IsFaulted
                    ? Reply.Error(502, task.Exception.GetBaseException().Message)
                    : task.Result;
                e.Response = Respond(reply.Status, "application/json; charset=utf-8", reply.Body);
                deferral.Complete();
            }, TaskScheduler.FromCurrentSynchronizationContext());
            return;
        }
        var relative = path == "/" ? "index.html" : Uri.UnescapeDataString(path.Substring(1)).Replace('/', '\\');
        var file = Path.GetFullPath(Path.Combine(pages, relative));
        if (!file.StartsWith(pages + "\\", StringComparison.OrdinalIgnoreCase) || !File.Exists(file))
        {
            e.Response = Respond(404, "text/plain; charset=utf-8", Encoding.UTF8.GetBytes("没有这个文件"));
            return;
        }
        var types = new Dictionary<string, string>
        {
            { ".html", "text/html" }, { ".css", "text/css" }, { ".js", "text/javascript" }, { ".svg", "image/svg+xml" },
            { ".woff2", "font/woff2" }
        };
        string type;
        if (!types.TryGetValue(Path.GetExtension(file).ToLowerInvariant(), out type)) type = "application/octet-stream";
        e.Response = Respond(200, type + "; charset=utf-8", File.ReadAllBytes(file));
    }

    void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        var message = json.Deserialize<Dictionary<string, object>>(e.WebMessageAsJson);
        object action;
        object text;
        if (message == null || !message.TryGetValue("action", out action)) return;
        if ((action as string) == "copy" && message.TryGetValue("text", out text) && text is string)
            Clipboard.SetText((string)text);
        else if ((action as string) == "startService" && Keeper != null)
            Keeper.EnsureRunning();
    }

    /// Next to the tray: above a bottom taskbar, below a top one, beside a side one.
    public void ShowPopup(bool nearCursor)
    {
        float scale;
        using (var graphics = CreateGraphics()) scale = graphics.DpiX / 96f;
        var point = nearCursor ? Cursor.Position : new Point(int.MaxValue, int.MaxValue);
        var area = nearCursor ? Screen.FromPoint(point).WorkingArea : Screen.PrimaryScreen.WorkingArea;
        var margin = (int)(8 * scale);
        var size = new Size(
            Math.Min((int)(436 * scale), area.Width - 2 * margin),
            Math.Min((int)(748 * scale), area.Height - 2 * margin));
        var x = Math.Max(area.Left + margin, Math.Min(point.X - size.Width / 2, area.Right - size.Width - margin));
        var y = Math.Max(area.Top + margin, Math.Min(point.Y - size.Height / 2, area.Bottom - size.Height - margin));
        Bounds = new Rectangle(x, y, size.Width, size.Height);
        Show();
        Activate();
        Script("window.agentShown && window.agentShown()");
    }

    public void HidePopup()
    {
        if (!Visible) return;
        Hide();
        HiddenAt = DateTime.UtcNow;
        Script("window.agentHidden && window.agentHidden()");
    }
}

static class Program
{
    const int AnyProcess = -1;

    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    static extern bool AllowSetForegroundWindow(int process);

    [STAThread]
    static void Main(string[] args)
    {
        var background = Array.IndexOf(args, "--background") >= 0;
        // One icon for each copy of the program: a checkout runs beside an installed one.
        bool first;
        var opened = new EventWaitHandle(
            false, EventResetMode.AutoReset,
            @"Local\FormicandAgentMenu:" + Application.ExecutablePath.ToLowerInvariant().Replace('\\', '/'), out first);
        if (!first)
        {
            if (background) return;
            AllowSetForegroundWindow(AnyProcess);
            opened.Set();
            return;
        }
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        var popup = new PopupForm();
        var keeper = Keeper.Installed();
        popup.Keeper = keeper;
        if (keeper != null) keeper.Start();
        var icon = new NotifyIcon
        {
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath),
            Text = "Formicand Agent",
            Visible = true
        };
        var menu = new ContextMenuStrip();
        if (keeper != null)
        {
            var login = new ToolStripMenuItem("登录时启动");
            login.Click += delegate { Keeper.OpensAtLogin = !Keeper.OpensAtLogin; };
            menu.Opening += delegate { login.Checked = Keeper.OpensAtLogin; };
            menu.Items.Add(login);
            menu.Items.Add(new ToolStripSeparator());
        }
        menu.Items.Add(keeper == null ? "退出托盘图标" : "退出 Formicand Agent", null, delegate
        {
            icon.Visible = false;
            if (keeper != null) keeper.Stop();
            Application.Exit();
        });
        icon.ContextMenuStrip = menu;
        icon.MouseUp += (sender, e) =>
        {
            if (e.Button != MouseButtons.Left) return;
            if (popup.Visible) popup.HidePopup();
            // The click that took focus from the window has already closed it.
            else if ((DateTime.UtcNow - popup.HiddenAt).TotalMilliseconds > 300) popup.ShowPopup(true);
        };
        var ui = SynchronizationContext.Current;
        ThreadPool.RegisterWaitForSingleObject(
            opened, delegate { ui.Post(delegate { popup.ShowPopup(false); }, null); }, null, Timeout.Infinite, false);
        if (!background) popup.ShowPopup(false);
        Application.Run();
        icon.Dispose();
    }
}
