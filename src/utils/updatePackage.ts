// 更新檔的下載、驗證與檢查（不碰資料庫，方便單獨測試）。流程見 src/selfUpdate.ts。
import crypto from "crypto";
import fs from "fs";
import path from "path";

const STALL_TIMEOUT_MS = 60_000; // 這麼久沒有收到任何資料就放棄

/** 只接受本專案在 GitHub Release 上的附件網址。 */
export function isReleaseAssetUrl(url: string, repo: string): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === "https:" &&
      u.host === "github.com" &&
      u.pathname.toLowerCase().startsWith(`/${repo.toLowerCase()}/releases/download/`)
    );
  } catch {
    return false;
  }
}

/** GitHub 會把附件轉址到自己的下載主機；轉到其他網域一律不接受。 */
export function isGitHubDownloadHost(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.host === "github.com" || u.host.endsWith(".githubusercontent.com"));
  } catch {
    return false;
  }
}

/** GitHub API 的 digest 欄位："sha256:<64 個十六進位字元>" → 十六進位字串；格式不符回傳 null。 */
export function parseSha256Digest(digest: unknown): string | null {
  const m = typeof digest === "string" ? digest.match(/^sha256:([0-9a-f]{64})$/i) : null;
  return m ? m[1].toLowerCase() : null;
}

export interface DownloadOptions {
  url: string;
  dest: string;
  size: number;
  sha256: string;
  onProgress?: (received: number) => void;
  fetchImpl?: typeof fetch;
}

/** 下載並驗證大小與 SHA-256；任何一項不符就刪掉檔案並丟出錯誤。 */
export async function downloadVerified(opts: DownloadOptions): Promise<void> {
  const abort = new AbortController();
  let timer = setTimeout(() => abort.abort(), STALL_TIMEOUT_MS);
  const file = await fs.promises.open(opts.dest, "w");
  try {
    const res = await (opts.fetchImpl ?? fetch)(opts.url, {
      headers: { "User-Agent": "MyClass-UpdateCheck" },
      signal: abort.signal,
    });
    if (!res.ok || !res.body) throw new Error(`下載失敗（HTTP ${res.status}）`);
    if (!isGitHubDownloadHost(res.url)) throw new Error("下載網址被轉到 GitHub 以外的網站，已停止更新");

    const hash = crypto.createHash("sha256");
    let received = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(timer);
      timer = setTimeout(() => abort.abort(), STALL_TIMEOUT_MS);
      received += chunk.length;
      if (received > opts.size) throw new Error("更新檔大小不符，已停止更新");
      hash.update(chunk);
      await file.writeFile(chunk);
      opts.onProgress?.(received);
    }
    if (received !== opts.size) throw new Error("更新檔沒有下載完整，請再試一次");
    if (hash.digest("hex") !== opts.sha256) throw new Error("更新檔驗證失敗（內容與 GitHub 上的不一致），已停止更新");
    await file.close();
  } catch (err) {
    await file.close().catch(() => undefined);
    fs.rmSync(opts.dest, { force: true });
    if (abort.signal.aborted) throw new Error("下載逾時，請確認網路後再試一次");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 檢查解壓縮後的內容是不是完整的 Windows 可攜版；回傳唯一的最上層資料夾。 */
export function checkExtractedPackage(dir: string, version: string): string {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0].isDirectory()) throw new Error("更新檔內容不符合預期的格式");
  const root = path.join(dir, entries[0].name);
  if (fs.existsSync(path.join(root, "bin"))) throw new Error("更新檔不應該包含 bin 資料夾，已停止更新");

  const system = path.join(root, "system");
  const isFile = (p: string) => fs.existsSync(p) && fs.statSync(p).isFile();
  const list = (p: string) => (fs.existsSync(p) ? fs.readdirSync(p) : []);
  const ok =
    isFile(path.join(root, "MyClass.exe")) &&
    isFile(path.join(system, "static", "index.html")) &&
    list(system).filter((f) => /^MyClassV.*\.exe$/i.test(f)).length === 1 &&
    list(path.join(system, "engine")).some((f) => f.endsWith(".node"));
  if (!ok) throw new Error("更新檔缺少必要的檔案，已停止更新");

  let packaged: unknown = null;
  try {
    packaged = JSON.parse(fs.readFileSync(path.join(system, "version.json"), "utf-8"))?.version;
  } catch {
    /* 當作版本不符 */
  }
  if (packaged !== version) throw new Error("更新檔的版本與公告的版本不一致，已停止更新");
  return root;
}
