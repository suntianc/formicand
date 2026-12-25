// The window of Formicand's Windows setup programs. A setup program that was
// started by hand unpacks this program and waits for it. The window looks at
// what is installed, asks what to install, and then runs the same setup
// program again with /S, so an install from the window and an update in the
// background take the same steps.
//
//   formicand-setup-window.exe --setup=<setup program> --version=0.2.0
//     --formicand=<registry GUID>,<installed KB>,<temporary KB>
//     --queen=<installed KB>,<temporary KB>
//
// The temporary size is what the setup writes before the product's own files.
// Left out, it is the size of the setup program, whose archives are copied to
// the temporary folder as they are.
//
// The owner chooses what to install and where. One place serves both products:
// each gets its own folder inside it, because uninstalling removes that whole
// folder. A product that is already installed moves when the place changes.
// The setup program then runs with /D= as well, which in the setup with both
// products names the place and in a product's own setup that product's folder.
//
// Exits 0 when the owner is done and 1 when something did not install. After
// any other code the window did not open, and window.nsh goes on with the
// setup program's own pages.
//
//   formicand-setup-window.exe --render=<folder>   draws every state to PNG files
//
// Written for the C# 5 compiler that comes with Windows.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using System.Windows.Shell;
using Microsoft.Win32;
using IOPath = System.IO.Path;
using Path = System.Windows.Shapes.Path;

namespace FormicandSetup
{
    static class Say
    {
        public static bool Chinese = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";

        public static string It(string chinese, string english)
        {
            return Chinese ? chinese : english;
        }

        public static string Size(long bytes)
        {
            return (bytes / 1073741824.0).ToString("0.0", CultureInfo.InvariantCulture) + " GB";
        }
    }

    enum State { Idle, Waiting, Preparing, Extracting, Finishing, Installed, Failed }

    /// <summary>One product: what this setup program carries of it and what is on this computer.</summary>
    sealed class Product
    {
        const string Uninstall = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\";

        public string Key, Name, About, Kept;
        /// <summary>Size once installed, and what the setup programs write to the temporary folder on the way.</summary>
        public long Bytes, Temporary;
        public string[] Programs;
        public string Opens;
        string uninstallKey, locationKey;
        /// <summary>The name of the product's own folder inside the place the owner chose.</summary>
        public string OwnFolder;

        public bool Chosen = true;
        public State State;
        public double Progress;
        public int ExitCode;
        /// <summary>Where the product is, or would go when nothing else is chosen; and where it goes now.</summary>
        public string Installed, Folder, Target;
        /// <summary>The folder it was moved out of in this window.</summary>
        public string Left;
        public bool Running;

        public static Product Formicand(string[] values, long temporary)
        {
            return new Product
            {
                Key = "formicand",
                Name = "Formicand",
                About = Say.It("跨电脑 AI 工作台", "An AI workspace across your computers"),
                Kept = Say.It("会话、台账和设置会保留", "Keeps your sessions, requirements and settings"),
                uninstallKey = Uninstall + values[0],
                locationKey = @"Software\" + values[0],
                OwnFolder = "Formicand",
                Programs = new[] { "Formicand.exe" },
                Opens = "Formicand.exe",
                Bytes = Kilobytes(values[1]),
                Temporary = values.Length > 2 ? Kilobytes(values[2]) : temporary
            };
        }

        public static Product Queen(string[] values, long temporary)
        {
            return new Product
            {
                Key = "queen",
                Name = "Queen",
                About = Say.It("常驻的个人助手，给各台电脑派活", "A personal assistant that stays on"),
                Kept = Say.It("对话、记忆和配对会保留", "Keeps your conversation, memory and devices"),
                uninstallKey = Uninstall + "FormicandAgent",
                locationKey = Uninstall + "FormicandAgent",
                OwnFolder = "Formicand Agent",
                Programs = new[] { "node.exe", "formicand-agent-menu.exe" },
                Opens = @"app\dist\agent\native\formicand-agent-menu.exe",
                Bytes = Kilobytes(values[0]),
                Temporary = values.Length > 1 ? Kilobytes(values[1]) : temporary
            };
        }

        static long Kilobytes(string value)
        {
            return long.Parse(value, CultureInfo.InvariantCulture) * 1024;
        }

        static string Read(string key, string name)
        {
            using (var opened = Registry.CurrentUser.OpenSubKey(key))
                return opened == null ? null : opened.GetValue(name) as string;
        }

        public void Inspect()
        {
            Installed = Read(uninstallKey, "DisplayVersion");
            Folder = Read(locationKey, "InstallLocation");
            Folder = string.IsNullOrEmpty(Folder) ? IOPath.Combine(Place.Standard, OwnFolder) : Place.Clean(Folder);
            Target = Folder;
            Running = Native.ProgramsUnder(Folder).Any(name => Programs.Contains(name, StringComparer.OrdinalIgnoreCase));
        }

        public bool Busy
        {
            get
            {
                return State == State.Waiting || State == State.Preparing || State == State.Extracting ||
                    State == State.Finishing;
            }
        }

        public bool Moves
        {
            get { return Installed != null && !Place.Same(Folder, Target); }
        }

        /// <summary>
        /// An update of Formicand in its place removes the old files first. Queen's old files, and
        /// those of a product that moves, stay until the new ones are in place.
        /// </summary>
        public long Adds
        {
            get { return Installed != null && Key == "formicand" && !Moves ? 0 : Bytes; }
        }
    }

    /// <summary>Folders to install in.</summary>
    static class Place
    {
        /// <summary>
        /// The longest folder a product can go in: its files' names inside it, with the folder that
        /// install-agent.ps1 unpacks in, are up to 160 characters long, and parts of Windows and of
        /// the setup programs stop at 260.
        /// </summary>
        const int Longest = 96;

        public static string Standard
        {
            get
            {
                return IOPath.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs");
            }
        }

        /// <summary>The full path without a backslash at the end, which only a drive's root keeps.</summary>
        public static string Clean(string path)
        {
            var full = IOPath.GetFullPath(path);
            return full.Length > IOPath.GetPathRoot(full).Length ? full.TrimEnd('\\') : full;
        }

        public static bool Same(string one, string other)
        {
            return string.Equals(one, other, StringComparison.OrdinalIgnoreCase);
        }

        public static bool Inside(string path, string folder)
        {
            return !string.IsNullOrEmpty(folder) &&
                (path + "\\").StartsWith(folder.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>The folder around a product's own; a product installed in a drive's root has none.</summary>
        public static string Around(string folder)
        {
            return IOPath.GetDirectoryName(folder) ?? folder;
        }

        /// <summary>Whether a drive with this root is there.</summary>
        public static Func<string, bool> Connected = Directory.Exists;

        public static string DriveName(string root)
        {
            return root.Substring(0, 1).ToUpperInvariant();
        }

        /// <summary>Why nothing can be read or written there now, or null.</summary>
        public static string Away(string folder)
        {
            var root = IOPath.GetPathRoot(folder);
            if (Connected(root)) return null;
            return string.Format(
                Say.It("{0} 盘没有接上，请换一个位置", "Drive {0}: is not connected. Choose another folder"), DriveName(root));
        }

        /// <summary>Why a product cannot go in this folder, or null. `installed`: the folders products are in now.</summary>
        public static string Refuses(string folder, IEnumerable<string> installed)
        {
            // Where updates can write without an administrator, and nothing else changes the files.
            if (folder.StartsWith("\\\\", StringComparison.Ordinal))
                return Say.It("不能装到网络位置，请换一个位置", "This is a network location. Choose another folder");
            var away = Away(folder);
            if (away != null) return away;
            var kind = new DriveInfo(IOPath.GetPathRoot(folder)).DriveType;
            if (kind == DriveType.Network)
                return Say.It("不能装到网络位置，请换一个位置", "This is a network location. Choose another folder");
            if (kind != DriveType.Fixed)
                return Say.It("不能装到可移动磁盘，请换一个位置", "This is a removable drive. Choose another folder");
            if (folder.Length > Longest)
                return Say.It("路径太长，请换一个位置", "This path is too long. Choose another folder");
            // PATH splits at the first and replaces what is between two of the second.
            if (folder.IndexOfAny(new[] { ';', '%' }) >= 0)
                return Say.It("路径里不能有 ; 或 %，请换一个位置", "The path contains ; or %. Choose another folder");
            if (new[] { "OneDrive", "OneDriveConsumer", "OneDriveCommercial" }.Any(
                name => Inside(folder, Environment.GetEnvironmentVariable(name))))
                return Say.It("这里会被 OneDrive 同步，请换一个位置", "OneDrive syncs this folder. Choose another one");
            if (installed.Any(other => Inside(folder, other)))
                return Say.It("不能放进现在的安装文件夹里，请换一个位置", "This is inside the installed program. Choose another folder");
            var system = new[] { "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "windir" };
            if (system.Any(name => Inside(folder, Environment.GetEnvironmentVariable(name))) || !Writable(folder))
                return Say.It("这里需要管理员权限，请换一个位置", "This needs administrator rights. Choose another folder");
            // Uninstalling removes the whole folder, so it must hold nothing of the owner's.
            if (File.Exists(folder) || Directory.Exists(folder) && Directory.EnumerateFileSystemEntries(folder).Any())
                return string.Format(
                    Say.It("这里已经有「{0}」，请换一个位置", "There is already a {0} here. Choose another place"),
                    IOPath.GetFileName(folder));
            return null;
        }

        static bool Writable(string folder)
        {
            while (!Directory.Exists(folder)) folder = IOPath.GetDirectoryName(folder);
            var probe = IOPath.Combine(folder, ".formicand-" + Guid.NewGuid().ToString("N"));
            try
            {
                Directory.CreateDirectory(probe);
                Directory.Delete(probe);
                return true;
            }
            catch (UnauthorizedAccessException)
            {
                return false;
            }
            catch (IOException)
            {
                // A write-protected drive.
                return false;
            }
        }
    }

    /// <summary>
    /// A product's mark. Its ring lights up clockwise from the top as the
    /// product is installed; the part still to come is a pale copy.
    /// </summary>
    public sealed class Ring : FrameworkElement
    {
        public const double Side = 236;
        const double Trail = 20;
        const int TrailSteps = 9;

        public static readonly DependencyProperty ProgressProperty = DependencyProperty.Register(
            "Progress", typeof(double), typeof(Ring),
            new FrameworkPropertyMetadata(1.0, FrameworkPropertyMetadataOptions.AffectsRender));
        public static readonly DependencyProperty LitProperty = DependencyProperty.Register(
            "Lit", typeof(double), typeof(Ring),
            new FrameworkPropertyMetadata(1.0, FrameworkPropertyMetadataOptions.AffectsRender));

        readonly BitmapSource full, pale, warm;
        readonly Point center;
        readonly double core;

        public Ring(string resource, double centerY, double coreRadius)
        {
            Width = Height = Side;
            center = new Point(Side / 2, Side * centerY);
            core = Side * coreRadius;
            RenderOptions.SetBitmapScalingMode(this, BitmapScalingMode.HighQuality);
            full = Embedded.Image(resource);
            pale = Recolor(full, delegate(byte[] pixel, int at, int light)
            {
                pixel[at] = pixel[at + 1] = pixel[at + 2] = (byte)(110 + light * 0.45);
                pixel[at + 3] = (byte)(pixel[at + 3] * 0.26);
            });
            warm = Recolor(full, delegate(byte[] pixel, int at, int light)
            {
                var strength = Math.Min(1, light / 170.0);
                pixel[at] = (byte)(6 + 38 * strength);
                pixel[at + 1] = (byte)(38 + 74 * strength);
                pixel[at + 2] = (byte)(150 + 105 * strength);
            });
        }

        public double Progress
        {
            get { return (double)GetValue(ProgressProperty); }
            set { SetValue(ProgressProperty, value); }
        }

        public double Lit
        {
            get { return (double)GetValue(LitProperty); }
            set { SetValue(LitProperty, value); }
        }

        /// <summary>Moves to a value, in a moment when Windows shows animations and at once when it does not.</summary>
        public void Move(DependencyProperty property, double value, int milliseconds)
        {
            if (!SystemParameters.ClientAreaAnimation || !IsVisible)
            {
                BeginAnimation(property, null);
                SetValue(property, value);
                return;
            }
            BeginAnimation(property, new DoubleAnimation(value, TimeSpan.FromMilliseconds(milliseconds)));
        }

        static BitmapSource Recolor(BitmapSource source, Action<byte[], int, int> change)
        {
            var stride = source.PixelWidth * 4;
            var pixels = new byte[stride * source.PixelHeight];
            source.CopyPixels(pixels, stride, 0);
            for (var at = 0; at < pixels.Length; at += 4)
                if (pixels[at + 3] != 0)
                    change(pixels, at, (pixels[at + 2] * 299 + pixels[at + 1] * 587 + pixels[at] * 114) / 1000);
            var result = BitmapSource.Create(
                source.PixelWidth, source.PixelHeight, 96, 96, PixelFormats.Bgra32, null, pixels, stride);
            result.Freeze();
            return result;
        }

        /// <summary>The slice between two angles, in degrees clockwise from the top, reaching past the picture.</summary>
        Geometry Slice(double from, double to)
        {
            var slice = new StreamGeometry();
            using (var draw = slice.Open())
            {
                draw.BeginFigure(center, true, true);
                var steps = Math.Max(1, (int)Math.Ceiling((to - from) / 30));
                for (var step = 0; step <= steps; step++)
                {
                    var angle = (from + (to - from) * step / steps - 90) * Math.PI / 180;
                    draw.LineTo(
                        new Point(center.X + 2 * Side * Math.Cos(angle), center.Y + 2 * Side * Math.Sin(angle)),
                        false, false);
                }
            }
            slice.Freeze();
            return slice;
        }

        static void Clipped(DrawingContext context, Geometry clip, double opacity, BitmapSource image, Rect area)
        {
            context.PushClip(clip);
            context.PushOpacity(opacity);
            context.DrawImage(image, area);
            context.Pop();
            context.Pop();
        }

        protected override void OnRender(DrawingContext context)
        {
            var area = new Rect(0, 0, Side, Side);
            if (Lit < 1)
            {
                context.PushOpacity(1 - Lit);
                context.DrawImage(pale, area);
                context.Pop();
            }
            if (Lit <= 0) return;
            context.PushOpacity(Lit);
            if (Progress >= 1) context.DrawImage(full, area);
            else
            {
                Geometry whole = new RectangleGeometry(area), middle = new EllipseGeometry(center, core, core);
                var angle = 360 * Math.Max(0, Progress);
                var done = angle > 0
                    ? new CombinedGeometry(GeometryCombineMode.Union, Slice(0, angle), middle)
                    : middle;
                Clipped(context, new CombinedGeometry(GeometryCombineMode.Exclude, whole, done), 1, pale, area);
                Clipped(context, done, 1, full, area);
                var trail = Math.Min(Trail, angle);
                for (var step = 0; step < TrailSteps && trail > 0; step++)
                {
                    var slice = Slice(angle - trail * (step + 1) / TrailSteps, angle - trail * step / TrailSteps);
                    Clipped(
                        context, new CombinedGeometry(GeometryCombineMode.Exclude, slice, middle),
                        Math.Pow(1 - (double)step / TrailSteps, 1.1), warm, area);
                }
            }
            context.Pop();
        }
    }

    static class Embedded
    {
        public static Stream Open(string name)
        {
            var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name);
            if (stream == null) throw new InvalidOperationException("Missing resource " + name);
            return stream;
        }

        /// <summary>
        /// The interface's own fonts. WPF reads fonts from files, so they go beside this program, in the
        /// setup program's temporary folder. The system's fonts show what the owner's language adds to them.
        /// </summary>
        public static FontFamily Font()
        {
            var folder = IOPath.Combine(AppDomain.CurrentDomain.BaseDirectory, "fonts");
            Directory.CreateDirectory(folder);
            foreach (var face in new[] { "FormicandSans", "FormicandUISC" })
                foreach (var weight in new[] { "-Regular.ttf", "-SemiBold.ttf" })
                    using (var from = Open(face + weight))
                    using (var to = File.Create(IOPath.Combine(folder, face + weight)))
                        from.CopyTo(to);
            return new FontFamily(
                new Uri(folder + "\\"), "./#Formicand Sans, ./#Formicand UI SC, Segoe UI, Microsoft YaHei UI");
        }

        public static BitmapSource Image(string name)
        {
            using (var stream = Open(name))
            {
                var frame = BitmapFrame.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad);
                var image = new FormatConvertedBitmap(frame, PixelFormats.Bgra32, null, 0);
                image.Freeze();
                return image;
            }
        }
    }

    /// <summary>A product in the window: first the choice, then its progress, then the result, always in one place.</summary>
    sealed class Tile
    {
        const string CheckMark = "M3.5,12.25 L9.25,18 L20.5,6.25";
        public const string Alert =
            "F0 M1.75,12 a10.25,10.25 0 1 0 20.5,0 a10.25,10.25 0 1 0 -20.5,0 Z " +
            "M10.5,7 q0,-1.3 1.5,-1.3 T13.5,7 l-.4,6 h-2.2 Z " +
            "M10.45,16.5 a1.55,1.55 0 1 0 3.1,0 a1.55,1.55 0 1 0 -3.1,0 Z";

        public readonly Product Product;
        public readonly ToggleButton Button;
        readonly Ring ring;
        readonly Border box;
        readonly FrameworkElement boxMark;
        readonly TextBlock name, right, status;
        readonly ContentControl mark;
        readonly bool alone;

        public Tile(Product product, bool alone, Style style)
        {
            Product = product;
            this.alone = alone;
            double width = alone ? 380 : 354, inset = alone ? 0 : 22;
            var canvas = new Canvas { Width = width, Height = 340 };
            ring = product.Key == "queen" ? new Ring("queen.png", 0.5, 0.134) : new Ring("formicand.png", 0.491, 0.126);
            Put(canvas, ring, (width - Ring.Side) / 2, 12);

            boxMark = Line(CheckMark, 13, "inverse");
            box = new Border
            {
                Width = 20, Height = 20, CornerRadius = new CornerRadius(6), BorderThickness = new Thickness(1.5),
                Child = boxMark
            };
            Put(canvas, box, width - 40, 20);

            name = new TextBlock { Text = product.Name, FontSize = 18, FontWeight = FontWeights.SemiBold };
            Put(canvas, name, inset, 260);
            right = new TextBlock();
            Canvas.SetRight(right, inset);
            canvas.Children.Add(right);

            mark = new ContentControl { Focusable = false, Margin = new Thickness(0, 2, 6, 0) };
            status = new TextBlock { TextWrapping = TextWrapping.Wrap };
            var line = new DockPanel { Width = width - 2 * inset };
            mark.VerticalAlignment = VerticalAlignment.Top;
            DockPanel.SetDock(mark, Dock.Left);
            line.Children.Add(mark);
            line.Children.Add(status);
            Put(canvas, line, inset, 293);

            Button = new ToggleButton { Style = style, Width = width, Content = canvas };
            Button.Click += delegate { Product.Chosen = Button.IsChecked == true; };
        }

        static void Put(Canvas canvas, UIElement element, double left, double top)
        {
            Canvas.SetLeft(element, left);
            Canvas.SetTop(element, top);
            canvas.Children.Add(element);
        }

        static Path Shape(string data)
        {
            return new Path { Data = Geometry.Parse(data) };
        }

        static FrameworkElement Fit(Path path, double size)
        {
            var canvas = new Canvas { Width = 24, Height = 24 };
            canvas.Children.Add(path);
            return new Viewbox { Width = size, Height = size, Child = canvas };
        }

        static FrameworkElement Line(string data, double size, string color)
        {
            var path = Shape(data);
            path.StrokeThickness = 2.6;
            path.StrokeStartLineCap = path.StrokeEndLineCap = PenLineCap.Round;
            path.StrokeLineJoin = PenLineJoin.Round;
            path.SetResourceReference(Path.StrokeProperty, color);
            return Fit(path, size);
        }

        public static FrameworkElement Solid(string data, double size, string color)
        {
            var path = Shape(data);
            path.SetResourceReference(Path.FillProperty, color);
            return Fit(path, size);
        }

        void Status(string text, string color, FrameworkElement icon)
        {
            status.Text = text;
            status.SetResourceReference(TextBlock.ForegroundProperty, color);
            mark.Content = icon;
            mark.Visibility = icon == null ? Visibility.Collapsed : Visibility.Visible;
        }

        void Right(string text, bool large)
        {
            right.Text = text;
            right.FontSize = large ? 18 : 13;
            right.FontWeight = large ? FontWeights.SemiBold : FontWeights.Normal;
            right.SetResourceReference(TextBlock.ForegroundProperty, large ? "accent" : "muted");
            Canvas.SetTop(right, large ? 260 : 265);
        }

        /// <summary>`choosing`: nothing is being installed yet. `problem`: what keeps a product on its own from starting.</summary>
        public void Update(bool choosing, string version, string problem, string problemColor)
        {
            var product = Product;
            var off = !product.Chosen || product.State == State.Failed;
            Button.IsChecked = product.Chosen;
            Button.IsHitTestVisible = Button.Focusable = choosing && !alone;
            Button.SetResourceReference(Control.BackgroundProperty, alone || !product.Chosen ? "none" : "surface");
            Button.SetResourceReference(Control.BorderBrushProperty, product.Chosen ? "none" : "rule");
            box.Visibility = choosing && !alone ? Visibility.Visible : Visibility.Collapsed;
            box.SetResourceReference(Border.BackgroundProperty, product.Chosen ? "ink" : "none");
            box.SetResourceReference(Border.BorderBrushProperty, product.Chosen ? "ink" : "faint");
            boxMark.Visibility = product.Chosen ? Visibility.Visible : Visibility.Hidden;
            name.SetResourceReference(TextBlock.ForegroundProperty, product.Chosen ? "ink" : "sub");
            ring.Move(Ring.LitProperty, off ? 0 : 1, 160);
            ring.Move(Ring.ProgressProperty, product.Busy ? product.Progress : 1, 220);

            var updates = product.Installed != null && product.Installed != version;
            Right("", false);
            switch (product.State)
            {
                case State.Waiting: Status(Say.It("等待中", "Waiting"), "muted", null); break;
                case State.Preparing: Status(Say.It("正在准备", "Preparing"), "muted", null); break;
                case State.Extracting: Status(Say.It("正在解压", "Extracting"), "muted", null); break;
                case State.Finishing: Status(Say.It("正在收尾", "Finishing"), "muted", null); break;
                case State.Installed:
                    Status(
                        product.Key == "queen"
                            ? Say.It("已在系统托盘运行", "Running in the system tray")
                            : Say.It("已安装", "Installed"),
                        "ok", Line(CheckMark, 14, "ok"));
                    break;
                case State.Failed: Status(Failure(), "red", Solid(Alert, 14, "red")); break;
                default:
                    if (problem != null) Status(problem, problemColor, Solid(Alert, 14, problemColor));
                    else Status(updates || product.Moves ? product.Kept : product.About, "muted", null);
                    Right(updates ? product.Installed + " → " + version : Say.Size(product.Bytes), false);
                    break;
            }
            if (product.Busy && product.State != State.Waiting) Right(Percent(product), true);
            AutomationProperties.SetName(Button, product.Name + ", " + right.Text + ", " + status.Text);
        }

        public static string Percent(Product product)
        {
            return ((int)(product.Progress * 100)).ToString(CultureInfo.InvariantCulture) + "%";
        }

        string Failure()
        {
            if (Product.ExitCode != Setup.StillRunning)
                return Product.Moves
                    ? Say.It("没移成，还在原来的位置，原因见日志", "Did not move. See the log")
                    : Say.It("没装上，原因见日志", "Did not install. See the log");
            if (Product.Moves)
                return Product.Key == "queen"
                    ? Say.It("没移成，还在原来的位置，请先从托盘退出 Queen", "Did not move. Quit Queen from its tray icon first")
                    : Say.It("没移成，还在原来的位置，请先退出 Formicand", "Did not move. Quit Formicand first");
            return Product.Key == "queen"
                ? Say.It("没装上，请先从托盘退出 Queen", "Did not install. Quit Queen from its tray icon first")
                : Say.It("没装上，请先退出 Formicand", "Did not install. Quit Formicand first");
        }
    }

    /// <summary>The window and the installs it runs.</summary>
    sealed class Setup
    {
        /// <summary>The setup programs' exit code for a product that did not stop.</summary>
        public const int StillRunning = 11;

        static readonly string[] Colors =
        {
            // name, light, dark
            "canvas", "#F7F6F2", "#151618", "surface", "#FCFBF8", "#1C1D20", "control", "#EEEDE9", "#242529",
            "ink", "#1B1B1C", "#F3F3F1", "inverse", "#FFFFFF", "#16171A", "sub", "#515257", "#BCBDC1",
            "muted", "#696B72", "#A0A1A6", "faint", "#73757C", "#929398", "rule", "#E4E4E2", "#2C2D31",
            "edge", "#DADBDD", "#38393E", "accent", "#CE490D", "#FF804C", "ok", "#157953", "#80D6AE",
            "red", "#C93B3B", "#FF8E88", "warn", "#9E5C09", "#EEC071"
        };

        static readonly Lazy<FontFamily> Fonts = new Lazy<FontFamily>(Embedded.Font);

        readonly string program, version, log;
        readonly List<Product> products;
        readonly List<Tile> tiles = new List<Tile>();
        readonly TextBlock title;
        readonly Button minimize, close;
        readonly Panel actions;
        readonly DockPanel place, note;
        readonly bool alone;
        bool choosing = true;
        string shown;
        /// <summary>The folder the owner chose, or null while every product stays where it is.</summary>
        string chosenPlace;
        /// <summary>Why something cannot go where it should, or null.</summary>
        string refusal;

        public readonly Window Window;
        public readonly FrameworkElement Root;

        public Setup(string program, string version, List<Product> products)
        {
            this.program = program;
            this.version = version;
            this.products = products;
            alone = products.Count == 1;
            log = IOPath.Combine(IOPath.GetTempPath(), "Formicand-setup.log");

            using (var stream = Embedded.Open("window.xaml")) Window = (Window)XamlReader.Load(stream);
            Window.FontFamily = Fonts.Value;
            Root = (FrameworkElement)Window.FindName("root");
            title = (TextBlock)Window.FindName("title");
            minimize = (Button)Window.FindName("minimize");
            close = (Button)Window.FindName("close");
            actions = (Panel)Window.FindName("actions");
            place = (DockPanel)Window.FindName("place");
            note = (DockPanel)Window.FindName("note");
            AutomationProperties.SetName(minimize, Say.It("最小化", "Minimize"));
            AutomationProperties.SetName(close, Say.It("关闭", "Close"));
            title.Text = (alone ? products[0].Name : "Formicand") + " " + version + Say.It(" 安装程序", " Setup");
            Window.Icon = Embedded.Image((alone ? products[0].Key : "formicand") + "-icon.png");
            if (alone) Window.Width = 420;

            var row = (Panel)Window.FindName("tiles");
            foreach (var product in products)
            {
                var tile = new Tile(product, alone, (Style)Window.FindResource("tile"));
                if (tiles.Count > 0) tile.Button.Margin = new Thickness(12, 0, 0, 0);
                tile.Button.Click += delegate
                {
                    Aim();
                    Refresh();
                };
                tiles.Add(tile);
                row.Children.Add(tile.Button);
            }

            minimize.Click += delegate { Window.WindowState = WindowState.Minimized; };
            close.Click += delegate { Window.Close(); };
            Window.Closing += delegate(object sender, CancelEventArgs e) { e.Cancel = Busy; };
            Window.PreviewKeyDown += delegate(object sender, System.Windows.Input.KeyEventArgs e)
            {
                if (e.Key == System.Windows.Input.Key.Escape) Window.Close();
            };
            Paint(UsesDark());
        }

        bool Busy
        {
            get { return products.Any(product => product.Busy); }
        }

        IEnumerable<Product> Chosen
        {
            get { return products.Where(product => product.Chosen); }
        }

        /// <summary>Opens the window; returns whether everything chosen was installed.</summary>
        public bool Run()
        {
            Inspect();
            Window.SourceInitialized += delegate { Native.RoundCorners(Window, UsesDark()); };
            Window.Activated += delegate
            {
                // The owner may have quit a program or freed space meanwhile. Otherwise nothing is drawn
                // again: the click that brought the window to the front is on its way to one of the buttons.
                if (!choosing) return;
                Inspect();
                if (Situation() != shown) Refresh();
            };
            UserPreferenceChangedEventHandler changed = delegate
            {
                Window.Dispatcher.BeginInvoke(new Action(delegate
                {
                    Paint(UsesDark());
                    Native.RoundCorners(Window, UsesDark());
                }));
            };
            SystemEvents.UserPreferenceChanged += changed;
            Refresh();
            new Application().Run(Window);
            SystemEvents.UserPreferenceChanged -= changed;
            return !products.Any(product => product.State == State.Failed);
        }

        void Inspect()
        {
            foreach (var product in products) product.Inspect();
            Aim();
        }

        /// <summary>Where each product goes: the chosen place, or where it is. A new one joins the one that is there.</summary>
        public void Aim()
        {
            var there = products.FirstOrDefault(product => product.Installed != null);
            foreach (var product in products)
            {
                if (chosenPlace != null) product.Target = IOPath.Combine(chosenPlace, product.OwnFolder);
                else if (product.Installed == null && there != null)
                    product.Target = IOPath.Combine(Place.Around(there.Folder), product.OwnFolder);
                else product.Target = product.Folder;
            }
            var installed = products.Where(product => product.Installed != null).Select(product => product.Folder).ToList();
            refusal = null;
            foreach (var product in Chosen)
                if (refusal == null)
                    refusal = product.Moves || product.Installed == null && !Place.Same(product.Target, product.Folder)
                        ? Place.Refuses(product.Target, installed)
                        : Place.Away(product.Target);
        }

        /// <summary>Takes the folder the owner picked as the place for the products' own folders.</summary>
        public void Choose(string picked)
        {
            picked = Place.Clean(picked);
            // The product's own folder rather than the one around it.
            if (products.Any(product => Place.Same(picked, product.Folder)) ||
                alone && Place.Same(IOPath.GetFileName(picked), products[0].OwnFolder))
                picked = Place.Around(picked);
            chosenPlace = picked;
            Aim();
            if (products.All(product => Place.Same(product.Target, product.Folder))) chosenPlace = null;
            Aim();
            Refresh();
        }

        void Browse()
        {
            var start = Place.Around(Chosen.Concat(products).First().Target);
            while (start != null && !Directory.Exists(start)) start = IOPath.GetDirectoryName(start);
            var picked = Native.PickFolder(Window, start, Say.It("选择安装位置", "Choose where to install"));
            if (picked != null) Choose(picked);
        }

        static bool UsesDark()
        {
            using (var key = Registry.CurrentUser.OpenSubKey(
                @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                return key != null && Equals(key.GetValue("AppsUseLightTheme"), 0);
        }

        public void Paint(bool dark)
        {
            for (var at = 0; at < Colors.Length; at += 3)
                Color(Colors[at], (Color)ColorConverter.ConvertFromString(Colors[at + (dark ? 2 : 1)]));
            Color("none", System.Windows.Media.Colors.Transparent);
            if (!SystemParameters.HighContrast) return;
            foreach (var name in new[] { "canvas", "surface", "control", "inverse" }) Color(name, SystemColors.WindowColor);
            foreach (var name in new[]
            {
                "ink", "sub", "muted", "faint", "rule", "edge", "accent", "ok", "red", "warn"
            }) Color(name, SystemColors.WindowTextColor);
        }

        void Color(string name, Color color)
        {
            var brush = new SolidColorBrush(color);
            brush.Freeze();
            Window.Resources[name] = brush;
        }

        static string Join(IEnumerable<string> names)
        {
            return string.Join(Say.It(" 和 ", " and "), names);
        }

        string Verb()
        {
            if (Chosen.Any(product => product.Installed == null)) return Say.It("安装", "Install");
            if (Chosen.Any(product => product.Moves)) return Say.It("移动", "Move");
            return Chosen.Any(product => product.Installed != version)
                ? Say.It("更新", "Update")
                : Say.It("重新安装", "Reinstall");
        }

        /// <summary>Free bytes on the drive with this root.</summary>
        public static Func<string, long> FreeSpace = delegate(string root) { return new DriveInfo(root).AvailableFreeSpace; };

        static string DriveOf(string folder)
        {
            return IOPath.GetPathRoot(folder).ToUpperInvariant();
        }

        /// <summary>
        /// The first drive without room for these products and how much it lacks, or null. They install
        /// one after the other, so only one's temporary files are there at a time.
        /// </summary>
        static Tuple<string, long> Short(ICollection<Product> chosen)
        {
            if (chosen.Count == 0) return null;
            var needs = chosen.GroupBy(product => DriveOf(product.Target))
                .ToDictionary(drive => drive.Key, drive => drive.Sum(product => product.Adds));
            var temporary = DriveOf(IOPath.GetTempPath());
            long own;
            needs.TryGetValue(temporary, out own);
            needs[temporary] = own + chosen.Max(product => product.Temporary);
            // System tar cannot open a path with such letters, so the archive is copied beside the new files.
            if (IOPath.GetTempPath().Any(letter => letter > 127))
                foreach (var drive in chosen.GroupBy(product => DriveOf(product.Target)))
                    needs[drive.Key] += drive.Max(product => product.Temporary);
            foreach (var need in needs)
            {
                var missing = need.Value - (Place.Connected(need.Key) ? FreeSpace(need.Key) : 0);
                if (missing > 0) return Tuple.Create(need.Key, missing);
            }
            return null;
        }

        /// <summary>What the owner should know before installing: no room, or programs that will be closed.</summary>
        Tuple<string, string> Problem()
        {
            if (refusal != null) return Tuple.Create(refusal, "red");
            var lacks = Short(Chosen.ToList());
            if (lacks != null)
            {
                // Rounded up, so that freeing what the window asks for is enough.
                var gap = Say.Size((long)(Math.Ceiling(lacks.Item2 / 107374182.4) * 107374182.4));
                var text = string.Format(
                    Say.It("{0} 盘剩余 {1}，还差 {2}", "{0}: has {1} free, {2} short"), Place.DriveName(lacks.Item1),
                    Say.Size(FreeSpace(lacks.Item1)), gap);
                var rest = Chosen.Where(product => product.Key != "queen").ToList();
                if (rest.Count == 1 && Chosen.Count() == 2 && Short(rest) == null)
                    text += Say.It("。可以先不装 Queen", ". You can leave Queen for later");
                return Tuple.Create(text, "red");
            }
            var running = Chosen.Where(product => product.Running).Select(product => product.Name).ToArray();
            if (running.Length == 0) return null;
            return Tuple.Create(
                Say.Chinese
                    ? Verb() + "会关闭正在运行的 " + Join(running) + "，没做完的任务会停下"
                    : "This closes " + Join(running) + " and stops unfinished tasks",
                "warn");
        }

        /// <summary>Everything found on this computer that the choice shows.</summary>
        string Situation()
        {
            var problem = Problem();
            return string.Join("|", products.Select(product => product.Installed + "|" + product.Target)) + "|" +
                Room() + "|" + (problem == null ? "" : problem.Item1);
        }

        public void Refresh()
        {
            var problem = choosing ? Problem() : null;
            shown = choosing ? Situation() : null;
            // A window with one product tells about the program that closes beside its name, the rest below.
            var closes = alone && problem != null && problem.Item2 == "warn";
            foreach (var tile in tiles)
                tile.Update(choosing, version, closes ? problem.Item1 : null, closes ? problem.Item2 : null);
            close.IsEnabled = !Busy;
            actions.Children.Clear();
            place.Children.Clear();
            note.Children.Clear();
            place.Visibility = choosing ? Visibility.Visible : Visibility.Collapsed;
            if (choosing) Offer(problem);
            else if (Busy) Working();
            else Finished();
            var busy = products.FirstOrDefault(product => product.Busy && product.State != State.Waiting);
            Window.Title = (busy == null ? "" : Tile.Percent(busy) + " · ") + title.Text;
        }

        void Offer(Tuple<string, string> problem)
        {
            var closes = problem != null && problem.Item2 == "warn";
            // With one product the window's own close button is enough beside the place.
            if (closes && !alone) Add(Say.It("取消", "Cancel"), "side", Window.Close);
            var verb = Verb();
            var install = Add(
                closes ? (Say.Chinese ? "关闭并" + verb : "Close and " + verb.ToLowerInvariant()) : verb, "main", Confirm);
            install.IsEnabled = Chosen.Any() && (problem == null || closes);

            ShowPlace();
            if (problem != null && !(alone && closes)) Note(problem.Item1, problem.Item2);
            else if (!Chosen.Any()) Note(Say.It("请至少选择一项", "Choose at least one"), null);
            else Note(Room(), null);
        }

        /// <summary>How much the chosen products take and how much is free where they go.</summary>
        string Room()
        {
            var free = string.Join(
                Say.It("，", ", "),
                Chosen.Select(product => DriveOf(product.Target)).Distinct().Where(Place.Connected).Select(root => string.Format(
                    Say.It("{0} 盘剩余 {1}", "{1} free on {0}:"), Place.DriveName(root),
                    Math.Floor(FreeSpace(root) / 1073741824.0).ToString("0", CultureInfo.InvariantCulture) + " GB")));
            return alone
                ? free
                : string.Format(Say.It("共 {0}，", "{0} total, "), Say.Size(Chosen.Sum(product => product.Bytes))) + free;
        }

        /// <summary>The line with the folder the products go in and the button that changes it.</summary>
        void ShowPlace()
        {
            var going = Chosen.Any() ? Chosen.ToList() : products;
            var places = going.Select(product => Place.Around(product.Target))
                .Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            var verb = going.Any(product => product.Installed == null)
                ? Say.It("安装到 ", "Install in ")
                : going.Any(product => product.Moves) ? Say.It("移到 ", "Move to ") : Say.It("安装在 ", "Installed in ");
            var change = Button(Say.It("更改", "Change"), "change", Browse);
            AutomationProperties.SetName(change, Say.It("更改安装位置", "Change where to install"));
            DockPanel.SetDock(change, Dock.Right);
            place.Children.Add(change);
            var text = new TextBlock();
            text.SetResourceReference(TextBlock.ForegroundProperty, "muted");
            text.ToolTip = string.Join("\n", going.Select(product => product.Target));
            place.Children.Add(text);

            actions.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
            change.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
            var room = Window.Width - 40 - actions.DesiredSize.Width - 16 - change.DesiredSize.Width;
            text.Text = places.Count == 1
                ? Fit(text, verb, places[0], room)
                : Say.It("安装在各自原来的位置", "Each stays in its own folder");
        }

        /// <summary>Leaves out folders after the drive until the path fits; its end says most.</summary>
        static string Fit(TextBlock text, string before, string path, double room)
        {
            var root = IOPath.GetPathRoot(path);
            var names = path.Substring(root.Length).Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
            for (var skip = 0; ; skip++)
            {
                text.Text = before + (skip == 0 ? path : root + "…\\" + string.Join("\\", names.Skip(skip)));
                text.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
                if (text.DesiredSize.Width <= room || skip >= names.Length - 1) return text.Text;
            }
        }

        void Working()
        {
            if (!alone)
                Note(Say.It("可以最小化，装好后任务栏图标会闪动", "You can minimize this. The taskbar icon flashes when it is done"), null);
        }

        void Finished()
        {
            var failed = Chosen.Any(product => product.State == State.Failed);
            var formicand = products.FirstOrDefault(product => product.Key == "formicand");
            var opens = formicand != null && formicand.State == State.Installed;
            var queen = products.FirstOrDefault(product => product.Key == "queen");
            if (failed)
            {
                var show = Button(Say.It("查看日志", "Show log"), "link", delegate { Process.Start("notepad.exe", "\"" + log + "\""); });
                show.HorizontalAlignment = HorizontalAlignment.Left;
                note.Children.Add(show);
            }
            else if (products.Any(product => product.Left != null)) Moved();
            else if (opens && queen != null && queen.State == State.Installed)
                Note(Say.It(
                    "在 Formicand 侧栏点「接入 Queen」就能使用 Queen",
                    "Choose Connect Queen in Formicand's sidebar to use Queen"), null);
            if (opens) Add(Say.It("打开 Formicand", "Open Formicand"), failed ? "side" : "main", delegate { Open(formicand); });
            else if (!failed && queen != null) Add(Say.It("开始配对", "Pair a device"), "main", delegate { Open(queen); });
            if (failed) Add(Say.It("重试", "Try again"), "main", Install);
        }

        void Moved()
        {
            var moved = products.Where(product => product.Left != null).ToList();
            var text = Say.It("已移到 ", "Moved to ") + Place.Around(moved[0].Folder);
            var left = moved.Where(product => Directory.Exists(product.Left)).Select(product => product.Left).ToList();
            if (left.Count == 0)
            {
                Note(text, null);
                return;
            }
            Note(text + Say.It("。旧文件夹没有删干净，可以自己删掉", ". Some old files are left for you to delete"), "warn");
            note.ToolTip = string.Join("\n", left);
        }

        void Note(string text, string tone)
        {
            if (tone != null)
            {
                var icon = Tile.Solid(Tile.Alert, 15, tone);
                icon.Margin = new Thickness(0, 0, 8, 0);
                DockPanel.SetDock(icon, Dock.Left);
                note.Children.Add(icon);
            }
            var block = new TextBlock
            {
                Text = text, TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center
            };
            block.SetResourceReference(TextBlock.ForegroundProperty, tone ?? "muted");
            note.Children.Add(block);
        }

        Button Button(string text, string style, Action click)
        {
            var button = new Button { Content = text, Style = (Style)Window.FindResource(style) };
            button.IsDefault = style == "main";
            button.Click += delegate { click(); };
            return button;
        }

        Button Add(string text, string style, Action click)
        {
            var button = Button(text, style, click);
            actions.Children.Add(button);
            return button;
        }

        void Open(Product product)
        {
            Process.Start(new ProcessStartInfo(IOPath.Combine(product.Folder, product.Opens))
            {
                UseShellExecute = true,
                WorkingDirectory = product.Folder
            });
            Window.Close();
        }

        /// <summary>A program opened since the window last looked is shown before it is closed.</summary>
        void Confirm()
        {
            var before = Problem();
            Inspect();
            var now = Problem();
            if (now != null && (before == null || before.Item1 != now.Item1)) Refresh();
            else Install();
        }

        async void Install()
        {
            choosing = false;
            var queue = Chosen.Where(product => product.State != State.Installed).ToList();
            foreach (var product in queue)
            {
                product.State = State.Waiting;
                product.Progress = 0;
            }
            File.WriteAllText(log, "Formicand " + version + "\r\n", Encoding.Unicode);
            Environment.SetEnvironmentVariable("FORMICAND_SETUP_LOG", log);
            Window.TaskbarItemInfo.ProgressState = TaskbarItemProgressState.Normal;
            foreach (var product in queue)
            {
                product.State = State.Preparing;
                Refresh();
                var current = product;
                var position = queue.IndexOf(product);
                // Without /D= a product stays where it is installed. It comes last and has no quotes.
                var elsewhere = product.Installed == null || product.Moves;
                var arguments = "/NCRC /S" + (alone ? "" : " --only=" + product.Key) +
                    (elsewhere ? " /D=" + (alone ? product.Target : Place.Around(product.Target)) : "");
                var from = product.Moves ? product.Folder : null;
                string error = null;
                product.ExitCode = await Task.Run(delegate
                {
                    try
                    {
                        return Native.Run(program, arguments, delegate(long written)
                        {
                            Window.Dispatcher.BeginInvoke(new Action(delegate { Advance(current, written, position, queue.Count); }));
                        });
                    }
                    catch (Win32Exception failure)
                    {
                        error = failure.Message;
                        return -1;
                    }
                });
                product.State = product.ExitCode == 0 ? State.Installed : State.Failed;
                File.AppendAllText(
                    log, product.Name + ": " + (error ?? "exit code " + product.ExitCode) + "\r\n", Encoding.Unicode);
                product.Inspect();
                Aim();
                if (product.State == State.Installed) product.Left = from;
                Refresh();
            }
            var failed = queue.Any(product => product.State == State.Failed);
            Window.TaskbarItemInfo.ProgressState = failed ? TaskbarItemProgressState.Error : TaskbarItemProgressState.None;
            if (!Window.IsActive) Native.Flash(Window);
        }

        /// <summary>How far a product is, from the bytes its setup program and everything that started have written.</summary>
        void Advance(Product product, long written, int position, int count)
        {
            // A late report must not bring back a product that has finished.
            if (!product.Busy) return;
            var total = product.Temporary + product.Bytes;
            product.Progress = Math.Max(product.Progress, Math.Min(0.99, (double)written / total));
            product.State = written < product.Temporary
                ? State.Preparing
                : product.Progress < 0.985 ? State.Extracting : State.Finishing;
            Window.TaskbarItemInfo.ProgressValue = (position + product.Progress) / count;
            Refresh();
        }

        /// <summary>For --render: a reason the place cannot be used.</summary>
        public void Refuse(string reason)
        {
            refusal = reason;
        }

        /// <summary>For --render: the window after `products` were put in a state by hand.</summary>
        public void Show(bool stillChoosing)
        {
            choosing = stillChoosing;
            Refresh();
        }
    }

    static class Native
    {
        const uint CREATE_SUSPENDED = 4, WAIT_TIMEOUT = 258, PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        const int ExtendedLimits = 9, IoAccounting = 8, BreakawayOk = 0x800;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct StartupInfo
        {
            public int Size;
            public string Reserved, Desktop, Title;
            public int X, Y, Width, Height, Columns, Rows, Fill, Flags;
            public short ShowWindow, Reserved2;
            public IntPtr Reserved3, Input, Output, Error;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct ProcessInfo
        {
            public IntPtr Process, Thread;
            public int ProcessId, ThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct IoCounters
        {
            public ulong ReadCount, WriteCount, OtherCount, ReadBytes, WriteBytes, OtherBytes;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct JobAccounting
        {
            public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
            public uint PageFaults, Processes, Active, Terminated;
            public IoCounters Io;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct JobLimits
        {
            public long ProcessTime, JobTime;
            public int Flags;
            public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
            public int ActiveProcesses;
            public UIntPtr Affinity;
            public int Priority, Scheduling;
            public IoCounters Io;
            public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct FlashInfo
        {
            public int Size;
            public IntPtr Window;
            public int Flags, Count, Timeout;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateProcess(
            string program, StringBuilder command, IntPtr process, IntPtr thread, bool inherit, uint flags,
            IntPtr environment, string folder, ref StartupInfo startup, out ProcessInfo started);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateJobObject(IntPtr security, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits limits, int size);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool QueryInformationJobObject(IntPtr job, int kind, out JobAccounting found, int size, IntPtr used);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetExitCodeProcess(IntPtr process, out int code);
        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr OpenProcess(uint access, bool inherit, int process);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);
        [DllImport("dwmapi.dll")]
        static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
        [DllImport("user32.dll")]
        static extern bool FlashWindowEx(ref FlashInfo flash);
        [DllImport("user32.dll")]
        static extern bool ShowWindow(IntPtr window, int how);
        [DllImport("user32.dll")]
        static extern bool SetForegroundWindow(IntPtr window);

        /// <summary>
        /// Runs a program to its end and reports the bytes that it and every
        /// process it started have written, which a job object adds up. The
        /// job sets no limits: Queen, started at the end, goes on in it.
        /// </summary>
        public static int Run(string program, string arguments, Action<long> report)
        {
            var job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new Win32Exception();
            try
            {
                var limits = new JobLimits { Flags = BreakawayOk };
                if (!SetInformationJobObject(job, ExtendedLimits, ref limits, Marshal.SizeOf(limits))) throw new Win32Exception();
                var startup = new StartupInfo();
                startup.Size = Marshal.SizeOf(startup);
                ProcessInfo started;
                if (!CreateProcess(
                    program, new StringBuilder("\"" + program + "\" " + arguments), IntPtr.Zero, IntPtr.Zero, false,
                    CREATE_SUSPENDED, IntPtr.Zero, IOPath.GetTempPath(), ref startup, out started))
                    throw new Win32Exception();
                try
                {
                    // Without the job only the progress is missing.
                    var counted = AssignProcessToJobObject(job, started.Process);
                    ResumeThread(started.Thread);
                    while (WaitForSingleObject(started.Process, 200) == WAIT_TIMEOUT)
                    {
                        JobAccounting found;
                        if (counted && QueryInformationJobObject(
                            job, IoAccounting, out found, Marshal.SizeOf(typeof(JobAccounting)), IntPtr.Zero))
                            report((long)found.Io.WriteBytes);
                    }
                    int code;
                    if (!GetExitCodeProcess(started.Process, out code)) throw new Win32Exception();
                    return code;
                }
                finally
                {
                    CloseHandle(started.Thread);
                    CloseHandle(started.Process);
                }
            }
            finally
            {
                CloseHandle(job);
            }
        }

        /// <summary>The file names of the programs running from a folder.</summary>
        public static List<string> ProgramsUnder(string folder)
        {
            var prefix = folder.TrimEnd('\\') + "\\";
            var names = new List<string>();
            foreach (var process in Process.GetProcesses())
                using (process)
                {
                    var handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process.Id);
                    if (handle == IntPtr.Zero) continue;
                    var size = 32768;
                    var path = new StringBuilder(size);
                    if (QueryFullProcessImageName(handle, 0, path, ref size) &&
                        path.ToString().StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                        names.Add(IOPath.GetFileName(path.ToString()));
                    CloseHandle(handle);
                }
            return names;
        }

        [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
        class FileOpenDialog { }

        /// <summary>IFileDialog up to the last method used here; the ones before it only hold their place.</summary>
        [ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IFileDialog
        {
            [PreserveSig] int Show(IntPtr owner);
            void SetFileTypes();
            void SetFileTypeIndex();
            void GetFileTypeIndex();
            void Advise();
            void Unadvise();
            void SetOptions(uint options);
            void GetOptions(out uint options);
            void SetDefaultFolder();
            void SetFolder(IShellItem folder);
            void GetFolder();
            void GetCurrentSelection();
            void SetFileName();
            void GetFileName();
            void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
            void SetOkButtonLabel();
            void SetFileNameLabel();
            void GetResult(out IShellItem picked);
        }

        [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        interface IShellItem
        {
            void BindToHandler();
            void GetParent();
            void GetDisplayName(uint form, [MarshalAs(UnmanagedType.LPWStr)] out string name);
        }

        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
        static extern void SHCreateItemFromParsingName(
            string path, IntPtr context, [In] ref Guid kind, out IShellItem item);

        /// <summary>Windows' own folder dialog, which .NET Framework does not offer; null when the owner cancels.</summary>
        public static string PickFolder(Window owner, string start, string title)
        {
            const uint pickFolders = 0x20, fileSystemOnly = 0x40, fileSystemPath = 0x80058000;
            const int cancelled = unchecked((int)0x800704C7);
            var dialog = (IFileDialog)new FileOpenDialog();
            uint options;
            dialog.GetOptions(out options);
            dialog.SetOptions(options | pickFolders | fileSystemOnly);
            dialog.SetTitle(title);
            if (start != null)
            {
                var kind = typeof(IShellItem).GUID;
                IShellItem folder;
                SHCreateItemFromParsingName(start, IntPtr.Zero, ref kind, out folder);
                dialog.SetFolder(folder);
            }
            var result = dialog.Show(new WindowInteropHelper(owner).Handle);
            if (result == cancelled) return null;
            Marshal.ThrowExceptionForHR(result);
            IShellItem picked;
            dialog.GetResult(out picked);
            string path;
            picked.GetDisplayName(fileSystemPath, out path);
            return path;
        }

        /// <summary>Rounded corners and a border in the window's shade on Windows 11; Windows 10 ignores both.</summary>
        public static void RoundCorners(Window window, bool dark)
        {
            var handle = new WindowInteropHelper(window).Handle;
            int round = 2, shade = dark ? 1 : 0;
            DwmSetWindowAttribute(handle, 33, ref round, 4);
            DwmSetWindowAttribute(handle, 20, ref shade, 4);
        }

        /// <summary>Brings the setup window that is already open to the front.</summary>
        public static void ShowOther()
        {
            const int restore = 9;
            using (var self = Process.GetCurrentProcess())
                foreach (var process in Process.GetProcessesByName(self.ProcessName))
                    using (process)
                    {
                        if (process.MainWindowHandle == IntPtr.Zero) continue;
                        ShowWindow(process.MainWindowHandle, restore);
                        SetForegroundWindow(process.MainWindowHandle);
                    }
        }

        public static void Flash(Window window)
        {
            // The taskbar button, until the window comes to the front.
            var flash = new FlashInfo { Window = new WindowInteropHelper(window).Handle, Flags = 2 | 12, Count = 3 };
            flash.Size = Marshal.SizeOf(flash);
            FlashWindowEx(ref flash);
        }
    }

    static class Program
    {
        const int CouldNotOpen = 2;

        static string Option(string[] arguments, string name)
        {
            var prefix = "--" + name + "=";
            var found = arguments.FirstOrDefault(argument => argument.StartsWith(prefix, StringComparison.Ordinal));
            return found == null ? null : found.Substring(prefix.Length);
        }

        [STAThread]
        static int Main(string[] arguments)
        {
            var folder = Option(arguments, "render");
            if (folder != null)
            {
                Render(folder);
                return 0;
            }
            bool first;
            using (new Mutex(true, @"Local\FormicandSetupWindow", out first))
            {
                if (first) return Open(arguments);
                Native.ShowOther();
                return 0;
            }
        }

        static int Open(string[] arguments)
        {
            // The setup program deletes its own temporary folder, where this one starts, once the window closes.
            Environment.CurrentDirectory = IOPath.GetTempPath();
            Setup setup;
            try
            {
                var program = Option(arguments, "setup");
                var size = new FileInfo(program).Length;
                var products = new List<Product>();
                var formicand = Option(arguments, "formicand");
                var queen = Option(arguments, "queen");
                if (formicand != null) products.Add(Product.Formicand(formicand.Split(','), size));
                if (queen != null) products.Add(Product.Queen(queen.Split(','), size));
                setup = new Setup(program, Option(arguments, "version"), products);
            }
            catch (Exception error)
            {
                File.WriteAllText(
                    IOPath.Combine(IOPath.GetTempPath(), "Formicand-setup.log"), error.ToString(), Encoding.Unicode);
                return CouldNotOpen;
            }
            return setup.Run() ? 0 : 1;
        }

        static List<Product> Sample(string which)
        {
            var products = new List<Product>();
            if (which != "queen") products.Add(Product.Formicand(new[] { "sample", "856064", "495616" }, 0));
            if (which != "formicand") products.Add(Product.Queen(new[] { "489472", "219136" }, 0));
            return products;
        }

        static void Draw(
            string folder, string name, string which, bool dark, bool choosing, Action<List<Product>> prepare,
            string refusal = null)
        {
            var products = Sample(which);
            Setup.FreeSpace = delegate { return 92341796864; };
            Place.Connected = delegate { return true; };
            foreach (var product in products)
                product.Folder = product.Target = IOPath.Combine(@"C:\Users\张三\AppData\Local\Programs", product.OwnFolder);
            prepare(products);
            var setup = new Setup("", "0.2.0", products);
            setup.Refuse(refusal);
            setup.Paint(dark);
            setup.Show(choosing);
            double width = products.Count == 1 ? 420 : 760, height = 452;
            var root = setup.Root;
            root.Measure(new Size(width, height));
            root.Arrange(new Rect(0, 0, width, height));
            root.UpdateLayout();
            var picture = new RenderTargetBitmap((int)width * 2, (int)height * 2, 192, 192, PixelFormats.Pbgra32);
            picture.Render(root);
            var encoder = new PngBitmapEncoder();
            encoder.Frames.Add(BitmapFrame.Create(picture));
            using (var file = File.Create(IOPath.Combine(folder, name + ".png"))) encoder.Save(file);
        }

        static void Set(Product product, State state, double progress)
        {
            product.State = state;
            product.Progress = progress;
        }

        static void Render(string folder)
        {
            Directory.CreateDirectory(folder);
            Action<List<Product>> nothing = delegate { };
            Action<List<Product>> working = delegate(List<Product> products)
            {
                Set(products[0], State.Extracting, 0.62);
                Set(products[1], State.Waiting, 0);
            };
            Action<List<Product>> done = delegate(List<Product> products)
            {
                foreach (var product in products) Set(product, State.Installed, 1);
            };
            Action<List<Product>> update = delegate(List<Product> products)
            {
                foreach (var product in products)
                {
                    product.Installed = "0.1.0";
                    product.Running = true;
                }
            };
            Action<List<Product>, string> aim = delegate(List<Product> products, string place)
            {
                foreach (var product in products) product.Target = IOPath.Combine(place, product.OwnFolder);
            };
            Action<List<Product>> move = delegate(List<Product> products)
            {
                foreach (var product in products) product.Installed = "0.2.0";
                aim(products, @"D:\Apps");
            };
            Action<List<Product>> moveRunning = delegate(List<Product> products)
            {
                update(products);
                aim(products, @"D:\Apps");
            };
            Action<List<Product>> moved = delegate(List<Product> products)
            {
                done(products);
                foreach (var product in products)
                {
                    product.Left = product.Folder;
                    product.Folder = product.Target = IOPath.Combine(@"D:\Apps", product.OwnFolder);
                }
            };
            Action<List<Product>> failed = delegate(List<Product> products)
            {
                foreach (var product in products) Set(product, State.Installed, 1);
                Set(products.Last(), State.Failed, 0);
                products.Last().ExitCode = Setup.StillRunning;
            };
            Action<List<Product>> stayed = delegate(List<Product> products)
            {
                move(products);
                failed(products);
            };
            foreach (var chinese in new[] { true, false })
            {
                Say.Chinese = chinese;
                var language = chinese ? "zh" : "en";
                foreach (var dark in new[] { false, true })
                {
                    var suffix = "-" + language + (dark ? "-dark" : "-light");
                    Draw(folder, "choose" + suffix, "both", dark, true, nothing);
                    Draw(folder, "one" + suffix, "both", dark, true, products => products[1].Chosen = false);
                    Draw(folder, "working" + suffix, "both", dark, false, working);
                    Draw(folder, "done" + suffix, "both", dark, false, done);
                    Draw(folder, "update" + suffix, "both", dark, true, update);
                    Draw(folder, "full" + suffix, "both", dark, true, delegate
                    {
                        Setup.FreeSpace = delegate { return 1610612736; };
                    });
                    Draw(folder, "failed" + suffix, "both", dark, false, failed);
                    Draw(folder, "move" + suffix, "both", dark, true, move);
                    Draw(folder, "move-running" + suffix, "both", dark, true, moveRunning);
                    Draw(folder, "moved" + suffix, "both", dark, false, moved);
                    Draw(folder, "stayed" + suffix, "both", dark, false, stayed);
                    Draw(folder, "apart" + suffix, "both", dark, true, delegate(List<Product> products)
                    {
                        foreach (var product in products) product.Installed = "0.1.0";
                        products[0].Folder = products[0].Target = @"D:\Apps\Formicand";
                    });
                    Draw(
                        folder, "refused" + suffix, "both", dark, true, products => aim(products, @"C:\Program Files"),
                        Say.It("这里需要管理员权限，请换一个位置", "This needs administrator rights. Choose another folder"));
                    foreach (var which in new[] { "formicand", "queen" })
                    {
                        Draw(folder, which + "-choose" + suffix, which, dark, true, nothing);
                        Draw(folder, which + "-move" + suffix, which, dark, true, moveRunning);
                        Draw(folder, which + "-moved" + suffix, which, dark, false, moved);
                        Draw(folder, which + "-stayed" + suffix, which, dark, false, stayed);
                        Draw(folder, which + "-full" + suffix, which, dark, true, delegate
                        {
                            Setup.FreeSpace = delegate { return 483183820; };
                        });
                        Draw(folder, which + "-working" + suffix, which, dark, false,
                            products => Set(products[0], State.Extracting, 0.25));
                        Draw(folder, which + "-done" + suffix, which, dark, false, done);
                        Draw(folder, which + "-update" + suffix, which, dark, true, update);
                        Draw(folder, which + "-failed" + suffix, which, dark, false, failed);
                    }
                }
            }
        }
    }
}
