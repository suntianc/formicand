// The personal Agent's tray icon on Windows. Clicking it opens the pairing
// window: a web page from dist\agent\window, shown in WebView2 in a small
// borderless window next to the tray. The page asks the service for data
// through this program, which forwards https://formicand-agent.invalid/api/...
// to the service's named pipe.
//
// It is a separate program from formicand-agent-host, which seals secrets, so
// window changes never touch the code that handles them.
//
//   formicand-agent-menu.exe               opens the window once started
//   formicand-agent-menu.exe --background  only shows the icon (start at login)
//
// Written for the C# 5 compiler that comes with Windows.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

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
    /// The data home the Node service uses; keep in step with agent/home.ts.
    static string Home()
    {
        var named = Environment.GetEnvironmentVariable("FORMICAND_AGENT_HOME");
        var home = string.IsNullOrEmpty(named)
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".formicand-agent")
            : named;
        var full = Path.GetFullPath(home);
        return full.Length > 3 ? full.TrimEnd('\\') : full;
    }

    /// Keep in step with controlAddress in agent/control.ts.
    static string PipeName()
    {
        using (var sha = SHA256.Create())
        {
            var digest = sha.ComputeHash(Encoding.UTF8.GetBytes(Home().ToLowerInvariant()));
            var hex = BitConverter.ToString(digest).Replace("-", "").ToLowerInvariant();
            return "formicand-agent-" + hex.Substring(0, 24);
        }
    }

    /// One HTTP request over the named pipe; the service closes the connection after answering.
    public static Reply Request(string method, string path, byte[] body)
    {
        using (var pipe = new NamedPipeClientStream(".", PipeName(), PipeDirection.InOut))
        {
            try
            {
                pipe.Connect(1500);
            }
            catch (TimeoutException)
            {
                return Reply.Error(503, "personal Agent 没有运行");
            }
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

sealed class PopupForm : Form
{
    const string Origin = "https://formicand-agent.invalid";
    readonly WebView2 view = new WebView2();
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
        view.Dock = DockStyle.Fill;
        Controls.Add(view);
        Deactivate += delegate { HidePopup(); };
        Start();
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
            { ".html", "text/html" }, { ".css", "text/css" }, { ".js", "text/javascript" }, { ".svg", "image/svg+xml" }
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
        if (message != null && message.TryGetValue("action", out action) && (action as string) == "copy"
            && message.TryGetValue("text", out text) && text is string)
            Clipboard.SetText((string)text);
    }

    /// Next to the tray: above a bottom taskbar, below a top one, beside a side one.
    public void ShowPopup(bool nearCursor)
    {
        float scale;
        using (var graphics = CreateGraphics()) scale = graphics.DpiX / 96f;
        var size = new Size((int)(420 * scale), (int)(560 * scale));
        var point = nearCursor ? Cursor.Position : new Point(int.MaxValue, int.MaxValue);
        var area = nearCursor ? Screen.FromPoint(point).WorkingArea : Screen.PrimaryScreen.WorkingArea;
        var margin = (int)(8 * scale);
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
    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    [STAThread]
    static void Main(string[] args)
    {
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        var popup = new PopupForm();
        var icon = new NotifyIcon
        {
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath),
            Text = "Formicand Agent",
            Visible = true
        };
        var menu = new ContextMenuStrip();
        menu.Items.Add("退出托盘图标", null, delegate
        {
            icon.Visible = false;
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
        if (Array.IndexOf(args, "--background") < 0) popup.ShowPopup(false);
        Application.Run();
        icon.Dispose();
    }
}
