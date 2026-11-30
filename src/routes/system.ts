// Port of app/routers/system.py (minus the WebSocket endpoint, now handled by
// src/realtime.ts via Socket.io — see setupRealtime()).
import fs from "fs";
import path from "path";
import { Router } from "express";
import multer from "multer";
import QRCode from "qrcode";
import { prisma } from "../db";
import { getBinDir, getBundleDir } from "../paths";
import { getTodayMMDDTaipei, getTodayStrTaipei } from "../timezone";
import {
  createSession,
  DEFAULT_PASSWORD_PREFIX,
  getCurrentSessionToken,
  getPasswordPrefix,
  invalidatePrefixCache,
  isDefaultPrefix,
  isRequestAuthenticated,
  requireAuth,
} from "../middleware/auth";
import { autoCatch } from "../asyncRoute";
import { dismissVersion, getUpdateStatus, runUpdateCheck, setUpdateCheckEnabled } from "../updateCheck";
import { startSelfUpdate, withSelfUpdate } from "../selfUpdate";
import { getLocalIp } from "../utils/network";
import { isLocalRequest } from "../middleware/localOnly";
import { loginBlockedSeconds, recordLoginFailure, recordLoginSuccess } from "../middleware/loginThrottle";

export const systemRouter = autoCatch(Router());
// Logo 圖片：上傳先整個放進記憶體，限制大小避免拖垮伺服器
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// 前端用來決定要不要顯示「僅限教師本機」的功能（如作業掃描登記）；真正的攔阻在伺服器端
// （middleware/localOnly.ts），這裡只是讓其他裝置看不到多餘的選單。
systemRouter.get("/local-access", (req, res) => {
  res.json({ is_local: isLocalRequest(req) });
});

// --- Network & System Info ---

systemRouter.get("/info", async (req, res) => {
  const port = Number(req.query.port ?? 8000);
  const courseId = req.query.course_id ? Number(req.query.course_id) : undefined;
  const mode = (req.query.mode as string) ?? "mobile";

  const localIp = getLocalIp();
  const baseUrl = `https://${localIp}:${port}`;
  // 教師手機專用頁（選班級 ➜ 點名／快速加減分／紀錄／日誌／教學小工具），見 static/mobile.html
  const mobileUrl = `${baseUrl}/mobile`;
  // 學生連線 QR Code（登入畫面用）：主登入介面預設只顯示教師登入，學生改用自己的手機/平板
  // 掃這組 QR Code，帶 ?login=student 讓對方裝置上開啟的頁面直接顯示學生登入表單（見
  // static/js/app/auth.js 的 getDefaultAuthPanel()），不影響掃碼裝置以外的任何畫面。
  const studentLoginUrl = `${baseUrl}/?login=student`;
  const targetUrl = mode === "mobile" ? mobileUrl : mode === "student" ? studentLoginUrl : baseUrl;

  const qrDataUrl = await QRCode.toDataURL(targetUrl, {
    errorCorrectionLevel: "L",
    margin: 2,
    scale: 8,
  });

  res.json({
    local_ip: localIp,
    port,
    url: targetUrl,
    base_url: baseUrl,
    mobile_url: mobileUrl,
    qr_code: qrDataUrl,
  });
});

// --- Password & Auth Endpoints ---

systemRouter.get("/auth_info", async (req, res) => {
  res.json({
    today_str: getTodayStrTaipei(),
    today_mmdd: getTodayMMDDTaipei(),
    default_prefix: DEFAULT_PASSWORD_PREFIX,
    authenticated: await isRequestAuthenticated(req),
    must_change_prefix: await isDefaultPrefix(),
  });
});

systemRouter.get("/check_auth", async (req, res) => {
  res.json({
    authenticated: await isRequestAuthenticated(req),
    today_str: getTodayStrTaipei(),
    must_change_prefix: await isDefaultPrefix(),
  });
});

systemRouter.post("/verify_password", async (req, res) => {
  const blocked = loginBlockedSeconds(req);
  if (blocked > 0) {
    res.setHeader("Retry-After", String(blocked));
    res.status(429).json({
      detail: `登入嘗試次數過多，請 ${Math.ceil(blocked / 60)} 分鐘後再試，或改在教師自己的電腦登入。`,
    });
    return;
  }
  const password = String(req.body?.password ?? "");
  const prefix = await getPasswordPrefix();
  const todayMmdd = getTodayMMDDTaipei();
  const expected = `${prefix}${todayMmdd}`;

  if (password.trim() !== expected) {
    recordLoginFailure(req);
    res.status(401).json({ detail: `密碼錯誤！密碼公式為：[字頭] + [當天月日${todayMmdd}]` });
    return;
  }

  recordLoginSuccess(req);
  const token = await createSession();
  res.cookie("auth_session", token, {
    maxAge: 86400 * 1000,
    path: "/",
    sameSite: "lax",
    // 前端不用 JS 讀這個 cookie（API 用 localStorage 的 auth_token）；設為 httpOnly，XSS 就偷不到
    httpOnly: true,
  });
  res.json({ success: true, message: "身分驗證成功！", auth_token: token, auth_date: getTodayStrTaipei(), must_change_prefix: await isDefaultPrefix() });
});

systemRouter.post("/logout", async (req, res) => {
  const token = getCurrentSessionToken(req);
  if (token) {
    await prisma.systemSession.deleteMany({ where: { token } });
  }
  res.clearCookie("auth_session", { path: "/" });
  res.json({ success: true, message: "已成功登出系統！" });
});

systemRouter.post("/update_password_prefix", requireAuth, async (req, res) => {
  const currentPassword = String(req.body?.current_password ?? "");
  const newPrefixRaw = String(req.body?.new_prefix ?? "");
  const prefix = await getPasswordPrefix();
  const todayMmdd = getTodayMMDDTaipei();
  const expected = `${prefix}${todayMmdd}`;

  if (currentPassword.trim() !== expected) {
    res.status(401).json({ detail: "目前密碼驗證失敗！" });
    return;
  }

  const newPrefix = newPrefixRaw.trim();
  if (newPrefix.length < 4) {
    res.status(400).json({ detail: "密碼字頭長度至少必須為 4 碼！" });
    return;
  }

  if (newPrefix.toLowerCase() === DEFAULT_PASSWORD_PREFIX.toLowerCase()) {
    res.status(400).json({ detail: `新的密碼字頭不可使用預設值『${DEFAULT_PASSWORD_PREFIX}』！` });
    return;
  }

  await prisma.systemSetting.upsert({
    where: { key: "password_prefix" },
    update: { value: newPrefix },
    create: { key: "password_prefix", value: newPrefix },
  });
  invalidatePrefixCache();

  res.json({
    success: true,
    message: `密碼字頭已成功修改為『${newPrefix}』！今日最新密碼為：${newPrefix}${todayMmdd}`,
  });
});

// 忘記密碼的重置：未登入就能呼叫，所以只允許教師本機（非區網其他裝置）使用，
// 否則任何人都能把字頭重置成公開的預設值再登入。重置後下次登入會被強制改字頭。
systemRouter.post("/reset_password_prefix", async (req, res) => {
  if (!isLocalRequest(req)) {
    res.status(403).json({ detail: "忘記密碼的重置只能在教師本機的電腦上操作！" });
    return;
  }
  await prisma.systemSetting.upsert({
    where: { key: "password_prefix" },
    update: { value: DEFAULT_PASSWORD_PREFIX },
    create: { key: "password_prefix", value: DEFAULT_PASSWORD_PREFIX },
  });
  invalidatePrefixCache();
  const todayMmdd = getTodayMMDDTaipei();
  res.json({ success: true, message: `密碼字頭已成功恢復為預設『${DEFAULT_PASSWORD_PREFIX}』！今日密碼為：${DEFAULT_PASSWORD_PREFIX}${todayMmdd}，登入後須立即修改字頭。` });
});

// --- 新版本偵測（src/updateCheck.ts）與一鍵更新（src/selfUpdate.ts，老師同意才會執行）---

systemRouter.get("/update_status", requireAuth, async (req, res) => {
  res.json(withSelfUpdate(req, await getUpdateStatus()));
});

// 老師按「立即檢查」：向 GitHub 查一次（最短間隔 30 秒）
systemRouter.post("/update_check", requireAuth, async (req, res) => {
  res.json(withSelfUpdate(req, await runUpdateCheck({ force: true })));
});

// 「略過此版本」：該版本不再顯示提示，出現更新的版本時才會再提醒
systemRouter.post("/update_dismiss", requireAuth, async (req, res) => {
  const version = typeof req.body?.version === "string" ? req.body.version.trim() : "";
  if (!version) {
    res.status(400).json({ detail: "缺少版本號" });
    return;
  }
  res.json(withSelfUpdate(req, await dismissVersion(version)));
});

systemRouter.post("/update_settings", requireAuth, async (req, res) => {
  if (typeof req.body?.enabled !== "boolean") {
    res.status(400).json({ detail: "enabled 必須是 true 或 false" });
    return;
  }
  res.json(withSelfUpdate(req, await setUpdateCheckEnabled(req.body.enabled)));
});

// 老師按「立即更新」：會重新啟動伺服器，所以只接受教師本機
systemRouter.post("/update_install", requireAuth, async (req, res) => {
  if (!isLocalRequest(req)) {
    res.status(403).json({ detail: "只能在執行 MyClass 的電腦上更新。" });
    return;
  }
  const problem = await startSelfUpdate(typeof req.body?.version === "string" ? req.body.version.trim() : "");
  if (problem) {
    res.status(409).json({ detail: problem });
    return;
  }
  res.json(withSelfUpdate(req, await getUpdateStatus()));
});

// --- Logo & Favicon 自訂替換支援 ---

function getCustomLogoPath(): string {
  return path.join(getBinDir(), "custom_logo.png");
}
function getDefaultLogoPath(): string {
  return path.join(getBundleDir(), "static", "logo.svg");
}

systemRouter.get("/logo", (_req, res) => {
  const custom = getCustomLogoPath();
  if (fs.existsSync(custom)) {
    res.sendFile(custom, { headers: { "Content-Type": "image/png" } });
    return;
  }
  const defaultSvg = getDefaultLogoPath();
  if (fs.existsSync(defaultSvg)) {
    res.sendFile(defaultSvg, { headers: { "Content-Type": "image/svg+xml" } });
    return;
  }
  res.json({ message: "Logo not found" });
});

systemRouter.post("/logo", requireAuth, upload.single("file"), (req, res) => {
  const file = req.file;
  if (!file) {
    res.status(400).json({ detail: "請上傳 PNG、JPG 或 SVG 圖片檔案！" });
    return;
  }
  const filename = file.originalname.toLowerCase();
  if (!/\.(png|jpg|jpeg|svg|webp)$/.test(filename)) {
    res.status(400).json({ detail: "請上傳 PNG、JPG 或 SVG 圖片檔案！" });
    return;
  }
  fs.writeFileSync(getCustomLogoPath(), file.buffer);
  res.json({ success: true, message: "Logo 與 Favicon 已成功替換！" });
});

systemRouter.post("/logo/reset", requireAuth, (_req, res) => {
  const custom = getCustomLogoPath();
  if (fs.existsSync(custom)) {
    try {
      fs.unlinkSync(custom);
    } catch {
      /* best-effort */
    }
  }
  res.json({ success: true, message: "已成功恢復為系統預設 Logo！" });
});

systemRouter.get("/bgm_list", (_req, res) => {
  const musicDir = path.join(getBundleDir(), "static", "music");
  const musicList: { title: string; filename: string; url: string }[] = [];
  if (fs.existsSync(musicDir)) {
    const exts = new Set([".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac"]);
    for (const f of fs.readdirSync(musicDir).sort()) {
      const ext = path.extname(f).toLowerCase();
      if (exts.has(ext)) {
        musicList.push({ title: path.basename(f, ext), filename: f, url: `/static/music/${f}` });
      }
    }
  }
  res.json({ music: musicList });
});
