/**
 * @file tool/computerIO.ts
 * @description computer-use 工具面的 I/O 层（feat/computer-use P0，方案 §3.1）：Windows 桌面
 *  截图 / 鼠标键盘注入 / UIA 控件树的唯一实现位。
 *
 *  进程模型：常驻 helper 子进程（JSON-line stdio）——每个动作单起 PowerShell + Add-Type 内联编译
 *  C# 单次 0.5~1.5s，3~5 步任务延迟不可接受；helper 一次加载 UIAutomationClient / 编译一次，
 *  截图/点击/键盘/UIA 全走它。用 powershell.exe（5.1，自带 UIAutomationClient 程序集），
 *  PowerShell 7 默认没有——勿改成 pwsh。
 *
 *  分层红线：本文件零 import 主仓 agent 内部（runAgent/压缩/召回零依赖）——只 import node 内建。
 *  后期同一 I/O 层可包 MCP server 对外（方案 §6），注册层（registry/computer.ts）是薄壳。
 *
 *  DPI 与坐标系：helper 启动即声明 Per-Monitor DPI Aware（SetProcessDpiAwareness(2)，失败回退
 *  SetProcessDPIAware），坐标统一虚拟桌面物理像素（GetSystemMetrics 76-79），截图结果回传屏幕
 *  尺寸/缩放/原点 + 降采样系数，模型才有 grounding 依据（「看着点在按钮上、实际偏一格」的防线）。
 *
 *  清理：随调用方传入的 abortSignal（中止即杀 helper，硬停——helper 无优雅取消通道；下次调用
 *  自动重启）与宿主进程退出（exit 钩子同步 kill）清理；helper 崩溃/超时同样杀掉重建。
 *  stdio pipe 全部 unref——helper 不拖住宿主事件循环。
 *
 *  ★ 脚本编码双约束（改动脚本前必读）：
 *  ① 本文件里 PS 脚本是一个 TS 模板字符串——脚本内禁止出现裸反引号（会终止模板字面量），
 *    PS 的 tab 切分一律用 [char]9 而非 `t；
 *  ② 脚本内容必须纯 ASCII：PS 5.1 读无 BOM 的 UTF-8 脚本按 ANSI 解码，任何非 ASCII 字符
 *    （中文注释、省略号、破折号）都会乱码。C# 转义序列在模板里写成 \\t 形态（产物是单反斜杠）。
 */
import { spawn, type ChildProcess } from "child_process";
import { writeFileSync } from "fs";
import os from "os";
import path from "path";

/** 截图降采样长边上限（方案 §3.5：长边 ≤1536，控 1500 token/张 × 保留区重发的预算）。 */
export const SCREENSHOT_MAX_EDGE = 1536;
/** JPEG 质量（截图走 JPEG 而非 PNG：base64 体积差数倍，文本清晰度在 1536 长边下可接受）。 */
const SCREENSHOT_JPEG_QUALITY = 85;
/** type_text 单次字符上限（防失控注入；超过走分段）。 */
export const TYPE_TEXT_MAX_CHARS = 4000;
/** UIA 树默认/上限参数（深度、节点数）：整棵树可能巨大，默认就裁剪，Node 侧再受 maxOutputCharacters 截断兜底。 */
export const UIA_DEFAULT_DEPTH = 8;
export const UIA_MAX_DEPTH = 12;
export const UIA_DEFAULT_NODES = 250;
export const UIA_MAX_NODES = 600;

/** helper 脚本落点（os.tmpdir 固定名，每次 spawn 前覆写保持版本同步；内容纯 ASCII）。 */
const HELPER_SCRIPT_PATH = path.join(os.tmpdir(), "deepseeker-computer-helper.ps1");

/** helper PowerShell 脚本。常量段与 C# 源在同一脚本内；协议 = JSON-line（请求 {id,op,args} / 响应 {id,ok,data|error}）。
 *  导出仅测试消费（纯 ASCII 守门断言）——生产路径除写盘外不读。 */
export const HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$in  = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
$out = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object System.Text.UTF8Encoding($false)))
$dscCs = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class DscWin {
    [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
    [DllImport("kernel32.dll")] public static extern uint GetTickCount();
    public const int SM_X = 76; public const int SM_Y = 77; public const int SM_W = 78; public const int SM_H = 79; public const int SM_MONS = 80;
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }
    [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
    const uint INPUT_KEYBOARD = 1; const uint KEYEVENTF_KEYUP = 2; const uint KEYEVENTF_UNICODE = 4;
    public static void MakeDpiAware() {
        try { if (SetProcessDpiAwareness(2) == 0) return; } catch { }
        try { SetProcessDPIAware(); } catch { }
    }
    public static int PrimaryDpi() {
        try { using (System.Drawing.Graphics g = System.Drawing.Graphics.FromHwnd(IntPtr.Zero)) { return (int)Math.Round(g.DpiX); } }
        catch { return 96; }
    }
    public static long LastInputWallMs() {
        try {
            LASTINPUTINFO li = new LASTINPUTINFO();
            li.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
            if (!GetLastInputInfo(ref li)) return 0;
            uint age = GetTickCount() - li.dwTime;
            return (long)(DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond) - age;
        } catch { return 0; }
    }
    public static void Wheel(int delta) {
        mouse_event(MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)delta), UIntPtr.Zero);
    }
    public static string ForegroundInfo() {
        IntPtr h = GetForegroundWindow();
        if (h == IntPtr.Zero) return "?\\t?";
        uint pid; GetWindowThreadProcessId(h, out pid);
        string proc = "?";
        try { proc = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { }
        StringBuilder sb = new StringBuilder(512);
        GetWindowText(h, sb, 512);
        string title = sb.ToString();
        if (title.Length == 0) title = "?";
        return proc + "\\t" + title;
    }
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr l);
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr l);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    // IME/host noise windows hosted inside real app processes (their process name matches the
    // app, so activate("weixin") could hit them instead of the real window - user report follow-up)
    private static readonly System.Collections.Generic.HashSet<string> NoiseTitles = new System.Collections.Generic.HashSet<string> {
        "MSCTFIME UI", "Default IME", "OleMainThreadWndName", "CiceroUIWndFrame", "GDI+ Window", "DDE Server Window"
    };
    // Collect titled top-level windows incl. hidden/tray ones (v flag: visible=1/hidden=0) -
    // tray-minimized apps (WeChat etc.) hide their window; filtering them out made the agent
    // think the app was not running and fall back to menu search (user report 2026-12-16).
    public static System.Collections.Generic.List<string> ListWindows() {
        var list = new System.Collections.Generic.List<string>();
        var hiddenSeen = new System.Collections.Generic.HashSet<string>();
        EnumWindows((h, l) => {
            try {
                if (GetWindowTextLength(h) == 0) return true;
                StringBuilder sb = new StringBuilder(512);
                GetWindowText(h, sb, 512);
                string title = sb.ToString();
                if (title.Length == 0) return true;
                if (NoiseTitles.Contains(title)) return true;
                uint pid; GetWindowThreadProcessId(h, out pid);
                string proc = "?";
                try { proc = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { }
                bool vis = IsWindowVisible(h);
                if (!vis) {
                    // hidden windows: one per process (longest title wins) - tray apps matter,
                    // overlay/system spam does not; keeps the list model-friendly
                    string key = proc.ToLowerInvariant();
                    if (hiddenSeen.Contains(key)) {
                        for (int i = 0; i < list.Count; i++) {
                            string[] p = list[i].Split('\\t');
                            if (p.Length >= 4 && p[0].ToLowerInvariant() == key && p[1].Length < title.Length) { list[i] = proc + "\\t" + title + "\\t" + h.ToInt64() + "\\t0"; return true; }
                        }
                        return true;
                    }
                    hiddenSeen.Add(key);
                }
                list.Add(proc + "\\t" + title + "\\t" + h.ToInt64() + "\\t" + (vis ? "1" : "0"));
            } catch { }
            return true;
        }, IntPtr.Zero);
        return list;
    }
    // Activate by handle: restore if minimized, SHOW if hidden (tray), bypass foreground lock via AttachThreadInput
    public static bool ActivateWindow(long handle) {
        IntPtr h = new IntPtr(handle);
        if (h == IntPtr.Zero) return false;
        if (GetForegroundWindow() == h) return true;
        if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
        else if (!IsWindowVisible(h)) ShowWindow(h, 5); // SW_SHOW (hidden/tray window)
        uint fgPid; uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
        uint cur = GetCurrentThreadId();
        bool attached = false;
        try {
            if (fgThread != 0 && fgThread != cur) attached = AttachThreadInput(cur, fgThread, true);
            SetForegroundWindow(h);
            BringWindowToTop(h);
            if (GetForegroundWindow() != h) {
                // foreground-lock fallback (classic): synthesize an ALT press to earn the
                // SetForegroundWindow right, then retry - handles rapid successive switches
                keybd_event(0x12, 0, 0, UIntPtr.Zero);
                SetForegroundWindow(h);
                keybd_event(0x12, 0, 2, UIntPtr.Zero);
                BringWindowToTop(h);
            }
        } finally {
            if (attached) AttachThreadInput(cur, fgThread, false);
        }
        return GetForegroundWindow() == h;
    }
    public static System.Collections.Generic.List<string> FindWindows(string query) {
        var hits = new System.Collections.Generic.List<string>();
        string q = (query ?? "").ToLowerInvariant();
        foreach (string w in ListWindows()) {
            string[] p = w.Split('\\t');
            if (p.Length < 4) continue;
            if (p[0].ToLowerInvariant().Contains(q) || p[1].ToLowerInvariant().Contains(q)) hits.Add(w);
        }
        // prefer visible windows (real app window) over tray/message windows
        hits.Sort((x, y) => (x.EndsWith("\\t1") ? 0 : 1) - (y.EndsWith("\\t1") ? 0 : 1));
        return hits;
    }
    public static void Click(int x, int y, bool right, bool dbl) {
        if (!SetCursorPos(x, y)) throw new Win32Exception(Marshal.GetLastWin32Error(), "SetCursorPos failed");
        const uint LEFT_DOWN = 0x02; const uint LEFT_UP = 0x04; const uint RIGHT_DOWN = 0x08; const uint RIGHT_UP = 0x10;
        uint down = right ? RIGHT_DOWN : LEFT_DOWN; uint up = right ? RIGHT_UP : LEFT_UP;
        int times = dbl ? 2 : 1;
        for (int i = 0; i < times; i++) {
            mouse_event(down, 0, 0, 0, UIntPtr.Zero);
            System.Threading.Thread.Sleep(15);
            mouse_event(up, 0, 0, 0, UIntPtr.Zero);
            if (dbl) System.Threading.Thread.Sleep(15);
        }
    }
    public static int SendText(string text) {
        int n = 0;
        foreach (char c in text) {
            if (c == '\\r') continue;
            if (c == '\\n') { SendInputVk(0x0D, false); SendInputVk(0x0D, true); n++; continue; }
            if (c == '\\t') { SendInputVk(0x09, false); SendInputVk(0x09, true); n++; continue; }
            SendUnicode(c, false); SendUnicode(c, true); n++;
        }
        return n;
    }
    public static void SendInputVk(ushort vk, bool up) {
        INPUT[] i = new INPUT[1]; i[0].type = INPUT_KEYBOARD; i[0].u.ki.wVk = vk;
        if (up) i[0].u.ki.dwFlags = KEYEVENTF_KEYUP;
        if (SendInput(1, i, Marshal.SizeOf(typeof(INPUT))) != 1) throw new Win32Exception(Marshal.GetLastWin32Error(), "SendInput(vk) failed");
    }
    private static void SendUnicode(char c, bool up) {
        INPUT[] i = new INPUT[1]; i[0].type = INPUT_KEYBOARD; i[0].u.ki.wScan = c;
        i[0].u.ki.dwFlags = KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0);
        if (SendInput(1, i, Marshal.SizeOf(typeof(INPUT))) != 1) throw new Win32Exception(Marshal.GetLastWin32Error(), "SendInput(unicode) failed");
    }
    public static string Shot(int maxEdge, int quality) {
        int vx = GetSystemMetrics(SM_X), vy = GetSystemMetrics(SM_Y), vw = GetSystemMetrics(SM_W), vh = GetSystemMetrics(SM_H);
        if (vw <= 0 || vh <= 0) throw new InvalidOperationException("virtual screen metrics unavailable");
        using (System.Drawing.Bitmap full = new System.Drawing.Bitmap(vw, vh))
        using (System.Drawing.Graphics g = System.Drawing.Graphics.FromImage(full)) {
            g.CopyFromScreen(vx, vy, 0, 0, new System.Drawing.Size(vw, vh));
            if (maxEdge > 0 && (vw > maxEdge || vh > maxEdge)) {
                double k = Math.Min((double)maxEdge / vw, (double)maxEdge / vh);
                int ow = Math.Max(1, (int)Math.Round(vw * k)); int oh = Math.Max(1, (int)Math.Round(vh * k));
                using (System.Drawing.Bitmap small = new System.Drawing.Bitmap(ow, oh))
                using (System.Drawing.Graphics g2 = System.Drawing.Graphics.FromImage(small)) {
                    g2.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                    g2.DrawImage(full, 0, 0, ow, oh);
                    return ToJpegBase64(small, quality) + "\\t" + ow + "\\t" + oh;
                }
            }
            return ToJpegBase64(full, quality) + "\\t" + vw + "\\t" + vh;
        }
    }
    private static string ToJpegBase64(System.Drawing.Bitmap b, int quality) {
        System.Drawing.Imaging.ImageCodecInfo codec = null;
        foreach (System.Drawing.Imaging.ImageCodecInfo c in System.Drawing.Imaging.ImageCodecInfo.GetImageEncoders()) {
            if (c.FormatID == System.Drawing.Imaging.ImageFormat.Jpeg.Guid) { codec = c; break; }
        }
        if (codec == null) throw new InvalidOperationException("jpeg codec missing");
        using (System.Drawing.Imaging.EncoderParameters eps = new System.Drawing.Imaging.EncoderParameters(1))
        using (System.Drawing.Imaging.EncoderParameter p = new System.Drawing.Imaging.EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality))
        using (System.IO.MemoryStream ms = new System.IO.MemoryStream()) {
            eps.Param[0] = p;
            b.Save(ms, codec, eps);
            return Convert.ToBase64String(ms.ToArray());
        }
    }
}
'@
try {
    Add-Type -AssemblyName System.Drawing | Out-Null
    Add-Type -AssemblyName UIAutomationClient | Out-Null
    Add-Type -AssemblyName UIAutomationTypes | Out-Null
    Add-Type -AssemblyName WindowsBase | Out-Null
    Add-Type -TypeDefinition $dscCs -Language CSharp -ReferencedAssemblies System.Drawing | Out-Null
    [DscWin]::MakeDpiAware()
} catch {
    $err = @{ id = 0; ok = $false; error = ("helper-init: " + $_.Exception.Message) } | ConvertTo-Json -Compress -Depth 3
    $out.WriteLine($err); $out.Flush()
    exit 1
}

$vkMap = @{ 'enter'=13; 'return'=13; 'esc'=27; 'escape'=27; 'tab'=9; 'space'=32; 'spacebar'=32; 'backspace'=8;
    'delete'=46; 'del'=46; 'insert'=45; 'ins'=45; 'home'=36; 'end'=35; 'pageup'=33; 'pagedown'=34;
    'up'=38; 'down'=40; 'left'=37; 'right'=39; 'printscreen'=44; 'capslock'=20; 'numlock'=144; 'scrolllock'=145; 'pause'=19; 'apps'=93;
    '-'=189; '='=187; '['=219; ']'=221; ';'=186; "'"=222; ','=188; '.'=190; '/'=191; '\\'=220 }
$vkMap[[string][char]96] = 192   # backquote key: literal backtick is doubly hostile here (TS template + PS escape), use codepoint
for ($i = 1; $i -le 24; $i++) { $vkMap[('f' + $i)] = (111 + $i) }
foreach ($c in 'abcdefghijklmnopqrstuvwxyz'.ToCharArray()) { $vkMap[[string]$c] = [int][char]::ToUpper($c) }
for ($i = 0; $i -le 9; $i++) { $vkMap[[string]$i] = (48 + $i) }

function Resolve-Vk([string]$name) {
    $k = $name.Trim().ToLower()
    if ($vkMap.ContainsKey($k)) { return [uint16]$vkMap[$k] }
    throw ("unsupported key: " + $name)
}

function Get-Screen {
    @{ x = [DscWin]::GetSystemMetrics([DscWin]::SM_X); y = [DscWin]::GetSystemMetrics([DscWin]::SM_Y);
        w = [DscWin]::GetSystemMetrics([DscWin]::SM_W); h = [DscWin]::GetSystemMetrics([DscWin]::SM_H);
        monitors = [DscWin]::GetSystemMetrics([DscWin]::SM_MONS);
        primaryScale = [math]::Round([DscWin]::PrimaryDpi() / 96.0, 3) }
}

function Add-Ctx($data) {
    $parts = ([DscWin]::ForegroundInfo()).Split([char]9)
    $data.fg = @{ process = $parts[0]; title = $parts[1] }
    $data.li = [DscWin]::LastInputWallMs()
}

function Get-ElInfo($el) {
    try {
        $cur = $el.Current
        $name = $cur.Name
        if ($null -eq $name) { $name = '' }
        if ($name.Length -gt 60) { $name = $name.Substring(0, 60) + '...' }
        $pats = @()
        try { $pats = @($el.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName } | Select-Object -First 8) } catch { }
        @{ role = ($cur.ControlType.ProgrammaticName -replace '^ControlType\\.', ''); name = $name; pw = [bool]$cur.IsPassword; patterns = $pats }
    } catch { @{ role = 'unavailable'; name = ''; pw = $false; patterns = @() } }
}

function Get-TargetAt([double]$x, [double]$y) {
    Get-ElInfo ([System.Windows.Automation.AutomationElement]::FromPoint((New-Object System.Windows.Point($x, $y))))
}

function Get-FocusedElInfo {
    Get-ElInfo ([System.Windows.Automation.AutomationElement]::FocusedElement)
}

function Assert-NotPassword($ti) {
    if ($ti.pw) { throw 'target is a password field - denied (hard rule)' }
}

function Invoke-Uia([int]$maxDepth, [int]$maxNodes) {
    $hWnd = [DscWin]::GetForegroundWindow()
    if ($hWnd -eq [IntPtr]::Zero) { throw 'no foreground window' }
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hWnd)
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $sb = New-Object System.Text.StringBuilder
    $script:UiaCount = 0
    $script:UiaTrunc = $false
    $walk = {
        param($el, [int]$d, [string]$ind)
        if ($script:UiaCount -ge $maxNodes -or $d -gt $maxDepth) { $script:UiaTrunc = $true; return }
        $script:UiaCount++
        $role = 'unavailable'; $name = ''; $pw = $false; $rectTxt = 'rect=?'
        try {
            # PS5.1 gotcha: direct CLR props like $el.CurrentName / CurrentControlType silently return null
            # (PS null-propagation does not throw) - read via the Current struct (AutomationElementInformation).
            # Also: ANY non-ASCII in this script file breaks PS 5.1 (reads no-BOM UTF-8 as ANSI) - keep ASCII.
            $cur = $el.Current
            $role = $cur.ControlType.ProgrammaticName -replace '^ControlType\\.', ''
            $name = $cur.Name
            $pw = [bool]$cur.IsPassword
            $r = $cur.BoundingRectangle
            if ($r.IsEmpty) { $rectTxt = 'rect=offscreen' }
            else { $rectTxt = ('rect=[' + $r.X + ',' + $r.Y + ' ' + $r.Width + 'x' + $r.Height + ']') }
        } catch { }
        if ($pw) { $name = '[PASSWORD:not read]' }
        elseif ($null -eq $name) { $name = '' }
        if ($name.Length -gt 80) { $name = $name.Substring(0, 80) + '...' }
        $line = $ind + '- ' + $role
        if ($name -ne '') { $line += (' "' + $name + '"') }
        try { $aid = $el.Current.AutomationId; if ($aid) { $line += (' id=' + $aid) } } catch { }
        $line += (' ' + $rectTxt)
        [void]$sb.AppendLine($line)
        $child = $null
        try { $child = $walker.GetFirstChild($el) } catch { $child = $null }
        while ($null -ne $child) {
            & $walk $child ($d + 1) ($ind + '  ')
            if ($script:UiaCount -ge $maxNodes) { break }
            try { $child = $walker.GetNextSibling($child) } catch { break }
        }
    }
    & $walk $root 0 ''
    @{ tree = $sb.ToString(); truncated = [bool]$script:UiaTrunc; nodes = $script:UiaCount }
}

while ($true) {
    $line = $in.ReadLine()
    if ($null -eq $line) { break }
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $id = 0
    try {
        $req = $line | ConvertFrom-Json
        $id = [int]$req.id
        $op = [string]$req.op
        $a = $req.args
        if ($null -eq $a) { $a = New-Object PSObject }
        $data = $null
        if ($op -eq 'screenshot') {
            $shot = [DscWin]::Shot(1536, 85)
            $p = $shot.Split([char]9)
            $data = @{ screen = (Get-Screen); image = @{ b64 = $p[0]; w = [int]$p[1]; h = [int]$p[2] } }
        } elseif ($op -eq 'targetinfo') {
            $mode = [string]$a.mode
            if ($mode -eq 'point') {
                if ($null -eq $a.x -or $null -eq $a.y) { throw 'targetinfo: x and y required for point mode' }
                $data = @{ target = (Get-TargetAt ([double]$a.x) ([double]$a.y)) }
            } elseif ($mode -eq 'focused') {
                $data = @{ target = (Get-FocusedElInfo) }
            } else {
                throw ('targetinfo: unknown mode ' + $mode)
            }
        } elseif ($op -eq 'click') {
            if ($null -eq $a.x -or $null -eq $a.y) { throw 'click: x and y are required (physical pixels)' }
            $x = [int][double]$a.x; $y = [int][double]$a.y
            Assert-NotPassword (Get-TargetAt $x $y)
            [DscWin]::Click($x, $y, [bool]$a.right, [bool]$a.'double')
            $data = @{ x = $x; y = $y }
        } elseif ($op -eq 'scroll') {
            $amount = [int]$a.amount; if ($amount -le 0) { $amount = 3 }
            if ($amount -gt 10) { $amount = 10 }
            $up = [bool]$a.up
            if ($null -ne $a.x -and $null -ne $a.y) { [DscWin]::SetCursorPos([int][double]$a.x, [int][double]$a.y) | Out-Null }
            $delta = $amount * 120
            if (-not $up) { $delta = -$delta }
            [DscWin]::Wheel($delta)
            $data = @{ amount = $amount; up = $up }
        } elseif ($op -eq 'type') {
            $text = [string]$a.text
            if ($text.Length -eq 0) { throw 'type: text is required' }
            Assert-NotPassword (Get-FocusedElInfo)
            $data = @{ count = [DscWin]::SendText($text) }
        } elseif ($op -eq 'key') {
            $raw = [string]$a.key
            if ($raw.Length -eq 0) { throw 'key: key is required' }
            $parts = @($raw.ToLower().Split('+') | Where-Object { $_ -ne '' })
            $mods = @()
            $mainName = $null
            foreach ($p in $parts) {
                if ($p -eq 'ctrl' -or $p -eq 'control') { $mods += 0x11 }
                elseif ($p -eq 'alt') { $mods += 0x12 }
                elseif ($p -eq 'shift') { $mods += 0x10 }
                elseif ($p -eq 'win' -or $p -eq 'meta' -or $p -eq 'cmd') { $mods += 0x5B }
                else {
                    if ($null -ne $mainName) { throw ('key: multiple main keys in "' + $raw + '"') }
                    $mainName = $p
                }
            }
            if ($null -eq $mainName) { throw ('key: no main key in "' + $raw + '"') }
            Assert-NotPassword (Get-FocusedElInfo)
            $vk = Resolve-Vk $mainName
            foreach ($m in $mods) { [DscWin]::SendInputVk([uint16]$m, $false) }
            [DscWin]::SendInputVk($vk, $false)
            Start-Sleep -Milliseconds 15
            [DscWin]::SendInputVk($vk, $true)
            for ($i = $mods.Count - 1; $i -ge 0; $i--) { [DscWin]::SendInputVk([uint16]$mods[$i], $true) }
            $data = @{ key = $raw }
        } elseif ($op -eq 'uia') {
            $depth = [int]$a.max_depth; if ($depth -le 0) { $depth = 8 }
            $nodes = [int]$a.max_nodes; if ($nodes -le 0) { $nodes = 250 }
            $r = Invoke-Uia $depth $nodes
            $data = @{ tree = $r.tree; truncated = [bool]$r.truncated; nodes = [int]$r.nodes }
        } elseif ($op -eq 'info') {
            $data = @{ screen = (Get-Screen) }
        } elseif ($op -eq 'winlist') {
            $data = @{ windows = @([DscWin]::ListWindows() | ForEach-Object { $p = $_.Split([char]9); @{ process = $p[0]; title = $p[1]; v = ($p[3] -eq '1') } }) }
        } elseif ($op -eq 'activate') {
            $qs = @([string]$a.query) + @($a.queries | ForEach-Object { [string]$_ })
            $qs = @($qs | Where-Object { $_ -and $_.Length -gt 0 } | Select-Object -Unique)
            if ($qs.Count -eq 0) { throw 'activate: query is required (title/process substring)' }
            $hits = @()
            foreach ($q in $qs) { $hits = [DscWin]::FindWindows($q); if ($hits.Count -gt 0) { break } }
            if ($hits.Count -eq 0) { throw ('activate: no window matches "' + ($qs -join '/') + '"') }
            $parts = $hits[0].Split([char]9)
            if (-not [DscWin]::ActivateWindow([int64]$parts[2])) { throw ('activate: failed to bring to front: ' + $parts[1]) }
            $data = @{ activated = $parts[1]; matches = $hits.Count }
        } else {
            throw ('unknown op: ' + $op)
        }
        Add-Ctx $data
        $resp = @{ id = $id; ok = $true; data = $data } | ConvertTo-Json -Compress -Depth 6
    } catch {
        $resp = @{ id = $id; ok = $false; error = [string]$_.Exception.Message } | ConvertTo-Json -Compress -Depth 3
    }
    $out.WriteLine($resp)
    $out.Flush()
}
`;

/** helper 进程运行态（模块级单例：桌面是机器全局资源，单 helper 足够；并发调用按 id 关联复用同一进程）。 */
type PendingRequest = { resolve: (data: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout };

const helper: {
    proc: ChildProcess | null;
    buf: string;
    stderrTail: string;
    nextId: number;
    pending: Map<number, PendingRequest>;
    exitHookInstalled: boolean;
} = { proc: null, buf: "", stderrTail: "", nextId: 1, pending: new Map(), exitHookInstalled: false };

/** 杀 helper 并结算全部在途请求（abort/超时/进程退出共用）。下次 callHelper 自动重启。 */
const killHelper = (reason: string): void => {
    const proc = helper.proc;
    helper.proc = null;
    if (proc) {
        try { proc.kill(); } catch { /* 已退出 */ }
        try { proc.stdin?.end(); } catch { /* 已关闭 */ }
    }
    const err = new Error(reason);
    for (const p of helper.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
    }
    helper.pending.clear();
    helper.buf = "";
};

const installExitHook = (): void => {
    if (helper.exitHookInstalled) return;
    helper.exitHookInstalled = true;
    // 宿主退出时同步杀 helper（exit 钩子只能同步操作）
    process.once("exit", () => { try { helper.proc?.kill(); } catch { /* ignore */ } });
};

/** 响应行分发：按 id 结算在途请求；id=0 = helper 初始化失败（广播拒全部并杀进程）。 */
const handleLine = (line: string): void => {
    const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!trimmed.trim()) return;
    let msg: any;
    try { msg = JSON.parse(trimmed); } catch { return; /* 非法行忽略 */ }
    const id = typeof msg?.id === "number" ? msg.id : -1;
    if (id === 0) {
        killHelper(String(msg?.error ?? "helper init failed"));
        return;
    }
    const p = helper.pending.get(id);
    if (!p) return;
    helper.pending.delete(id);
    clearTimeout(p.timer);
    if (msg?.ok === true) p.resolve(msg.data ?? {});
    else p.reject(new Error(String(msg?.error ?? "helper returned error")));
};

/** 起一个新 helper（写脚本 → spawn → 接线 stdout/stderr/exit）。 */
const startHelper = (): ChildProcess => {
    writeFileSync(HELPER_SCRIPT_PATH, HELPER_SCRIPT, "utf8");
    const proc = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-NoLogo", "-ExecutionPolicy", "Bypass", "-File", HELPER_SCRIPT_PATH],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    helper.proc = proc;
    helper.buf = "";
    helper.stderrTail = "";
    proc.stdout!.setEncoding("utf8");
    proc.stdout!.on("data", (chunk: string) => {
        helper.buf += chunk;
        for (let idx = helper.buf.indexOf("\n"); idx >= 0; idx = helper.buf.indexOf("\n")) {
            const line = helper.buf.slice(0, idx);
            helper.buf = helper.buf.slice(idx + 1);
            handleLine(line);
        }
    });
    proc.stderr!.setEncoding("utf8");
    proc.stderr!.on("data", (chunk: string) => {
        // stderr 只留尾部环供诊断（PowerShell 解析错误等出现在这里）
        helper.stderrTail = (helper.stderrTail + chunk).slice(-2000);
    });
    proc.on("exit", (code) => {
        if (helper.proc === proc) {
            helper.proc = null;
            const err = new Error(`computer helper exited unexpectedly (code=${code})${helper.stderrTail ? ` stderr: ${helper.stderrTail.slice(-400)}` : ""}`);
            for (const p of helper.pending.values()) { clearTimeout(p.timer); p.reject(err); }
            helper.pending.clear();
            helper.buf = "";
        }
    });
    proc.on("error", (e) => {
        if (helper.proc === proc) killHelper(`computer helper spawn error: ${e.message}`);
    });
    // unref 全部句柄：helper 不拖住宿主事件循环（CLI 可独立退出，exit 钩子负责杀 helper）。
    // stdio 在运行时是 net.Socket（pipe），类型上声明为 Writable/Readable——按 Socket 收窄后 unref。
    proc.unref();
    (proc.stdin as import("net").Socket | null)?.unref();
    (proc.stdout as import("net").Socket | null)?.unref();
    (proc.stderr as import("net").Socket | null)?.unref();
    installExitHook();
    return proc;
};

const ensureHelper = (): ChildProcess => {
    if (helper.proc) return helper.proc;
    return startHelper();
};

/** helper 请求超时（ms）：screenshot/uia 首调含 Add-Type 等待与 COM 慢树，给宽；动作类给紧。 */
const OP_TIMEOUT_MS: Record<string, number> = {
    screenshot: 15_000,
    uia: 20_000,
    click: 6_000,
    type: 8_000,
    key: 6_000,
    info: 10_000,
    winlist: 8_000,
    activate: 6_000,
};

/**
 * 向 helper 发一条请求并等响应。
 * @param op     操作名（screenshot/click/type/key/uia/info）
 * @param args   参数对象（原样进 JSON-line）
 * @param signal 调用方中止信号：中止即杀 helper（硬停），本请求与其余在途请求一并拒绝
 * @returns helper 响应的 data 字段；helper 返回 ok:false 或超时/崩溃/中止时抛错
 */
export const callHelper = async (op: string, args: Record<string, unknown> | undefined, signal?: AbortSignal): Promise<any> => {
    if (signal?.aborted) throw new Error("aborted before helper call");
    const proc = ensureHelper();
    const id = helper.nextId++;
    const timeoutMs = OP_TIMEOUT_MS[op] ?? 10_000;
    const onAbort = (): void => {
        const p = helper.pending.get(id);
        if (p) {
            helper.pending.delete(id);
            clearTimeout(p.timer);
            killHelper("computer helper aborted (abortSignal)");
            p.reject(new Error("aborted during helper call"));
        }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
        return await new Promise<any>((resolve, reject) => {
            const timer = setTimeout(() => {
                if (!helper.pending.has(id)) return;
                helper.pending.delete(id);
                killHelper(`computer helper timeout (${op}, ${timeoutMs}ms)`);
                reject(new Error(`computer helper timeout: ${op} exceeded ${timeoutMs}ms`));
            }, timeoutMs);
            helper.pending.set(id, { resolve, reject, timer });
            try {
                proc.stdin!.write(JSON.stringify({ id, op, args: args ?? {} }) + "\n");
            } catch (e: any) {
                helper.pending.delete(id);
                clearTimeout(timer);
                reject(new Error(`computer helper write failed: ${e?.message ?? e}`));
            }
        });
    } finally {
        // 清理进 finally（Promise 竞争清理铁律）：正常结算/超时/中止/异常路径统一在此摘掉 abort 监听
        //（listener 以 once 注册，已触发路径 removeEventListener 为幂等 no-op）。
        signal?.removeEventListener("abort", onAbort);
    }
};

/**
 * 探活：powershell.exe（5.1）能否启动。按 sessionId 缓存 Promise——validateEnvironment 每 run 重跑，
 * 探活只在会话首个 run 付一次 ~300ms；结果（含失败）会话内定格，工具表不因探活结果漂移（红线 1）。
 */
const probeCache = new Map<string, Promise<boolean>>();

const doProbe = (): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
        try {
            const proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-NoLogo", "-Command", "exit 0"], {
                stdio: "ignore", windowsHide: true,
            });
            const timer = setTimeout(() => { try { proc.kill(); } catch { /* ignore */ } finish(false); }, 6_000);
            proc.once("exit", (code) => { clearTimeout(timer); finish(code === 0); });
            proc.once("error", () => { clearTimeout(timer); finish(false); });
            proc.unref();
        } catch {
            finish(false);
        }
    });

export const probeHelperAvailable = (sessionId: string): Promise<boolean> => {
    let p = probeCache.get(sessionId);
    if (!p) {
        p = doProbe();
        void p.catch(() => { /* doProbe 恒 resolve，防御性吞掉避免 unhandled rejection */ });
        probeCache.set(sessionId, p);
    }
    return p;
};

/** 测试/进程收尾专用：杀 helper + 清探活缓存。生产工具路径勿调。 */
export const resetComputerHelperForTest = (): void => {
    killHelper("resetComputerHelperForTest");
    probeCache.clear();
};
