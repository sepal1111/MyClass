// MyClass 托盤程式（Windows）
// 在背景隱藏啟動伺服器（MyClassV*.exe --background），並在右下角通知區顯示圖示與選單。
// 以 Windows 內建的 .NET Framework 4 編譯器（csc.exe）建置，不需要額外安裝 SDK；語法限制為 C# 5。
//
// 參數：
//   (無)         開啟托盤；第一次啟動時自動開啟瀏覽器
//   --autostart  開機自動啟動、更新後重新啟動用：只在背景執行，不開瀏覽器
//   --exit       結束執行中的托盤與伺服器（舊版安裝程式解除安裝時使用）
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace MyClass
{
    internal static class Program
    {
        private static Mutex mutex;

        /// <summary>更新後要啟動新的托盤：先放掉「只允許一個托盤」的鎖，新的才進得來。</summary>
        public static void ReleaseMutex()
        {
            if (mutex == null) return;
            mutex.ReleaseMutex();
            mutex.Dispose();
            mutex = null;
        }

        [STAThread]
        private static int Main(string[] args)
        {
            ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; // TLS 1.2
            ServicePointManager.ServerCertificateValidationCallback = delegate { return true; }; // 只連 localhost 的自簽憑證

            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            bool autostart = args.Contains("--autostart");

            // 建置用：以程式內繪製的圖示產生 .ico（含 16/32/48/256 四種尺寸，PNG 壓縮）
            if (args.Length == 2 && args[0] == "--make-icon")
            {
                IconFactory.WriteIco(args[1]);
                return 0;
            }

            if (args.Contains("--exit"))
            {
                Runtime.StopEverything(baseDir);
                return 0;
            }

            // 每個 MyClass 資料夾只允許一個托盤；再次點兩下時只開啟瀏覽器
            bool created;
            string name = "MyClass.Tray." + Math.Abs(baseDir.ToLowerInvariant().GetHashCode());
            mutex = new Mutex(true, name, out created);
            if (!created)
            {
                if (!autostart)
                {
                    RuntimeInfo info = Runtime.Read(baseDir);
                    if (info != null) Runtime.OpenBrowser(info.LocalUrl);
                    else MessageBox.Show("MyClass 正在啟動中，請稍候幾秒再試。", "MyClass", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                return 0;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new TrayContext(baseDir, autostart));
            return 0;
        }
    }

    internal class RuntimeInfo
    {
        public int Pid;
        public int Port;
        public string Token;
        public string LocalUrl;
        public string LanUrl;
    }

    internal static class Runtime
    {
        public static string RuntimePath(string baseDir) { return Path.Combine(baseDir, "bin", "runtime.json"); }

        public static RuntimeInfo Read(string baseDir)
        {
            try
            {
                string path = RuntimePath(baseDir);
                if (!File.Exists(path)) return null;
                string json = File.ReadAllText(path, Encoding.UTF8);
                RuntimeInfo info = new RuntimeInfo();
                info.Pid = int.Parse(Regex.Match(json, "\"pid\"\\s*:\\s*(\\d+)").Groups[1].Value);
                info.Port = int.Parse(Regex.Match(json, "\"port\"\\s*:\\s*(\\d+)").Groups[1].Value);
                info.Token = Regex.Match(json, "\"token\"\\s*:\\s*\"([^\"]+)\"").Groups[1].Value;
                info.LocalUrl = Regex.Match(json, "\"local_url\"\\s*:\\s*\"([^\"]+)\"").Groups[1].Value;
                info.LanUrl = Regex.Match(json, "\"lan_url\"\\s*:\\s*\"([^\"]+)\"").Groups[1].Value;
                return info;
            }
            catch { return null; }
        }

        public static void OpenBrowser(string url)
        {
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
            catch { /* 沒有預設瀏覽器時忽略 */ }
        }

        public static bool RequestShutdown(RuntimeInfo info)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("https://127.0.0.1:" + info.Port + "/api/system/shutdown");
                req.Method = "POST";
                req.ContentLength = 0;
                req.Timeout = 3000;
                req.Headers["x-myclass-token"] = info.Token;
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                {
                    return (int)res.StatusCode == 200;
                }
            }
            catch { return false; }
        }

        /// <summary>呼叫伺服器給托盤用的更新端點；失敗回傳 null。body 為 null 時用 GET。</summary>
        public static string CallUpdate(RuntimeInfo info, string body)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("https://127.0.0.1:" + info.Port + "/api/system/tray/update");
                req.Timeout = 10000;
                req.Headers["x-myclass-token"] = info.Token;
                if (body != null)
                {
                    byte[] data = Encoding.UTF8.GetBytes(body);
                    req.Method = "POST";
                    req.ContentType = "application/json";
                    req.ContentLength = data.Length;
                    using (Stream s = req.GetRequestStream()) s.Write(data, 0, data.Length);
                }
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                using (StreamReader r = new StreamReader(res.GetResponseStream(), Encoding.UTF8))
                {
                    return r.ReadToEnd();
                }
            }
            catch { return null; }
        }

        /// <summary>首頁能正常回應，代表伺服器（含資料庫升級）已經啟動完成。</summary>
        public static bool IsHealthy(RuntimeInfo info)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("https://127.0.0.1:" + info.Port + "/");
                req.Timeout = 5000;
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                {
                    return (int)res.StatusCode == 200;
                }
            }
            catch { return false; }
        }

        public static bool IsAlive(int pid)
        {
            try { Process.GetProcessById(pid); return true; }
            catch { return false; }
        }

        /// <summary>安全關閉伺服器：先請它自己收尾，等不到再強制結束。</summary>
        public static void StopServer(string baseDir)
        {
            RuntimeInfo info = Read(baseDir);
            if (info == null) return;
            RequestShutdown(info);
            for (int i = 0; i < 20 && IsAlive(info.Pid); i++) Thread.Sleep(250);
            if (IsAlive(info.Pid))
            {
                try { Process.GetProcessById(info.Pid).Kill(); } catch { }
            }
        }

        /// <summary>--exit：先結束其他托盤（避免它自動重啟伺服器），再關閉伺服器。</summary>
        public static void StopEverything(string baseDir)
        {
            string me = Process.GetCurrentProcess().MainModule.FileName;
            foreach (Process p in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(me)))
            {
                try
                {
                    if (p.Id == Process.GetCurrentProcess().Id) continue;
                    if (string.Equals(p.MainModule.FileName, me, StringComparison.OrdinalIgnoreCase)) p.Kill();
                }
                catch { }
            }
            StopServer(baseDir);
        }
    }

    internal class TrayContext : ApplicationContext
    {
        private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunValue = "MyClass";

        private readonly string baseDir;
        private readonly bool autostart;
        private readonly NotifyIcon tray;
        private readonly ToolStripMenuItem statusItem;
        private readonly ToolStripMenuItem autostartItem;
        private readonly System.Windows.Forms.Timer timer;
        private readonly object logLock = new object();

        private Process server;
        private RuntimeInfo info;
        private bool quitting;
        private bool firstOpenDone;
        private DateTime lastRestartWindow = DateTime.MinValue;
        private int restartCount;
        private bool gaveUp;

        // 更新：背景執行緒要做的畫面操作放進 uiQueue，由 Tick（畫面執行緒）執行
        private readonly Updater updater;
        private readonly string selfPath = Process.GetCurrentProcess().MainModule.FileName;
        private readonly Queue<Action> uiQueue = new Queue<Action>();
        private readonly ToolStripMenuItem updateItem;
        private volatile bool updating;
        private volatile bool polling;
        private DateTime nextPoll = DateTime.MinValue;
        private string availableVersion = "";
        private string notifiedVersion = "";
        private bool canInstall;
        private bool installing;
        private bool balloonIsUpdate;

        public TrayContext(string baseDir, bool autostart)
        {
            this.baseDir = baseDir;
            this.autostart = autostart;
            updater = new Updater(baseDir, Log);

            ContextMenuStrip menu = new ContextMenuStrip();
            statusItem = new ToolStripMenuItem("啟動中…");
            statusItem.Enabled = false;
            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());
            ToolStripMenuItem open = new ToolStripMenuItem("開啟 MyClass");
            open.Font = new Font(open.Font, FontStyle.Bold);
            open.Click += delegate { OpenApp(); };
            menu.Items.Add(open);
            updateItem = new ToolStripMenuItem("有新版本");
            updateItem.Visible = false;
            updateItem.Click += delegate { AskUpdate(); };
            menu.Items.Add(updateItem);
            menu.Items.Add("複製學生連線網址（區網）", null, delegate { CopyLanUrl(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("開啟檔案資料夾（學生上傳的檔案）", null, delegate { OpenFolder(Path.Combine(baseDir, "bin", "uploads")); });
            menu.Items.Add("開啟資料資料夾（bin）", null, delegate { OpenFolder(Path.Combine(baseDir, "bin")); });
            menu.Items.Add("開啟執行記錄", null, delegate { OpenFolder(Path.Combine(baseDir, "bin", "logs")); });
            menu.Items.Add("開啟資料庫備份資料夾（升級前自動備份）", null, delegate { OpenFolder(Path.Combine(baseDir, "bin", "backups")); });
            menu.Items.Add(new ToolStripSeparator());
            autostartItem = new ToolStripMenuItem("開機時自動啟動");
            autostartItem.Click += delegate { ToggleAutostart(); };
            menu.Items.Add(autostartItem);
            menu.Items.Add("重新啟動伺服器", null, delegate { RestartServer(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("結束 MyClass", null, delegate { Quit(); });
            menu.Opening += delegate { RefreshMenu(); };

            tray = new NotifyIcon();
            // 優先使用本程式（MyClass.exe）內嵌的圖示（建置時由 assets/myclass.ico 嵌入，來源為 logo.svg）；
            // 取不到時才使用程式內繪製的備用圖示。
            Icon exeIcon = null;
            try { exeIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch (Exception) { }
            tray.Icon = exeIcon != null ? exeIcon : IconFactory.Create(32);
            tray.Text = "MyClass 啟動中…";
            tray.ContextMenuStrip = menu;
            tray.Visible = true;
            tray.DoubleClick += delegate { OpenApp(); };
            tray.BalloonTipClicked += delegate { if (balloonIsUpdate) AskUpdate(); };
            tray.BalloonTipClosed += delegate { balloonIsUpdate = false; };

            timer = new System.Windows.Forms.Timer();
            timer.Interval = 1000;
            timer.Tick += delegate { Tick(); };

            if (!autostart) RepointAutostart();
            RecoverUpdate();
            StartServer();
            timer.Start();
        }

        private string LogDir { get { return Path.Combine(baseDir, "bin", "logs"); } }

        private void Log(string line)
        {
            try
            {
                lock (logLock)
                {
                    Directory.CreateDirectory(LogDir);
                    string path = Path.Combine(LogDir, "server.log");
                    FileInfo fi = new FileInfo(path);
                    if (fi.Exists && fi.Length > 2 * 1024 * 1024)
                    {
                        string old = Path.Combine(LogDir, "server.1.log");
                        if (File.Exists(old)) File.Delete(old);
                        File.Move(path, old);
                    }
                    File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + line + Environment.NewLine, Encoding.UTF8);
                }
            }
            catch { /* 記錄失敗不應影響程式 */ }
        }

        /// <summary>伺服器執行檔放在 system\ 裡（v4.3.0 起）；舊的擺法放在同一層，也一併找。</summary>
        private string FindServerExe()
        {
            string self = Path.GetFileName(Process.GetCurrentProcess().MainModule.FileName);
            foreach (string dir in new string[] { Path.Combine(baseDir, "system"), baseDir })
            {
                if (!Directory.Exists(dir)) continue;
                string found = Directory.GetFiles(dir, "MyClassV*.exe")
                    .Where(f => !string.Equals(Path.GetFileName(f), self, StringComparison.OrdinalIgnoreCase))
                    .OrderByDescending(f => File.GetLastWriteTime(f))
                    .FirstOrDefault();
                if (found != null) return found;
            }
            return null;
        }

        private void StartServer()
        {
            gaveUp = false;
            string exe = FindServerExe();
            if (exe == null)
            {
                MessageBox.Show("找不到伺服器程式（system 資料夾裡的 MyClassV*.exe）。請確認 MyClass.exe 和 system 資料夾放在同一個資料夾，或重新下載 MyClass。", "MyClass", MessageBoxButtons.OK, MessageBoxIcon.Error);
                ExitThread();
                return;
            }

            // 資料夾裡已經有另一個伺服器在跑（例如先前沒關乾淨）：沿用它，不重複啟動
            RuntimeInfo existing = Runtime.Read(baseDir);
            if (existing != null && Runtime.IsAlive(existing.Pid))
            {
                info = existing;
                server = null;
                Log("沿用既有的伺服器 pid=" + existing.Pid);
                return;
            }

            try
            {
                info = null;
                server = LaunchServer(exe);
            }
            catch (Exception ex)
            {
                Log("啟動失敗：" + ex.Message);
                gaveUp = true;
                tray.ShowBalloonTip(5000, "MyClass", "伺服器無法啟動：" + ex.Message, ToolTipIcon.Error);
            }
        }

        private Process LaunchServer(string exe)
        {
            ProcessStartInfo psi = new ProcessStartInfo(exe, "--background");
            psi.WorkingDirectory = baseDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            psi.EnvironmentVariables["MYCLASS_TRAY_UPDATER"] = "1"; // 告訴伺服器：這個托盤會替換新版（src/selfUpdate.ts）
            Process p = Process.Start(psi);
            p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log(e.Data); };
            p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log("[stderr] " + e.Data); };
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            Log("啟動伺服器 " + Path.GetFileName(exe) + " pid=" + p.Id);
            return p;
        }

        // ------------------------------------------------------------ 更新

        private void OnUi(Action action)
        {
            lock (uiQueue) uiQueue.Enqueue(action);
        }

        private void RunUiQueue()
        {
            while (true)
            {
                Action action;
                lock (uiQueue)
                {
                    if (uiQueue.Count == 0) return;
                    action = uiQueue.Dequeue();
                }
                action();
            }
        }

        /// <summary>托盤啟動時：上次更新途中被中斷就換回舊版，並清掉留下的檔案。</summary>
        private void RecoverUpdate()
        {
            try
            {
                if (updater.WasInterrupted())
                {
                    Log("上次更新沒有完成，換回原本的版本");
                    Runtime.StopServer(baseDir);
                    updater.Rollback();
                }
                else updater.Cleanup();
            }
            catch (Exception ex) { Log("還原更新失敗：" + ex.Message); }
        }

        /// <summary>向伺服器詢問有沒有新版本；下載中改為每 2 秒問一次以更新進度。</summary>
        private void PollUpdate()
        {
            if (info == null || polling || DateTime.Now < nextPoll) return;
            polling = true;
            nextPoll = DateTime.Now.AddSeconds(installing ? 2 : 10);
            RuntimeInfo target = info;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string json = Runtime.CallUpdate(target, null);
                OnUi(delegate
                {
                    polling = false;
                    if (json != null && !updating) OnUpdateInfo(json);
                });
            });
        }

        private static string JsonText(string json, string key)
        {
            return Regex.Match(json, "\"" + key + "\"\\s*:\\s*\"([^\"]*)\"").Groups[1].Value;
        }

        private void OnUpdateInfo(string json)
        {
            string phase = JsonText(json, "phase");
            availableVersion = JsonText(json, "version");
            canInstall = json.Contains("\"can_install\":true");
            bool notify = json.Contains("\"notify\":true");

            if (phase == "downloading" || phase == "extracting" || phase == "restarting")
            {
                installing = true;
                string percent = Regex.Match(json, "\"percent\"\\s*:\\s*(\\d+)").Groups[1].Value;
                tray.Text = phase == "downloading" ? "MyClass 下載更新中 " + percent + "%" : "MyClass 準備更新中…";
            }
            else if (installing)
            {
                installing = false;
                tray.Text = "MyClass 執行中（埠 " + info.Port + "）";
                string error = JsonText(json, "error");
                if (error != "") tray.ShowBalloonTip(6000, "MyClass 更新失敗", error, ToolTipIcon.Warning);
            }

            updateItem.Visible = availableVersion != "" && !installing;
            updateItem.Text = "🆕 更新到 v" + availableVersion + "…";
            if (notify && !installing && availableVersion != "" && notifiedVersion != availableVersion)
            {
                notifiedVersion = availableVersion;
                balloonIsUpdate = true;
                tray.ShowBalloonTip(10000, "MyClass 有新版本 v" + availableVersion, "按這裡更新，或在圖示上按右鍵選「更新」。", ToolTipIcon.Info);
            }
        }

        /// <summary>取得使用者同意後才開始下載；不能自動更新時開啟網頁看手動步驟。</summary>
        private void AskUpdate()
        {
            balloonIsUpdate = false;
            if (info == null || availableVersion == "" || installing || updating) return;
            if (!canInstall) { OpenApp(); return; }
            string version = availableVersion;
            DialogResult answer = MessageBox.Show(
                "要更新到 MyClass v" + version + " 嗎？\n\n" +
                "• 會自動下載並替換程式，班級、學生與成績資料都會保留。\n" +
                "• 下載完成後 MyClass 會重新啟動，老師和學生會短暫斷線，請避開上課時間。",
                "MyClass 更新", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (answer != DialogResult.Yes || info == null) return;
            RuntimeInfo target = info;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string result = Runtime.CallUpdate(target, "{\"version\":\"" + version + "\"}");
                OnUi(delegate
                {
                    if (result == null)
                    {
                        tray.ShowBalloonTip(5000, "MyClass", "目前無法更新，請開啟 MyClass 查看。", ToolTipIcon.Warning);
                        return;
                    }
                    installing = true;
                    updateItem.Visible = false;
                    nextPoll = DateTime.MinValue;
                });
            });
        }

        /// <summary>伺服器已備妥新版：關閉伺服器、替換、確認新版能啟動；失敗就換回舊版。</summary>
        private void BeginApply(string version)
        {
            updating = true;
            updateItem.Visible = false;
            tray.Text = "MyClass 正在更新…";
            tray.ShowBalloonTip(5000, "MyClass", "正在更新到 v" + version + "，完成後會自動重新啟動，請不要關機。", ToolTipIcon.Info);
            Thread t = new Thread((ThreadStart)delegate
            {
                bool ok = false;
                try
                {
                    Log("開始替換為 v" + version);
                    Runtime.StopServer(baseDir);
                    updater.Swap();
                    ok = VerifyNewServer();
                    if (!ok) Log("新版無法正常啟動");
                }
                catch (Exception ex) { Log("替換失敗：" + ex.Message); }

                if (ok)
                {
                    try
                    {
                        Runtime.StopServer(baseDir);
                        updater.Commit(selfPath);
                    }
                    catch (Exception ex) { ok = false; Log("完成更新時發生錯誤：" + ex.Message); }
                }
                if (!ok)
                {
                    try { Runtime.StopServer(baseDir); updater.Rollback(); Log("已換回原本的版本"); }
                    catch (Exception ex) { Log("換回舊版失敗：" + ex.Message); }
                }
                updater.WriteResult(ok, version);
                OnUi(delegate { FinishApply(ok, version); });
            });
            t.IsBackground = true;
            t.Start();
        }

        private bool VerifyNewServer()
        {
            string exe = Updater.FindServer(Path.Combine(baseDir, "system"));
            if (exe == null) return false;
            Process p = LaunchServer(exe);
            bool healthy = false;
            for (int i = 0; i < 240 && !healthy; i++) // 最多 2 分鐘：資料庫較大時，升級前備份需要時間
            {
                Thread.Sleep(500);
                if (p.HasExited) return false;
                RuntimeInfo r = Runtime.Read(baseDir);
                healthy = r != null && r.Pid == p.Id && Runtime.IsHealthy(r);
            }
            if (!healthy)
            {
                // 還沒寫出 runtime.json 的伺服器，StopServer 找不到，要在這裡結束
                try { p.Kill(); p.WaitForExit(5000); } catch { }
                return false;
            }
            Thread.Sleep(3000);
            return !p.HasExited;
        }

        private void FinishApply(bool ok, string version)
        {
            if (ok)
            {
                Log("更新到 v" + version + " 完成，重新啟動托盤");
                try
                {
                    Program.ReleaseMutex();
                    ProcessStartInfo psi = new ProcessStartInfo(selfPath, "--autostart");
                    psi.WorkingDirectory = baseDir;
                    psi.UseShellExecute = false;
                    Process.Start(psi);
                    quitting = true;
                    timer.Stop();
                    tray.Visible = false;
                    tray.Dispose();
                    ExitThread();
                    return;
                }
                catch (Exception ex) { Log("新的托盤無法啟動，沿用目前的：" + ex.Message); }
            }
            info = null;
            server = null;
            installing = false;
            firstOpenDone = true;
            restartCount = 0;
            notifiedVersion = version;
            nextPoll = DateTime.Now.AddSeconds(60);
            updating = false;
            StartServer();
            if (!ok) tray.ShowBalloonTip(8000, "MyClass 更新失敗", "已自動換回原本的版本，資料不受影響。可從選單「開啟執行記錄」查看原因。", ToolTipIcon.Warning);
        }

        /// <summary>更新進行中不能結束或重新啟動，以免檔案換到一半。</summary>
        private bool BlockedByUpdate()
        {
            if (!updating) return false;
            tray.ShowBalloonTip(3000, "MyClass", "正在更新，請稍候約一分鐘。", ToolTipIcon.Info);
            return true;
        }

        private void Tick()
        {
            RunUiQueue();
            if (quitting || updating) return;

            string ready = updater.ReadyVersion();
            if (ready != null && info != null)
            {
                BeginApply(ready);
                return;
            }
            PollUpdate();

            if (info == null)
            {
                RuntimeInfo r = Runtime.Read(baseDir);
                if (r != null && (server == null ? Runtime.IsAlive(r.Pid) : r.Pid == server.Id))
                {
                    info = r;
                    tray.Text = "MyClass 執行中（埠 " + r.Port + "）";
                    if (!firstOpenDone)
                    {
                        firstOpenDone = true;
                        if (!autostart) Runtime.OpenBrowser(r.LocalUrl);
                        tray.ShowBalloonTip(3000, "MyClass", "系統已在背景執行。\n右下角圖示可開啟、複製學生連線網址或結束。", ToolTipIcon.Info);
                    }
                }
            }

            bool dead = server != null ? server.HasExited : (info != null && !Runtime.IsAlive(info.Pid));
            if (dead && !gaveUp)
            {
                Log("伺服器已結束，準備重新啟動");
                info = null;
                DateTime now = DateTime.Now;
                if ((now - lastRestartWindow).TotalSeconds > 60) { lastRestartWindow = now; restartCount = 0; }
                restartCount++;
                if (restartCount > 3)
                {
                    gaveUp = true;
                    tray.Text = "MyClass 已停止";
                    tray.ShowBalloonTip(6000, "MyClass", "伺服器反覆結束，已停止自動重啟。請從選單查看執行記錄，或選「重新啟動伺服器」。", ToolTipIcon.Error);
                    return;
                }
                server = null;
                StartServer();
            }
        }

        private void RefreshMenu()
        {
            statusItem.Text = info != null ? "● 執行中　" + info.LocalUrl : (gaveUp ? "○ 已停止" : "… 啟動中");
            autostartItem.Checked = IsAutostart();
        }

        private void OpenApp()
        {
            if (info != null) Runtime.OpenBrowser(info.LocalUrl);
            else tray.ShowBalloonTip(2000, "MyClass", "伺服器啟動中，請稍候幾秒。", ToolTipIcon.Info);
        }

        private void CopyLanUrl()
        {
            if (info == null || string.IsNullOrEmpty(info.LanUrl)) return;
            try
            {
                Clipboard.SetText(info.LanUrl);
                tray.ShowBalloonTip(2500, "MyClass", "已複製：" + info.LanUrl + "\n請貼給學生，或在系統內顯示 QR Code。", ToolTipIcon.Info);
            }
            catch { }
        }

        private void OpenFolder(string path)
        {
            try
            {
                Directory.CreateDirectory(path);
                Process.Start("explorer.exe", "\"" + path + "\"");
            }
            catch { }
        }

        private static string AutostartCommand()
        {
            return "\"" + Process.GetCurrentProcess().MainModule.FileName + "\" --autostart";
        }

        /// <summary>
        /// 可攜版的更新方式是「換一個新資料夾、把 bin 複製過去」。開機自動啟動若還指向舊資料夾的 MyClass.exe，
        /// 下次開機就會跑舊版、讀到舊資料夾裡的舊資料。所以老師手動開啟這一份時，若已經設定開機自動啟動、
        /// 但指向別的位置，就改成指向自己（舊版安裝版用的也是同一個登錄值，換成可攜版時一併接手）。
        /// </summary>
        private void RepointAutostart()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey, true))
                {
                    if (k == null) return;
                    string current = k.GetValue(RunValue) as string;
                    if (string.IsNullOrEmpty(current)) return;
                    string wanted = AutostartCommand();
                    if (string.Equals(current, wanted, StringComparison.OrdinalIgnoreCase)) return;
                    k.SetValue(RunValue, wanted);
                    Log("開機自動啟動改為指向這個資料夾（原本：" + current + "）");
                }
            }
            catch { /* 寫不進登錄檔時維持原狀 */ }
        }

        private bool IsAutostart()
        {
            using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey, false))
            {
                return k != null && k.GetValue(RunValue) != null;
            }
        }

        private void ToggleAutostart()
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey))
            {
                if (IsAutostart()) k.DeleteValue(RunValue, false);
                else k.SetValue(RunValue, AutostartCommand());
            }
        }

        private void RestartServer()
        {
            if (BlockedByUpdate()) return;
            Log("使用者要求重新啟動伺服器");
            quitting = true;
            Runtime.StopServer(baseDir);
            info = null;
            server = null;
            quitting = false;
            firstOpenDone = true;
            restartCount = 0;
            StartServer();
        }

        private void Quit()
        {
            if (BlockedByUpdate()) return;
            quitting = true;
            timer.Stop();
            tray.Text = "MyClass 正在結束…";
            Runtime.StopServer(baseDir);
            tray.Visible = false;
            tray.Dispose();
            ExitThread();
        }
    }

    internal static class IconFactory
    {
        /// <summary>程式內繪製的備用圖示（藍色圓角方塊與白色「T」）。</summary>
        public static Icon Create(int size)
        {
            using (Bitmap bmp = Draw(size))
            {
                IntPtr h = bmp.GetHicon();
                return Icon.FromHandle(h);
            }
        }

        public static void WriteIco(string path)
        {
            int[] sizes = new int[] { 16, 32, 48, 256 };
            byte[][] pngs = new byte[sizes.Length][];
            for (int i = 0; i < sizes.Length; i++)
            {
                using (Bitmap bmp = Draw(sizes[i]))
                using (MemoryStream ms = new MemoryStream())
                {
                    bmp.Save(ms, System.Drawing.Imaging.ImageFormat.Png);
                    pngs[i] = ms.ToArray();
                }
            }
            using (FileStream fs = new FileStream(path, FileMode.Create))
            using (BinaryWriter w = new BinaryWriter(fs))
            {
                w.Write((short)0);
                w.Write((short)1);
                w.Write((short)sizes.Length);
                int offset = 6 + 16 * sizes.Length;
                for (int i = 0; i < sizes.Length; i++)
                {
                    w.Write((byte)(sizes[i] == 256 ? 0 : sizes[i]));
                    w.Write((byte)(sizes[i] == 256 ? 0 : sizes[i]));
                    w.Write((byte)0);
                    w.Write((byte)0);
                    w.Write((short)1);
                    w.Write((short)32);
                    w.Write(pngs[i].Length);
                    w.Write(offset);
                    offset += pngs[i].Length;
                }
                for (int i = 0; i < sizes.Length; i++) w.Write(pngs[i]);
            }
        }

        public static Bitmap Draw(int size)
        {
            Bitmap bmp = new Bitmap(size, size);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                g.Clear(Color.Transparent);
                float r = size * 0.22f;
                RectangleF rect = new RectangleF(0, 0, size - 1, size - 1);
                using (GraphicsPath path = new GraphicsPath())
                {
                    path.AddArc(rect.X, rect.Y, r * 2, r * 2, 180, 90);
                    path.AddArc(rect.Right - r * 2, rect.Y, r * 2, r * 2, 270, 90);
                    path.AddArc(rect.Right - r * 2, rect.Bottom - r * 2, r * 2, r * 2, 0, 90);
                    path.AddArc(rect.X, rect.Bottom - r * 2, r * 2, r * 2, 90, 90);
                    path.CloseFigure();
                    using (LinearGradientBrush br = new LinearGradientBrush(rect, Color.FromArgb(56, 189, 248), Color.FromArgb(2, 132, 199), 90f))
                    {
                        g.FillPath(br, path);
                    }
                }
                using (Font f = new Font("Segoe UI", size * 0.55f, FontStyle.Bold, GraphicsUnit.Pixel))
                using (StringFormat sf = new StringFormat())
                {
                    sf.Alignment = StringAlignment.Center;
                    sf.LineAlignment = StringAlignment.Center;
                    g.DrawString("T", f, Brushes.White, new RectangleF(0, size * 0.02f, size, size), sf);
                }
            }
            return bmp;
        }
    }
}
