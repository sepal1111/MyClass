// 一鍵更新：下載來源與驗證、更新檔內容檢查，以及誰可以觸發更新。
// 這些判斷錯了，等於讓別人能換掉老師電腦上的程式。
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { checkExtractedPackage, downloadVerified, isGitHubDownloadHost, isReleaseAssetUrl, parseSha256Digest } from "../src/utils/updatePackage";
import { requiredInterval } from "../src/updateCheck";
import { request, startTestServer, type TestServer } from "./helpers/server";

const REPO = "sepal1111/MyClass";
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

let tmp = "";
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "myclass-update-test-"));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("查詢新版本的時機", () => {
  test("重新啟動不受先前查詢的限制", () => {
    for (const lastOk of [true, false, null]) assert.ok(requiredInterval("startup", lastOk) <= 60_000);
  });
  test("背景查詢 3 小時一次，失敗時 10 分鐘後再試", () => {
    assert.equal(requiredInterval("auto", true), 3 * 60 * 60 * 1000);
    assert.equal(requiredInterval("auto", false), 10 * 60 * 1000);
  });
});

describe("更新檔來源", () => {
  test("只接受本專案的 Release 附件", () => {
    assert.equal(isReleaseAssetUrl(`https://github.com/${REPO}/releases/download/v9/a.zip`, REPO), true);
    for (const url of [
      "https://github.com/other/MyClass/releases/download/v9/a.zip",
      `http://github.com/${REPO}/releases/download/v9/a.zip`,
      `https://github.com.evil.test/${REPO}/releases/download/v9/a.zip`,
      `https://github.com/${REPO}/releases/download/../../../other/x/a.zip`,
      `https://github.com@evil.test/${REPO}/releases/download/v9/a.zip`,
      "不是網址",
    ]) {
      assert.equal(isReleaseAssetUrl(url, REPO), false, url);
    }
  });

  test("只接受轉址到 GitHub 的下載主機", () => {
    assert.equal(isGitHubDownloadHost("https://release-assets.githubusercontent.com/x"), true);
    assert.equal(isGitHubDownloadHost("https://evilgithubusercontent.com/x"), false);
    assert.equal(isGitHubDownloadHost("http://release-assets.githubusercontent.com/x"), false);
  });

  test("只接受完整的 sha256 摘要", () => {
    assert.equal(parseSha256Digest(`sha256:${"A".repeat(64)}`), "a".repeat(64));
    for (const d of [null, "", "sha256:abc", `md5:${"a".repeat(64)}`]) assert.equal(parseSha256Digest(d), null);
  });
});

describe("下載與驗證", () => {
  const body = Buffer.from("這是更新檔的內容".repeat(1000));
  const fake = (data: Buffer, url = "https://release-assets.githubusercontent.com/x", status = 200) =>
    (async () => {
      const res = new Response(new Uint8Array(data), { status });
      Object.defineProperty(res, "url", { value: url });
      return res;
    }) as unknown as typeof fetch;
  const run = (name: string, over: Partial<Parameters<typeof downloadVerified>[0]>) => {
    const dest = path.join(tmp, name);
    return { dest, done: downloadVerified({ url: "https://github.com/x", dest, size: body.length, sha256: sha(body), fetchImpl: fake(body), ...over }) };
  };

  test("內容正確就存檔並回報進度", async () => {
    let seen = 0;
    const { dest, done } = run("ok.zip", { onProgress: (n) => (seen = n) });
    await done;
    assert.deepEqual(fs.readFileSync(dest), body);
    assert.equal(seen, body.length);
  });

  const changed = Buffer.from(body);
  changed[0] ^= 1;
  const bad: [string, Partial<Parameters<typeof downloadVerified>[0]>][] = [
    ["內容被竄改", { fetchImpl: fake(changed) }],
    ["沒有下載完整", { fetchImpl: fake(body.subarray(0, 100)) }],
    ["比公告的大", { fetchImpl: fake(Buffer.concat([body, body])) }],
    ["被轉到其他網站", { fetchImpl: fake(body, "https://evil.test/x") }],
    ["伺服器回應錯誤", { fetchImpl: fake(body, undefined, 404) }],
  ];
  for (const [name, over] of bad) {
    test(`${name} → 失敗且不留下檔案`, async () => {
      const { dest, done } = run("bad.zip", over);
      await assert.rejects(done);
      assert.equal(fs.existsSync(dest), false);
    });
  }
});

describe("更新檔內容", () => {
  function make(name: string, change?: (root: string) => void): string {
    const dir = path.join(tmp, name);
    const root = path.join(dir, "MyClassV9.0.0");
    fs.mkdirSync(path.join(root, "system", "static"), { recursive: true });
    fs.mkdirSync(path.join(root, "system", "engine"), { recursive: true });
    fs.writeFileSync(path.join(root, "MyClass.exe"), "x");
    fs.writeFileSync(path.join(root, "system", "MyClassV9.0.0.exe"), "x");
    fs.writeFileSync(path.join(root, "system", "static", "index.html"), "x");
    fs.writeFileSync(path.join(root, "system", "engine", "q.dll.node"), "x");
    fs.writeFileSync(path.join(root, "system", "version.json"), JSON.stringify({ version: "9.0.0" }));
    change?.(root);
    return dir;
  }

  test("完整的可攜版通過", () => {
    const dir = make("good");
    assert.equal(checkExtractedPackage(dir, "9.0.0"), path.join(dir, "MyClassV9.0.0"));
  });
  const bad: [string, (root: string) => void][] = [
    ["缺少 MyClass.exe", (r) => fs.rmSync(path.join(r, "MyClass.exe"))],
    ["缺少伺服器執行檔", (r) => fs.rmSync(path.join(r, "system", "MyClassV9.0.0.exe"))],
    ["缺少資料庫引擎", (r) => fs.rmSync(path.join(r, "system", "engine", "q.dll.node"))],
    ["包含 bin（會蓋到老師的資料）", (r) => fs.mkdirSync(path.join(r, "bin"))],
    ["版本與公告不同", (r) => fs.writeFileSync(path.join(r, "system", "version.json"), '{"version":"8.0.0"}')],
    ["多出其他最上層檔案", (r) => fs.writeFileSync(path.join(r, "..", "extra.txt"), "x")],
  ];
  bad.forEach(([name, change], i) => {
    test(`${name} → 拒絕`, () => {
      const dir = make(`bad${i}`, change);
      assert.throws(() => checkExtractedPackage(dir, "9.0.0"));
    });
  });
});

describe("誰可以觸發更新", () => {
  let srv: TestServer;
  let auth: Record<string, string>;
  before(async () => {
    srv = await startTestServer();
    const info = await request(`${srv.base}/api/system/auth_info`);
    const login = await request(`${srv.base}/api/system/verify_password`, {
      method: "POST",
      body: { password: `${info.json.default_prefix}${info.json.today_mmdd}` },
    });
    auth = { Authorization: `Bearer ${login.json.auth_token}` };
  });
  after(() => srv.stop());

  const install = (headers: Record<string, string>) =>
    request(`${srv.base}/api/system/update_install`, { method: "POST", headers, body: { version: "99.0.0" } });

  test("未登入 → 401", async () => assert.equal((await install({})).status, 401));
  test("已登入但不是教師本機 → 403", async () =>
    assert.equal((await install({ ...auth, "x-forwarded-for": "1.2.3.4" })).status, 403));
  test("開發版不支援一鍵更新 → 409", async () => assert.equal((await install(auth)).status, 409));
  test("學生在家入口沒有更新端點 → 404", async () => {
    for (const p of ["/api/system/update_install", "/api/system/tray/update"]) {
      assert.equal((await request(`${srv.remoteBase}${p}`, { method: "POST", body: {} })).status, 404, p);
    }
  });
  test("托盤端點沒有正確權杖 → 403（教師登入也不行）", async () => {
    const url = `${srv.base}/api/system/tray/update`;
    assert.equal((await request(url)).status, 403);
    assert.equal((await request(url, { headers: { ...auth, "x-myclass-token": "wrong" } })).status, 403);
    assert.equal((await request(url, { method: "POST", headers: auth, body: { version: "99.0.0" } })).status, 403);
  });
  test("托盤端點權杖正確 → 回報狀態", async () => {
    const { token } = JSON.parse(fs.readFileSync(path.join(srv.binDir, "runtime.json"), "utf-8"));
    const res = await request(`${srv.base}/api/system/tray/update`, { headers: { "x-myclass-token": token } });
    assert.equal(res.status, 200);
    assert.equal(res.json.can_install, false);
    assert.equal(res.json.phase, "idle");
  });
  test("狀態會說明是否支援一鍵更新", async () => {
    const res = await request(`${srv.base}/api/system/update_status`, { headers: auth });
    assert.equal(res.json.self_update.supported, false);
    assert.equal(res.json.self_update.reason, "dev");
    assert.equal(res.json.self_update.is_local, true);
  });
});
