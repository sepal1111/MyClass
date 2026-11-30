// 一鍵更新的檔案替換（由 MyClassTray.cs 呼叫）。伺服器已把新版下載、驗證並解壓縮到 update\staged\pkg，
// 這裡只負責替換 system 資料夾與 MyClass.exe；不會碰 bin。
//
// update\ 資料夾裡的東西：
//   ready.json   伺服器已準備好新版，等待替換
//   staged\pkg   解壓縮好的新版
//   backup\      替換中的舊版 system；只要它存在，就代表更新還沒完成（中斷的話下次啟動會換回來）
//   old\         更新完成後的舊版，之後刪除
//   result.json  上一次更新的結果，給網頁顯示
using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace MyClass
{
    internal class Updater
    {
        private readonly string baseDir;
        private readonly Action<string> log;

        public Updater(string baseDir, Action<string> log)
        {
            this.baseDir = baseDir;
            this.log = log;
        }

        private string SystemDir { get { return Path.Combine(baseDir, "system"); } }
        private string UpdateDir { get { return Path.Combine(baseDir, "update"); } }
        private string ReadyFile { get { return Path.Combine(UpdateDir, "ready.json"); } }
        private string PackageDir { get { return Path.Combine(UpdateDir, "staged", "pkg"); } }
        private string BackupDir { get { return Path.Combine(UpdateDir, "backup"); } }
        private string OldDir { get { return Path.Combine(UpdateDir, "old"); } }

        /// <summary>有準備好的新版就回傳版本號，否則回傳 null。</summary>
        public string ReadyVersion()
        {
            try
            {
                if (!File.Exists(ReadyFile)) return null;
                Match m = Regex.Match(File.ReadAllText(ReadyFile, Encoding.UTF8), "\"version\"\\s*:\\s*\"(\\d+(?:\\.\\d+)*)\"");
                return m.Success ? m.Groups[1].Value : null;
            }
            catch { return null; }
        }

        /// <summary>上次更新在替換途中被中斷（例如停電）。</summary>
        public bool WasInterrupted()
        {
            return Directory.Exists(BackupDir);
        }

        /// <summary>把新版換上去。失敗時丟出例外，呼叫端要再呼叫 Rollback()。呼叫前伺服器必須已經結束。</summary>
        public void Swap()
        {
            string newSystem = Path.Combine(PackageDir, "system");
            string newExe = FindServer(newSystem);
            string oldExe = FindServer(SystemDir);
            if (newExe == null || !File.Exists(Path.Combine(PackageDir, "MyClass.exe"))) throw new IOException("新版檔案不完整");

            // 沿用舊的伺服器檔名：Windows 防火牆是依執行檔路徑放行，檔名不變就不會再問一次，
            // 沒有系統管理員權限的老師更新後，學生也能照常連線。實際版本看 system\version.json。
            if (oldExe != null)
            {
                string wanted = Path.Combine(newSystem, Path.GetFileName(oldExe));
                if (!string.Equals(newExe, wanted, StringComparison.OrdinalIgnoreCase)) File.Move(newExe, wanted);
            }

            Delete(OldDir);
            if (Directory.Exists(OldDir)) throw new IOException("無法清除上次更新留下的 update\\old 資料夾");
            Directory.CreateDirectory(BackupDir);
            MoveDir(SystemDir, Path.Combine(BackupDir, "system"));
            MoveDir(newSystem, SystemDir);
            Delete(ReadyFile);
        }

        /// <summary>換回舊版（也用在更新途中被中斷之後）。呼叫前伺服器必須已經結束。</summary>
        public void Rollback()
        {
            string backup = Path.Combine(BackupDir, "system");
            if (Directory.Exists(backup))
            {
                if (Directory.Exists(SystemDir)) MoveDir(SystemDir, Path.Combine(UpdateDir, "failed-" + DateTime.Now.Ticks));
                MoveDir(backup, SystemDir);
            }
            Delete(BackupDir);
            Cleanup();
        }

        /// <summary>新版已確認能啟動：標記完成，並換上新的 MyClass.exe。</summary>
        public void Commit(string selfPath)
        {
            MoveDir(BackupDir, OldDir); // 從這一刻起更新算完成，之後中斷也不會換回舊版
            string fresh = Path.Combine(PackageDir, "MyClass.exe");
            string parked = Path.Combine(OldDir, "MyClass.exe");
            try
            {
                // 執行中的程式不能覆寫，但可以改名搬走
                File.Move(selfPath, parked);
                try { File.Move(fresh, selfPath); }
                catch { File.Move(parked, selfPath); throw; }
            }
            catch (Exception ex) { log("MyClass.exe 沿用舊版：" + ex.Message); }
            try
            {
                string note = Path.Combine(PackageDir, "HOW-TO-UPDATE.txt");
                if (File.Exists(note)) File.Copy(note, Path.Combine(baseDir, "HOW-TO-UPDATE.txt"), true);
            }
            catch { /* 說明檔更新失敗不影響使用 */ }
        }

        /// <summary>刪除更新留下的檔案；刪不掉的（還被使用中）留到下次。</summary>
        public void Cleanup()
        {
            try
            {
                if (!Directory.Exists(UpdateDir) || Directory.Exists(BackupDir)) return;
                Delete(ReadyFile);
                Delete(Path.Combine(UpdateDir, "staged"));
                Delete(Path.Combine(UpdateDir, "package.zip"));
                Delete(OldDir);
                foreach (string d in Directory.GetDirectories(UpdateDir, "failed-*")) Delete(d);
            }
            catch { }
        }

        public void WriteResult(bool ok, string version)
        {
            try
            {
                Directory.CreateDirectory(UpdateDir);
                File.WriteAllText(Path.Combine(UpdateDir, "result.json"), "{\"ok\":" + (ok ? "true" : "false") + ",\"version\":\"" + version + "\"}", new UTF8Encoding(false));
            }
            catch { }
        }

        public static string FindServer(string dir)
        {
            if (!Directory.Exists(dir)) return null;
            return Directory.GetFiles(dir, "MyClassV*.exe").OrderByDescending(f => File.GetLastWriteTime(f)).FirstOrDefault();
        }

        /// <summary>搬移資料夾；防毒軟體或剛結束的程式可能還佔用檔案，多試幾次。</summary>
        private static void MoveDir(string from, string to)
        {
            for (int i = 0; ; i++)
            {
                try { Directory.Move(from, to); return; }
                catch (IOException) { if (i >= 30) throw; }
                catch (UnauthorizedAccessException) { if (i >= 30) throw; }
                Thread.Sleep(500);
            }
        }

        private static void Delete(string path)
        {
            try
            {
                if (File.Exists(path)) File.Delete(path);
                else if (Directory.Exists(path)) Directory.Delete(path, true);
            }
            catch { }
        }
    }
}
