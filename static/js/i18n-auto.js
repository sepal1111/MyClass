/* ==========================================================================
   英文介面的補充翻譯
   i18n.js 的 data-i18n 與各模組的 isEn 判斷處理大部分文字；其餘由程式動態產生的中文
   （清單、提示訊息、伺服器回傳的錯誤…）在這裡依 i18n-auto-dict.js 的對照表翻成英文。

   - 只在英文介面運作；切回中文時還原成原本的文字。
   - 必須「整段文字」符合對照表才會翻譯，所以學生姓名、班級名稱、老師輸入的內容會原樣保留。
   - 對照表的 {0}、{1}… 是變數。固定文字很短的句型（例如「{0} 分」）要求變數是數字，避免誤翻使用者輸入的內容。
   - 不處理可編輯的內容（contenteditable、textarea）與加上 translate="no" 的區塊。
   新增畫面文字時：優先使用 data-i18n 或 isEn；來不及時把中文與英文加進 i18n-auto-dict.js。
   ========================================================================== */
(function () {
  'use strict';

  const CJK = /[\u3400-\u9fff]/;
  const ATTRS = ['title', 'placeholder', 'alt', 'aria-label', 'label', 'data-placeholder'];
  const SKIP = 'script, style, textarea, [contenteditable]:not([contenteditable="false"]), [translate="no"]';
  const NUM = '[-+]?[\\d][\\d.,/: %~–-]*|-';

  const squash = (s) => s.replace(/\s+/g, ' ').trim();
  const isEn = () => (localStorage.getItem('app_lang') || 'zh-TW') === 'en';

  const exact = new Map();
  const patterns = [];
  const cache = new Map();

  (function compile() {
    for (const [rawZh, en] of Object.entries(window.I18N_AUTO_DICT || {})) {
      const zh = squash(rawZh);
      if (!/\{\d\}/.test(zh)) {
        exact.set(zh, en);
        continue;
      }
      const literal = zh.replace(/\{\d\}/g, '');
      const weak = (literal.match(/[\u3400-\u9fff]/g) || []).length <= 2;
      const order = [];
      let single = true;
      const parts = zh.split(/(\{\d\})/);
      const body = parts
        .map((p, i) => {
          const m = p.match(/^\{(\d)\}$/);
          if (!m) return p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s*');
          order.push(m[1]);
          const after = (parts[i + 1] || '').trimStart();
          const before = (parts[i - 1] || '').trimEnd();
          const numeric = /^(號|人|分|位|張|次|題|件|票|詞|秒|筆|點|份|頁|項|則|款|堂|道|種|個|mm|%)/.test(after) || /[第共]$/.test(before);
          if (numeric) return `(${NUM})`;
          single = false;
          return '([\\s\\S]*?)';
        })
        .join('');
      patterns.push({ re: new RegExp(`^${body}$`), en, order, weak: weak && !single, len: literal.length });
    }
    patterns.sort((a, b) => b.len - a.len); // 固定文字越長的句型越明確，先比對
  })();

  function lookup(s, depth) {
    if (exact.has(s)) return exact.get(s);
    for (const p of patterns) {
      const m = p.re.exec(s);
      if (!m) continue;
      const vars = {};
      let ok = true;
      for (let i = 0; i < p.order.length; i++) {
        const raw = m[i + 1].trim();
        let v = raw;
        if (CJK.test(raw)) {
          const inner = depth < 3 ? lookup(raw, depth + 1) || withPrefix(raw) : null;
          // 短句型裡帶有看不懂的中文：多半是使用者輸入的內容，不翻
          if (inner === null && p.weak) { ok = false; break; }
          if (inner !== null) v = inner;
        }
        vars[p.order[i]] = v;
      }
      if (ok) return p.en.replace(/\{(\d)\}/g, (_, n) => (vars[n] === undefined ? '' : vars[n]));
    }
    return null;
  }

  /** 開頭帶有圖示、日期或「[科目]」：開頭保留（科目翻譯），只翻後面那一段。 */
  function withPrefix(s) {
    const tag = s.match(/^\[([^\]]+)\](.*)$/);
    if (tag && exact.has(tag[1])) return `[${exact.get(tag[1])}]${find(tag[2]) || tag[2]}`;
    // 英文句子裡夾著預設的組名
    const grouped = s.replace(/第\s*(\d+)\s*組/g, 'Group $1');
    if (!CJK.test(grouped)) return grouped;
    // 以「｜」「、」串接的多段文字：每一段都有對應才翻
    if (/[｜|、]/.test(s)) {
      const parts = s.split(/(\s*[｜|、]\s*)/).map((x, i) => (i % 2 ? x.replace('｜', ' | ').replace('、', ', ') : CJK.test(x) ? find(x) : x));
      if (parts.every((x) => x !== null)) return parts.join('').trim();
    }
    const m = s.match(/^([^㐀-鿿]*[^㐀-鿿A-Za-z0-9「【（(《'"])([㐀-鿿].*)$/);
    if (!m) return null;
    const rest = lookup(m[2], 1);
    return rest === null ? null : m[1] + rest;
  }

  /** 翻成英文；沒有對應時回傳 null。 */
  function find(text) {
    if (!text || !CJK.test(text) || text.length > 2000) return null;
    if (cache.has(text)) return cache.get(text);
    const lead = text.match(/^\s*/)[0];
    const tail = text.match(/\s*$/)[0];
    let out = null;
    if (/\n/.test(text.trim())) {
      // 多行訊息：每一行都有對應就逐行翻譯（保留換行）
      const lines = text.trim().split('\n').map((l) => (CJK.test(l) ? lookup(squash(l), 0) : l));
      if (lines.every((l) => l !== null)) out = lines.join('\n');
    }
    if (out === null) out = lookup(squash(text), 0);
    if (out === null) out = withPrefix(squash(text));
    const result = out === null ? null : lead + out + tail;
    if (cache.size > 5000) cache.clear();
    cache.set(text, result);
    return result;
  }

  // ------------------------------------------------------------ 套用到畫面
  const texts = new WeakMap(); // 文字節點 → { zh, en }
  const attrs = new WeakMap(); // 元素 → { 屬性: { zh, en } }

  function doText(node) {
    const zh = node.nodeValue;
    const en = find(zh);
    if (en === null || en === zh) return;
    const el = node.parentElement;
    if (el && el.closest(SKIP)) return;
    // 沒有 value 的選項以文字當值：先固定原本的值，翻譯後送出的資料才不會變
    if (el && el.tagName === 'OPTION' && !el.hasAttribute('value')) el.setAttribute('value', squash(zh));
    texts.set(node, { zh, en });
    node.nodeValue = en;
  }

  function doAttr(el, name) {
    const zh = el.getAttribute(name);
    const en = find(zh);
    if (en === null || en === zh || el.closest('[translate="no"]')) return;
    const rec = attrs.get(el) || {};
    rec[name] = { zh, en };
    attrs.set(el, rec);
    el.setAttribute(name, en);
  }

  function walk(root, onText, onEl) {
    if (root.nodeType === 3) return onText(root);
    if (root.nodeType !== 1 && root.nodeType !== 9) return;
    if (root.nodeType === 1) onEl(root);
    const w = (root.ownerDocument || root).createTreeWalker(root, 5 /* 元素＋文字 */);
    while (w.nextNode()) (w.currentNode.nodeType === 3 ? onText : onEl)(w.currentNode);
  }

  function translateTree(root) {
    walk(root, doText, (el) => ATTRS.forEach((a) => el.hasAttribute(a) && doAttr(el, a)));
  }

  function restoreTree(root) {
    walk(
      root,
      (n) => {
        const r = texts.get(n);
        if (r && n.nodeValue === r.en) n.nodeValue = r.zh;
        texts.delete(n);
      },
      (el) => {
        const rec = attrs.get(el);
        if (!rec) return;
        for (const [a, r] of Object.entries(rec)) if (el.getAttribute(a) === r.en) el.setAttribute(a, r.zh);
        attrs.delete(el);
      }
    );
  }

  let observer = null;
  function start() {
    if (observer) return;
    observer = new MutationObserver((list) => {
      for (const m of list) {
        if (m.type === 'childList') m.addedNodes.forEach(translateTree);
        else if (m.type === 'characterData') doText(m.target);
        else doAttr(m.target, m.attributeName);
      }
      observer.takeRecords(); // 丟掉自己剛才造成的變動
    });
    observer.observe(document.documentElement, {
      childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ATTRS,
    });
    translateTree(document);
  }

  function stop() {
    if (!observer) return;
    observer.disconnect();
    observer = null;
    restoreTree(document);
  }

  function apply() {
    if (isEn()) start();
    else stop();
  }

  // 原生的確認／輸入視窗不在頁面裡，另外處理
  for (const name of ['confirm', 'prompt']) {
    const native = window[name];
    if (typeof native !== 'function') continue;
    window[name] = function (message, ...rest) {
      return native.call(window, text(message), ...rest);
    };
  }

  /** 目前是英文介面時翻譯一段文字（畫布、列印視窗等不在頁面裡的文字用）。 */
  function text(s) {
    if (typeof s !== 'string' || !isEn()) return s;
    const en = find(s);
    return en === null ? s : en;
  }

  window.I18nAuto = { text, find, apply, translateTree: (root) => { if (isEn()) translateTree(root); } };

  window.addEventListener('languageChanged', apply);
  // 沒有 i18n.js 的頁面自己監聽；有的話由 i18n.js 切換後發出 languageChanged
  if (!window.I18n) window.addEventListener('storage', (e) => { if (e.key === 'app_lang') apply(); });
  apply();
})();
