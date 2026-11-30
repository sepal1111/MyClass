// 一鍵更新（Windows 可攜版）：老師同意後才下載並安裝新版本。
//
// 分工：伺服器負責「下載、驗證、解壓縮」到 <程式資料夾>/update/staged/pkg，寫入 update/ready.json 後，
// 由托盤程式 MyClass.exe（tools/tray/MyClassTray.cs）關閉伺服器、替換 system 資料夾並重新啟動；
// 新版啟動不起來就自動換回舊版。整個過程不會替換 bin（班級、學生、成績與上傳檔案）。
//
// 信任來源：只從本專案的 GitHub Release 下載，並比對 GitHub API 提供的 SHA-256；沒有 SHA-256 就不提供一鍵更新。
// 不支援的情況（macOS、舊的安裝版、沒有透過新版托盤啟動）沿用手動更新說明。
import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import type { Request } from "express";
import { getExeDir } from "./paths";
import { isLocalRequest } from "./middleware/localOnly";
import {
  compareVersions,
  detectEdition,
  fetchLatestRelease,
  getUpdateStatus,
  parseVersion,
  pickDownload,
  REPO,
  type UpdateStatus,
} from "./updateCheck";
import { checkExtractedPackage, downloadVerified, isReleaseAssetUrl, parseSha256Digest } from "./utils/updatePackage";

const MIN_FREE_BYTES = 600 * 1024 * 1024;

export interface UpdateJob {
  phase: "idle" | "downloading" | "extracting" | "restarting" | "error";
  version: string | null;
  received: number;
  total: number;
  error: string | null;
}

let job: UpdateJob = { phase: "idle", version: null, received: 0, total: 0, error: null };

const updateDir = () => path.join(getExeDir(), "update");
const readyFile = () => path.join(updateDir(), "ready.json");

/** 托盤還在替換或驗證新版（新版伺服器在驗證期間也會先啟動一次）。 */
function trayIsApplying(): boolean {
  return fs.existsSync(readyFile()) || fs.existsSync(path.join(updateDir(), "backup"));
}

/** 上一次安裝的結果（由托盤寫入）。 */
function readLastResult(): { ok: boolean; version: string } | null {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(updateDir(), "result.json"), "utf-8"));
    return typeof r?.ok === "boolean" ? { ok: r.ok, version: String(r.version ?? "") } : null;
  } catch {
    return null;
  }
}

/** 這台電腦不能一鍵更新的原因；可以的話回傳 null。 */
function unsupportedReason(status: UpdateStatus): string | null {
  if (status.edition === "dev") return "dev";
  if (process.platform !== "win32") return "platform";
  if (status.edition === "installed") return "installed";
  // 托盤啟動伺服器時會帶上這個環境變數；舊版托盤或直接執行伺服器時沒有人能替換檔案
  if (process.env.MYCLASS_TRAY_UPDATER !== "1") return "no_tray";
  if (status.env_disabled) return "env_disabled";
  if (!status.download || !parseSha256Digest(status.download.digest)) return "no_digest";
  return null;
}

export interface SelfUpdateInfo {
  supported: boolean;
  reason: string | null;
  is_local: boolean;
  applying: boolean;
  job: UpdateJob;
  last_result: { ok: boolean; version: string } | null;
}

export function withSelfUpdate(req: Request, status: UpdateStatus): UpdateStatus & { self_update: SelfUpdateInfo } {
  const reason = unsupportedReason(status);
  return {
    ...status,
    self_update: {
      supported: reason === null,
      reason,
      is_local: isLocalRequest(req),
      applying: trayIsApplying(),
      job,
      last_result: readLastResult(),
    },
  };
}

function extract(zipName: string, outName: string): Promise<void> {
  // 指定 Windows 內建的 tar（可解 zip）；用相對路徑，避免資料夾含中文時的編碼問題
  const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  return new Promise((resolve, reject) => {
    execFile(tar, ["-xf", zipName, "-C", outName], { cwd: updateDir(), windowsHide: true, timeout: 5 * 60_000 }, (err) =>
      err ? reject(new Error("更新檔解壓縮失敗，請確認磁碟空間後再試一次")) : resolve()
    );
  });
}

async function run(version: string): Promise<void> {
  // 重新向 GitHub 取得資料，不用先前存下來的查詢結果
  const latest = await fetchLatestRelease();
  if (!latest || latest.version !== version) throw new Error("最新版本已經變更，請重新檢查更新後再試一次");
  const asset = pickDownload(latest.assets, detectEdition());
  const sha256 = parseSha256Digest(asset?.digest);
  if (!asset || !sha256 || !isReleaseAssetUrl(asset.url, REPO)) throw new Error("找不到可以驗證的更新檔，請改用手動更新");

  const dir = updateDir();
  for (const name of ["staged", "package.zip", "result.json"]) {
    fs.rmSync(path.join(dir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
  fs.mkdirSync(path.join(dir, "staged"), { recursive: true });
  const disk = await fs.promises.statfs(dir);
  if (disk.bavail * disk.bsize < MIN_FREE_BYTES) throw new Error("磁碟空間不足，請先空出至少 600 MB 再更新");

  job.total = asset.size;
  const zip = path.join(dir, "package.zip");
  await downloadVerified({ url: asset.url, dest: zip, size: asset.size, sha256, onProgress: (n) => (job.received = n) });

  job.phase = "extracting";
  await extract("package.zip", "staged");
  const root = checkExtractedPackage(path.join(dir, "staged"), version);
  // 防毒軟體可能正在掃描剛解壓縮的檔案，多試幾次
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(root, path.join(dir, "staged", "pkg"));
      break;
    } catch (err) {
      if (i >= 20) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  fs.rmSync(zip, { force: true });

  job.phase = "restarting";
  const tmp = `${readyFile()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version }), "utf-8");
  fs.renameSync(tmp, readyFile()); // 一次到位，托盤不會讀到寫一半的檔案
  console.log(`[update] v${version} 已下載並驗證完成，等待托盤程式替換`);
}

/** 開始更新。回傳 null 代表已開始；否則是不能開始的原因（給使用者看的文字）。 */
export async function startSelfUpdate(version: string): Promise<string | null> {
  const status = await getUpdateStatus();
  if (unsupportedReason(status)) return "這台電腦無法自動更新，請改用手動更新。";
  const current = parseVersion(status.current_version ?? "");
  const wanted = parseVersion(version);
  if (!current || !wanted || status.latest?.version !== version || compareVersions(wanted, current) <= 0) {
    return "沒有可以安裝的新版本，請重新檢查更新。";
  }
  if (trayIsApplying() || job.phase === "downloading" || job.phase === "extracting") return "更新已經在進行中。";

  job = { phase: "downloading", version, received: 0, total: status.download?.size ?? 0, error: null };
  console.log(`[update] 使用者同意更新到 v${version}，開始下載`);
  run(version).catch((err: Error) => {
    console.warn("[update] 更新失敗：", err.message);
    job = { ...job, phase: "error", error: err.message };
    for (const name of ["staged", "package.zip"]) {
      try {
        fs.rmSync(path.join(updateDir(), name), { recursive: true, force: true });
      } catch {
        /* 下次更新前會再清一次 */
      }
    }
  });
  return null;
}
