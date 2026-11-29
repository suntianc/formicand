using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// Capture only the requested rectangles of the test window after DWM composition.
// Electron's capturePage misses native visuals layered over the renderer.
class MotionScreen {
    [StructLayout(LayoutKind.Sequential)]
    struct NativeRect {
        public int left, top, right, bottom;
        public Rectangle Box { get { return Rectangle.FromLTRB(left, top, right, bottom); } }
    }
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr window, out Rectangle bounds);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr window, ref Point point);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out NativeRect frame);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] static extern int SetWindowRgn(IntPtr window, IntPtr region, bool redraw);
    [DllImport("user32.dll")] static extern int GetWindowRgn(IntPtr window, IntPtr region);
    [DllImport("gdi32.dll")] static extern int GetRgnBox(IntPtr region, out NativeRect frame);
    [DllImport("gdi32.dll")] static extern IntPtr CreateRectRgn(int left, int top, int right, int bottom);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr window);
    [DllImport("dwmapi.dll")] static extern int DwmFlush();
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr target, int x, int y, int w, int h,
        IntPtr source, int left, int top, int operation);

    static Rectangle PixelBox(string[] args, int i, double scale) {
        var bounds = new int[4];
        for (int n = 0; n < bounds.Length; n++)
            bounds[n] = (int)Math.Round(double.Parse(args[i+n], CultureInfo.InvariantCulture) * scale);
        return Rectangle.FromLTRB(bounds[0], bounds[1], bounds[2], bounds[3]);
    }

    // The renderer keeps its normal layout. Only expose the measured area of its HWND,
    // on a secondary monitor when available, otherwise in the primary lower-left corner.
    // The caller keeps it fully transparent until the OS confirms both clipping and placement.
    static void Place(IntPtr window, string[] args, double scale) {
        Rectangle clip = PixelBox(args, 3, scale);
        for (int i = 7; i < args.Length; i += 4) clip = Rectangle.Union(clip, PixelBox(args, i, scale));
        clip.Inflate(5, 5);
        NativeRect frame;
        var origin = new Point(0, 0);
        if (!GetWindowRect(window, out frame) || !ClientToScreen(window, ref origin))
            throw new InvalidOperationException("Cannot locate the transparent test window.");
        clip.Offset(origin.X - frame.left, origin.Y - frame.top);
        if (!new Rectangle(0, 0, frame.Box.Width, frame.Box.Height).Contains(clip))
            throw new InvalidOperationException("Requested sample is outside the test window.");
        var screen = Screen.PrimaryScreen;
        foreach (var display in Screen.AllScreens) if (!display.Primary) { screen = display; break; }
        var work = screen.WorkingArea;
        var corner = new Rectangle(work.Left, work.Bottom - Math.Min(150, work.Height / 5),
            Math.Min(420, work.Width / 3), Math.Min(150, work.Height / 5));
        // Leave space for an auto-hidden taskbar to rise below the sample.
        var at = new Rectangle(corner.Left + 8, corner.Bottom - 52 - clip.Height, clip.Width, clip.Height);
        var moved = at;
        moved.Offset(15, -15);
        if (!corner.Contains(at) || !corner.Contains(moved)) throw new InvalidOperationException("Requested sample exceeds the lower-left corner.");
        var region = CreateRectRgn(clip.Left, clip.Top, clip.Right, clip.Bottom);
        if (region == IntPtr.Zero) throw new InvalidOperationException("Cannot allocate the clipping region.");
        if (SetWindowRgn(window, region, true) == 0) {
            DeleteObject(region);
            throw new InvalidOperationException("Cannot clip the transparent test window.");
        }
        // HWND_TOP exposes only the clipped region in the normal, non-topmost band.
        // SWP_NOACTIVATE preserves the foreground window and its keyboard focus.
        if (!SetWindowPos(window, IntPtr.Zero, at.X - clip.X, at.Y - clip.Y, 0, 0, 0x0011))
            throw new InvalidOperationException("Cannot move the transparent test window.");
        var check = CreateRectRgn(0, 0, 0, 0);
        try {
            NativeRect actual;
            if (GetWindowRgn(window, check) != 2 || GetRgnBox(check, out actual) != 2 ||
                actual.Box != clip || !GetWindowRect(window, out frame))
                throw new InvalidOperationException("The OS did not apply the requested clipping region.");
            var visible = actual.Box;
            visible.Offset(frame.left, frame.top);
            if (visible != at) throw new InvalidOperationException("The OS did not apply the requested lower-left placement.");
            Console.WriteLine("{0} {1} {2} {3} {4} {5} {6} {7}", at.X, at.Y, at.Width, at.Height, corner.X, corner.Y, corner.Width, corner.Height);
        } finally { DeleteObject(check); }
    }

    static bool Owned(IntPtr window, Rectangle box) {
        foreach (Point pt in new [] { new Point(box.Left,box.Top), new Point(box.Right-1,box.Top),
                 new Point(box.Left,box.Bottom-1), new Point(box.Right-1,box.Bottom-1),
                 new Point(box.Left + box.Width / 2, box.Top + box.Height / 2) }) {
            var hit = WindowFromPoint(pt);
            if (GetAncestor(hit, 2) != window && GetAncestor(hit, 3) != window) return false;
        }
        return true;
    }

    static void SaveContext(IntPtr window, IntPtr desktop, Rectangle box, string path) {
        box.Inflate(24, 24);
        if (!Owned(window,box) || File.Exists(path)) return;
        using (var sample = new Bitmap(box.Width, box.Height)) {
            using (var g=Graphics.FromImage(sample)) {
                var dest=g.GetHdc();
                try {
                    if (!BitBlt(dest,0,0,box.Width,box.Height,desktop,box.X,box.Y,0x40CC0020)) return;
                } finally { g.ReleaseHdc(dest); }
            }
            if (Owned(window,box)) sample.Save(path,System.Drawing.Imaging.ImageFormat.Png);
        }
    }

    static int[] Sample(IntPtr window, IntPtr desktop, Rectangle box, int[] first, string output, string diagnostic, bool report) {
        IntPtr root;
        int attempts = 0;
        for (;;) {
            IntPtr hit = WindowFromPoint(new Point(box.Left + box.Width / 2, box.Top + box.Height / 2));
            root = GetAncestor(hit, 2);
            if (Owned(window,box)) break;
            // Shell popups may overlap a foreground window briefly. Only sample after they leave.
            if (++attempts < 150) { Thread.Sleep(75); continue; }
            uint owner, actual;
            GetWindowThreadProcessId(window, out owner);
            GetWindowThreadProcessId(root, out actual);
            throw new InvalidOperationException(String.Format("Sample {0} expected window {1} (pid {2}), found window {3} (pid {4}).", box, window, owner, root, actual));
        }
        using (var image = new Bitmap(box.Width, box.Height)) {
            using (var graphics = Graphics.FromImage(image)) {
                var target = graphics.GetHdc();
                try {
                    if (!BitBlt(target, 0, 0, box.Width, box.Height, desktop, box.X, box.Y, 0x40CC0020))
                        throw new InvalidOperationException("Cannot capture the composited desktop.");
                } finally { graphics.ReleaseHdc(target); }
            }
            if (!Owned(window,box)) throw new InvalidOperationException("The sampled test area was covered during capture.");
            var bg = image.GetPixel(0, 0);
            if (output != null) image.Save(output, System.Drawing.Imaging.ImageFormat.Png);
            int ink = 0, minX = box.Width, minY = box.Height, maxX = -1, maxY = -1, darkest = 765, lightest = 0;
            uint hash = 2166136261;
            var colors = new HashSet<int>();
            var pixels = new int[box.Width * box.Height];
            int maxDelta = 0;
            for (int y = 0; y < box.Height; y++) for (int x = 0; x < box.Width; x++) {
                var p = image.GetPixel(x, y);
                int index = y * box.Width + x;
                pixels[index] = p.ToArgb();
                if (first != null) {
                    Color old = Color.FromArgb(first[index]);
                    maxDelta = Math.Max(maxDelta, Math.Max(Math.Abs(p.R - old.R), Math.Max(Math.Abs(p.G - old.G), Math.Abs(p.B - old.B))));
                }
                darkest = Math.Min(darkest, p.R + p.G + p.B);
                lightest = Math.Max(lightest, p.R + p.G + p.B);
                hash = unchecked((hash ^ (uint)p.ToArgb()) * 16777619);
                if (Math.Max(Math.Abs(p.R - bg.R), Math.Max(Math.Abs(p.G - bg.G), Math.Abs(p.B - bg.B))) < 20) continue;
                colors.Add(p.ToArgb() & 0xffffff);
                ink++;
                minX = Math.Min(x, minX); maxX = Math.Max(x, maxX);
                minY = Math.Min(y, minY); maxY = Math.Max(y, maxY);
            }
            if (ink == 0 && first != null && diagnostic != null) SaveContext(window,desktop,box,diagnostic);
            if (report) {
                Console.Write("{0} {1} {2} {3} {4} {5} {6} {7} {8} {9} {10} {11} {12} {13} {14}", hash, ink, bg.ToArgb() & 0xffffff, minX, minY, maxX, maxY, darkest, lightest,box.X,box.Y,box.Width,box.Height,maxDelta,String.Join(",",colors));
                if (Environment.GetEnvironmentVariable("MOTION_TEST_PIXELS") == "1") {
                    var bgra = new byte[pixels.Length * 4];
                    Buffer.BlockCopy(pixels, 0, bgra, 0, bgra.Length);
                    Console.Write(" " + Convert.ToBase64String(bgra));
                }
                Console.WriteLine();
            }
            return pixels;
        }
    }

    static void Main(string[] args) {
        SetThreadDpiAwarenessContext(new IntPtr(-4)); // Per-monitor v2. Coordinates are physical screen pixels.
        var window = new IntPtr(long.Parse(args[0]));
        double viewport = double.Parse(args[2], CultureInfo.InvariantCulture);
        Rectangle initial;
        if (!GetClientRect(window, out initial)) throw new InvalidOperationException("Missing native client bounds.");
        double scale = initial.Width / viewport;
        if (args[1] == "place") { Place(window, args, scale); return; }
        Marshal.ThrowExceptionForHR(DwmFlush());
        int frames = int.Parse(args[1]);
        var desktop = GetDC(IntPtr.Zero);
        var reference = new Dictionary<int, int[]>();
        bool raised = false;
        try {
            NativeRect start;
            if (!GetWindowRect(window, out start)) throw new InvalidOperationException("The test window is unavailable.");
            // Only the verified lower-left crop is exposed. A foreground app may
            // cover the normal Z band; raise the crop for this acquisition without focus.
            var firstBox = PixelBox(args, 3, scale);
            var firstOrigin = new Point();
            if (!ClientToScreen(window, ref firstOrigin)) throw new InvalidOperationException("Missing sample origin.");
            firstBox.Offset(firstOrigin);
            if (!Owned(window, firstBox)) {
                raised = SetWindowPos(window, new IntPtr(-1), 0, 0, 0, 0, 0x0013);
                if (!raised) throw new InvalidOperationException("Cannot present the clipped sample window.");
                Marshal.ThrowExceptionForHR(DwmFlush());
            }
            bool move = Environment.GetEnvironmentVariable("MOTION_TEST_MOVE_WINDOW") == "1";
            var offsets = new [] {0, 3, 6, 10, 15, 12, 8, 3, 0};
            if (Environment.GetEnvironmentVariable("MOTION_TEST_SETTLE") == "1") {
                // Showing a formerly transparent HWND and returning the visuals to CSS can
                // take different compositor frames. Wait for unchanged real pixels on all
                // three controls, bound the handoff, then start a separate strict acquisition.
                var last = new Dictionary<int, int[]>();
                int unchanged = 0;
                for (int attempt = 0; unchanged < 2; attempt++) {
                    if (attempt == 10) throw new InvalidOperationException("Reduced-motion indicators did not settle after the composition handoff.");
                    bool same = true;
                    var origin = new Point(0, 0);
                    if (!ClientToScreen(window, ref origin)) throw new InvalidOperationException("Missing test window.");
                    for (int i = 3; i < args.Length; i += 4) {
                        var box = PixelBox(args, i, scale);
                        box.Offset(origin);
                        var values = Sample(window, desktop, box, null, null, null, false);
                        int[] old;
                        if (!last.TryGetValue(i, out old) || !System.Linq.Enumerable.SequenceEqual(values, old)) same = false;
                        last[i] = values;
                    }
                    unchanged = same ? unchanged + 1 : 0;
                    Console.Error.WriteLine("handoff sample {0}: {1}", attempt+1, same ? "unchanged" : "changed");
                    Thread.Sleep(71);
                }
                foreach (var pair in last) reference[pair.Key] = pair.Value;
            }
            for (int frame = 0; frame < frames; frame++) {
                if (frame != 0) Thread.Sleep(71);
                if (move) {
                    int d = offsets[Math.Min(frame, offsets.Length - 1)];
                    if (!SetWindowPos(window, IntPtr.Zero, start.left+d, start.top-d, 0, 0, 0x0015))
                        throw new InvalidOperationException("Cannot move the clipped test window.");
                }
                Rectangle client;
                Point origin = new Point(0, 0);
                if (!GetClientRect(window, out client) || !ClientToScreen(window, ref origin))
                    throw new InvalidOperationException("Test window client bounds are unavailable.");
                // Obtain a physical scale independently from the HWND and the renderer's CSS viewport.
                // It includes both Chromium's forced device scale and WebContents zoom on this monitor.
                for (int i = 3; i < args.Length; i += 4) {
                    var box = PixelBox(args, i, scale);
                    box.Offset(origin);
                    int[] first;
                    reference.TryGetValue(i, out first);
                    string output=Environment.GetEnvironmentVariable("MOTION_TEST_SCREEN_PNG");
                    if (String.IsNullOrEmpty(output)) output = null;
                    var pixels = Sample(window, desktop, box, first,
                          frame == 0 && i == 3 ? output : null, output == null ? null : output+"-missing-"+i+".png", true);
                    if (first == null) reference[i] = pixels;
                }
            }
        } finally {
            if (raised) SetWindowPos(window, new IntPtr(-2), 0, 0, 0, 0, 0x0013);
            ReleaseDC(IntPtr.Zero, desktop);
        }
    }
}
