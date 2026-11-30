// 英文介面：對照表完整性，以及補充翻譯（static/js/i18n-auto.js）不會動到使用者輸入的內容。
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import vm from "vm";
import { ROOT } from "./helpers/server";

const read = (f: string) => fs.readFileSync(path.join(ROOT, "static", "js", f), "utf-8");
const CJK = /[㐀-鿿]/;

function loadAuto() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = { addEventListener() {}, confirm() {}, prompt() {} };
  const ctx = {
    window: win,
    document: { nodeType: 9, documentElement: {}, createTreeWalker: () => ({ nextNode: () => false }) },
    localStorage: { getItem: () => "en" },
    MutationObserver: class { observe() {} takeRecords() {} disconnect() {} },
  };
  vm.createContext(ctx);
  for (const f of ["i18n-auto-dict.js", "i18n-auto.js"]) vm.runInContext(read(f), ctx);
  return { find: win.I18nAuto.find as (s: string) => string | null, dict: win.I18N_AUTO_DICT as Record<string, string> };
}

describe("英文介面", () => {
  test("i18n.js 的每個中文項目都有英文", () => {
    const m = read("i18n.js").match(/const I18N_DICT = (\{[\s\S]*?\n {2}\});/);
    assert.ok(m);
    const d = vm.runInNewContext(`(${m[1]})`) as Record<string, Record<string, string>>;
    assert.deepEqual(Object.keys(d["zh-TW"]).filter((k) => !(k in d.en)), []);
  });

  test("index.html 用到的翻譯項目都存在", () => {
    const html = fs.readFileSync(path.join(ROOT, "static", "index.html"), "utf-8");
    const i18n = read("i18n.js");
    const keys = new Set([...html.matchAll(/data-i18n(?:-\w+)?="([^"]+)"/g)].map((x) => x[1]));
    assert.deepEqual([...keys].filter((k) => !i18n.includes(`'${k}'`)), []);
  });

  const { find, dict } = loadAuto();

  test("補充對照表的每一句都能翻成不含中文的英文", () => {
    const bad = Object.keys(dict)
      .map((k) => k.replace(/\{\d\}/g, "7"))
      .filter((s) => CJK.test((find(s) ?? s).replace(/王小明/g, "")));
    assert.deepEqual(bad, []);
  });

  test("學生姓名、班級與老師輸入的內容原樣保留", () => {
    for (const s of ["王小明", "三年一班", "三年一班 國語", "我今天考了100 分", "王小明很專心", "小明說：我完成", "他已評分"]) {
      assert.equal(find(s), null, s);
    }
    assert.equal(find("確定要刪除「王小明」嗎？\n此操作無法復原！"), "Delete “王小明”?\nThis cannot be undone!");
  });

  test("組合文字與伺服器訊息", () => {
    assert.equal(find("刪除失敗：找不到該檔案"), "Delete failed: File not found");
    assert.equal(find("2026-11-30 🍱 午休"), "2026-11-30 🍱 Lunch break");
    assert.equal(find("第 3 組"), "Group 3");
  });
});
