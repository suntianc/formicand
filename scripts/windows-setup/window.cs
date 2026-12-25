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
// With both products the owner chooses; with one, installing starts at once
// unless that product is running or the disk is full.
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
        string uninstallKey, locationKey, defaultFolder;

        public bool Chosen = true;
        public State State;
        public double Progress;
        public int ExitCode;
        public string Installed, Folder;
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
                defaultFolder = "Formicand",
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
                defaultFolder = "Formicand Agent",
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
            if (string.IsNullOrEmpty(Folder))
                Folder = IOPath.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", defaultFolder);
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

        /// <summary>An update of Formicand removes the old files first; Queen's old files stay until the new ones are in place.</summary>
        public long Adds
        {
            get { return Installed != null && Key == "formicand" ? 0 : Bytes; }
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
                    else Status(updates ? product.Kept : product.About, "muted", null);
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
                return Say.It("没装上，原因见日志", "Did not install. See the log");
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
        readonly DockPanel note;
        readonly bool alone;
        bool choosing = true;
        string shown;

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
                tile.Button.Click += delegate { Refresh(); };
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
            if (alone && Problem() == null) Window.Loaded += delegate { Install(); };
            new Application().Run(Window);
            SystemEvents.UserPreferenceChanged -= changed;
            return !products.Any(product => product.State == State.Failed);
        }

        void Inspect()
        {
            foreach (var product in products) product.Inspect();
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
            return Chosen.Any(product => product.Installed != version)
                ? Say.It("更新", "Update")
                : Say.It("重新安装", "Reinstall");
        }

        static DriveInfo Drive()
        {
            return new DriveInfo(IOPath.GetPathRoot(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)));
        }

        public static Func<long> FreeSpace = delegate { return Drive().AvailableFreeSpace; };

        /// <summary>The products install one after the other, so only one's temporary files are there at a time.</summary>
        static long Missing(ICollection<Product> chosen)
        {
            if (chosen.Count == 0) return 0;
            return chosen.Sum(product => product.Adds) + chosen.Max(product => product.Temporary) - FreeSpace();
        }

        string DriveName()
        {
            return Drive().Name.Substring(0, 1);
        }

        /// <summary>What the owner should know before installing: no room, or programs that will be closed.</summary>
        Tuple<string, string> Problem()
        {
            var missing = Missing(Chosen.ToList());
            if (missing > 0)
            {
                // Rounded up, so that freeing what the window asks for is enough.
                var gap = Say.Size((long)(Math.Ceiling(missing / 107374182.4) * 107374182.4));
                var text = string.Format(
                    Say.It("{0} 盘剩余 {1}，还差 {2}", "{0}: has {1} free, {2} short"), DriveName(), Say.Size(FreeSpace()), gap);
                var rest = Chosen.Where(product => product.Key != "queen").ToList();
                if (rest.Count == 1 && Chosen.Count() == 2 && Missing(rest) <= 0)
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
            return string.Join("|", products.Select(product => product.Installed)) + "|" + Free() + "|" +
                (problem == null ? "" : problem.Item1);
        }

        public void Refresh()
        {
            var problem = choosing ? Problem() : null;
            shown = choosing ? Situation() : null;
            foreach (var tile in tiles)
                tile.Update(
                    choosing, version, alone && problem != null ? problem.Item1 : null, problem == null ? null : problem.Item2);
            close.IsEnabled = !Busy;
            actions.Children.Clear();
            note.Children.Clear();
            if (choosing) Offer(problem);
            else if (Busy) Working();
            else Finished();
            var busy = products.FirstOrDefault(product => product.Busy && product.State != State.Waiting);
            Window.Title = (busy == null ? "" : Tile.Percent(busy) + " · ") + title.Text;
        }

        void Offer(Tuple<string, string> problem)
        {
            if (!alone)
            {
                if (problem != null) Note(problem.Item1, problem.Item2);
                else if (!Chosen.Any()) Note(Say.It("请至少选择一项", "Choose at least one"), null);
                else
                    Note(
                        string.Format(
                            Say.It("共 {0}，{1} 盘剩余 {2}", "{0} total, {2} free on {1}:"),
                            Say.Size(Chosen.Sum(product => product.Bytes)), DriveName(), Free()),
                        null);
            }
            var closes = problem != null && problem.Item2 == "warn";
            if (closes) Add(Say.It("取消", "Cancel"), "side", Window.Close);
            var verb = Verb();
            var install = Add(
                closes ? (Say.Chinese ? "关闭并" + verb : "Close and " + verb.ToLowerInvariant()) : verb, "main", Confirm);
            install.IsEnabled = Chosen.Any() && (problem == null || closes);
        }

        static string Free()
        {
            return Math.Floor(FreeSpace() / 1073741824.0).ToString("0", CultureInfo.InvariantCulture) + " GB";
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
            else if (opens && queen != null && queen.State == State.Installed)
                Note(Say.It(
                    "在 Formicand 侧栏点「接入 Queen」就能使用 Queen",
                    "Choose Connect Queen in Formicand's sidebar to use Queen"), null);
            if (opens) Add(Say.It("打开 Formicand", "Open Formicand"), failed ? "side" : "main", delegate { Open(formicand); });
            else if (!failed && queen != null) Add(Say.It("开始配对", "Pair a device"), "main", delegate { Open(queen); });
            if (failed) Add(Say.It("重试", "Try again"), "main", Install);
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
                var arguments = "/NCRC /S" + (alone ? "" : " --only=" + product.Key);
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

        static void Draw(string folder, string name, string which, bool dark, bool choosing, Action<List<Product>> prepare)
        {
            var products = Sample(which);
            Setup.FreeSpace = delegate { return 92341796864; };
            prepare(products);
            var setup = new Setup("", "0.2.0", products);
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
            Action<List<Product>> failed = delegate(List<Product> products)
            {
                foreach (var product in products) Set(product, State.Installed, 1);
                Set(products.Last(), State.Failed, 0);
                products.Last().ExitCode = Setup.StillRunning;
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
                    foreach (var which in new[] { "formicand", "queen" })
                    {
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
