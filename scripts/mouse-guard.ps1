# Сторож мыши: если Windows считает кнопку мыши зажатой, хотя устройство её не нажимало
# («фантомное» нажатие после сна/простоя), — отпускает её и пишет в журнал, кто прислал нажатие.
# Журнал: scripts\mouse-guard.log. Запуск без окна: powershell -STA -WindowStyle Hidden -File mouse-guard.ps1
$log = Join-Path $PSScriptRoot 'mouse-guard.log'
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Global\OwerlayMouseGuard', [ref]$created)
if (-not $created) { exit } # уже запущен
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @"
using System; using System.Text; using System.Runtime.InteropServices; using System.Windows.Forms; using System.IO;
public class MouseGuard : Form {
  [StructLayout(LayoutKind.Sequential)] struct RAWINPUTDEVICE { public ushort UsagePage, Usage; public uint Flags; public IntPtr Target; }
  [StructLayout(LayoutKind.Sequential)] struct RAWINPUTHEADER { public uint Type, Size; public IntPtr Device, wParam; }
  [StructLayout(LayoutKind.Explicit)] struct RAWMOUSE { [FieldOffset(0)] public ushort Flags; [FieldOffset(4)] public ushort ButtonFlags; }
  [DllImport("user32.dll")] static extern bool RegisterRawInputDevices(RAWINPUTDEVICE[] d, uint n, uint size);
  [DllImport("user32.dll")] static extern uint GetRawInputData(IntPtr h, uint cmd, IntPtr data, ref uint size, uint hsize);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern uint GetRawInputDeviceInfo(IntPtr dev, uint cmd, StringBuilder data, ref uint size);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int dx, int dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int v);

  // Кнопки: виртуальный код, флаги Raw Input (DOWN, UP), флаг mouse_event для отпускания, имя.
  static readonly int[] VK = { 1, 2, 4, 5, 6 };
  static readonly ushort[] RDOWN = { 0x01, 0x04, 0x10, 0x40, 0x100 };
  static readonly ushort[] RUP = { 0x02, 0x08, 0x20, 0x80, 0x200 };
  static readonly uint[] RELEASE = { 0x0004, 0x0010, 0x0040, 0x0100, 0x0100 };
  static readonly uint[] XDATA = { 0, 0, 0, 1, 2 };
  static readonly string[] NAME = { "LEFT", "RIGHT", "MIDDLE", "X1", "X2" };

  string path;
  bool[] rawDown = new bool[5];      // что последним прислало устройство: нажата или отпущена
  DateTime[] downAt = new DateTime[5];
  string[] downFrom = new string[5];
  int[] phantomTicks = new int[5];
  Timer timer = new Timer();

  public MouseGuard(string p) {
    path = p; ShowInTaskbar = false; Opacity = 0; FormBorderStyle = FormBorderStyle.None; Width = 1; Height = 1;
    timer.Interval = 300; timer.Tick += (s, e) => Check(); timer.Start();
  }
  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    var d = new RAWINPUTDEVICE[] { new RAWINPUTDEVICE { UsagePage = 1, Usage = 2, Flags = 0x100, Target = Handle } }; // RIDEV_INPUTSINK
    Log("start, raw input=" + RegisterRawInputDevices(d, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE))));
  }
  protected override void SetVisibleCore(bool value) { base.SetVisibleCore(false); if (!IsHandleCreated) CreateHandle(); }
  void Log(string s) {
    try { File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + s + Environment.NewLine); } catch { }
  }
  string DevName(IntPtr dev) {
    if (dev == IntPtr.Zero) return "SOFTWARE-INJECTED";
    uint size = 512; var sb = new StringBuilder(512); GetRawInputDeviceInfo(dev, 0x20000007, sb, ref size);
    string s = sb.ToString(); int i = s.IndexOf("VID_"); return i >= 0 ? s.Substring(i, Math.Min(17, s.Length - i)) : s;
  }
  void Release(int i, string why) {
    mouse_event(RELEASE[i], 0, 0, XDATA[i], UIntPtr.Zero);
    Log("RELEASED " + NAME[i] + " (" + why + ")");
    rawDown[i] = false; phantomTicks[i] = 0;
  }
  void Check() {
    for (int i = 0; i < 5; i++) {
      bool down = (GetAsyncKeyState(VK[i]) & 0x8000) != 0;
      if (!down) { phantomTicks[i] = 0; continue; }
      if (!rawDown[i]) {
        // Windows считает кнопку нажатой, а мышь её не нажимала — две проверки подряд, чтобы не спутать с задержкой
        if (++phantomTicks[i] >= 2) Release(i, "phantom: no device press");
      } else if (NAME[i] != "LEFT" && NAME[i] != "RIGHT" && (DateTime.Now - downAt[i]).TotalSeconds > 20) {
        Release(i, "held 20s, pressed by " + downFrom[i]);
      }
    }
  }
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0218) Log("power event " + m.WParam); // WM_POWERBROADCAST: сон/пробуждение
    if (m.Msg == 0x00FF) {
      uint size = 0; uint hs = (uint)Marshal.SizeOf(typeof(RAWINPUTHEADER));
      GetRawInputData(m.LParam, 0x10000003, IntPtr.Zero, ref size, hs);
      IntPtr buf = Marshal.AllocHGlobal((int)size);
      try {
        if (GetRawInputData(m.LParam, 0x10000003, buf, ref size, hs) == size) {
          var h = (RAWINPUTHEADER)Marshal.PtrToStructure(buf, typeof(RAWINPUTHEADER));
          var rm = (RAWMOUSE)Marshal.PtrToStructure(IntPtr.Add(buf, (int)hs), typeof(RAWMOUSE));
          ushort f = rm.ButtonFlags;
          for (int i = 0; i < 5; i++) {
            if ((f & RDOWN[i]) != 0) {
              rawDown[i] = true; downAt[i] = DateTime.Now; downFrom[i] = DevName(h.Device);
              if (i >= 2) Log(NAME[i] + "_DOWN <- " + downFrom[i]); // редкие кнопки пишем всегда
            }
            if ((f & RUP[i]) != 0) rawDown[i] = false;
          }
        }
      } finally { Marshal.FreeHGlobal(buf); }
    }
    base.WndProc(ref m);
  }
}
"@
[System.Windows.Forms.Application]::Run((New-Object MouseGuard $log))
