$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ComputerFixtureNative {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder name, int size);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, IntPtr pid);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetSystemMenu(IntPtr window, bool revert);
    [DllImport("user32.dll")] public static extern bool TrackPopupMenu(IntPtr menu, uint flags, int x, int y, int reserved, IntPtr owner, IntPtr rect);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
}
"@
[void][ComputerFixtureNative]::SetProcessDpiAwarenessContext([IntPtr](-4))
$process = [Diagnostics.Process]::GetCurrentProcess()
$script:counts = @(0,0)
$script:forms = @()
$script:buttons = @()
$script:edits = @()
$script:saved = @("","")
$script:focusLosses = 0
$script:watchTyping = $false
function Target($form) {
    $handle = $form.Handle
    $name = New-Object Text.StringBuilder 256
    [void][ComputerFixtureNative]::GetClassName($handle,$name,256)
    $thread = [ComputerFixtureNative]::GetWindowThreadProcessId($handle,[IntPtr]::Zero)
    return @{pid=$PID;windowId=$handle.ToInt64();application=([IO.Path]::GetFileName($process.MainModule.FileName));title=$form.Text;bundleId="win:${PID}:$($process.StartTime.ToFileTimeUtc()):${thread}:$name"}
}
function Reply($value) { [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress -Depth 5)); [Console]::Out.Flush() }
foreach ($index in 0,1) {
    $form = New-Object Windows.Forms.Form
    $form.Text = "Formicand Test Window $index"
    $form.StartPosition = 'Manual'
    $form.SetBounds((32+18*$index),(128+18*$index),400,220)
    $button = New-Object Windows.Forms.Button
    $button.FlatStyle = 'System'
    $button.Text = "Fixture Button $index"
    $button.SetBounds(24,24,150,32)
    $button.Tag = $index
    $button.Add_Click({ param($sender,$eventArgs) $n=[int]$sender.Tag; $script:counts[$n]++; $script:saved[$n]=$script:edits[$n].Text })
    $form.Controls.Add($button)
    $edit=New-Object Windows.Forms.TextBox
    $edit.AccessibleName = "Fixture edit $index"
    if ($index -eq 1) {
        $edit.Add_LostFocus({ if ($script:watchTyping) { $script:focusLosses++ } })
    }
    $edit.SetBounds(24,68,160,24)
    $form.Controls.Add($edit)
    $script:edits += $edit
    $form.Show()
    $script:forms += $form
    $script:buttons += $button
}
try {
    $inputReader = New-Object IO.StreamReader ([Console]::OpenStandardInput())
    Reply @{targets=@((Target $forms[0]),(Target $forms[1])); programDescription=$process.MainModule.FileVersionInfo.FileDescription}
    $pending = $inputReader.ReadLineAsync()
    while ($true) {
        [Windows.Forms.Application]::DoEvents()
        if ($pending.IsCompleted) {
            $command=$pending.GetAwaiter().GetResult()
            if ($null -eq $command -or $command -eq 'quit') {break}
            switch ($command) {
                'menu' {
                    $script:menuTimer=New-Object Windows.Forms.Timer
                    $script:menuTimer.Interval=120
                    $script:menuTimer.Add_Tick({
                        $script:menuTimer.Stop()
                        $owner=$forms[0]
                        $menu=[ComputerFixtureNative]::GetSystemMenu($owner.Handle,$false)
                        [void][ComputerFixtureNative]::TrackPopupMenu($menu,256,$owner.Left+20,$owner.Top+30,0,$owner.Handle,[IntPtr]::Zero)
                        $script:menuTimer.Dispose()
                    })
                    $script:menuTimer.Start()
                }
                'minimize' {$forms[0].WindowState='Minimized'}
                'foreground' {$forms[1].Activate(); [void]$edits[1].Focus()}
                'expose' {$forms[1].Hide()}
                'cover' {$forms[1].Show(); $forms[1].Activate()}
                'cover-without-focus' {$forms[1].TopMost=$true}
                'move' {$forms[0].Left += 30}
                'watch-typing' {$script:watchTyping=$true; $script:focusLosses=0}
                'close-b' {$forms[1].Close()}
                'password' {
                    $edit=New-Object Windows.Forms.TextBox
                    $edit.AccessibleName='Fixture password'
                    $edit.UseSystemPasswordChar=$true
                    $edit.Text='fixture-secret'
                    $edit.SetBounds(24,80,160,20)
                    $forms[0].Controls.Add($edit)
                }
                'deep-tree' {
                    $parent=$forms[0]
                    foreach ($level in 1..12) {
                        $group=New-Object Windows.Forms.GroupBox
                        $group.Text="Level $level"
                        $group.SetBounds(0,0,100,100)
                        $parent.Controls.Add($group)
                        $parent=$group
                    }
                }
            }
            [Windows.Forms.Application]::DoEvents()
            Reply @{counts=$counts; saved=$saved; bText=$edits[1].Text; bFocused=$edits[1].Focused; focusLosses=$focusLosses; minimized=($forms[0].WindowState -eq 'Minimized'); foreground=[ComputerFixtureNative]::GetForegroundWindow().ToInt64()}
            $pending = $inputReader.ReadLineAsync()
        }
        [Threading.Thread]::Sleep(8)
    }
} finally {foreach ($form in $forms){$form.Dispose()}}
