// world — 自分用の無限テキストキャンバス（Your World of Text 風、日本語・AA対応）
// 1マス = 半角1文字。全角（Shift_JIS の2バイト文字や CJK）は2マスを使う（MS ゴシックと同じ字幅の決まり）
// データは localStorage に 32x16 マスのチャンク単位で保存する
(() => {
  'use strict';

  // ===== 設定 =====
  const CHUNK_W = 32;
  const CHUNK_H = 16;
  const CONT = '\u0001'; // 全角文字の右半分のマスに入れる印
  const FONT_NAME = 'BIZ UDGothic';
  const FONT_FAMILY = `"${FONT_NAME}", "MS Gothic", "ＭＳ ゴシック", "Osaka-Mono", monospace`;
  const MIN_FS = 6;
  const MAX_FS = 72;
  const DEFAULT_FS = 16;

  const params = new URLSearchParams(location.search);
  const WORLD = (params.get('w') || 'main').replace(/[^\w\-ぁ-んァ-ヶー一-龠]/g, '').slice(0, 40) || 'main';
  const KEY_CHUNK = `tw:${WORLD}:c:`;
  const KEY_VIEW = `tw:${WORLD}:view`;
  const KEY_PREFS = 'tw:prefs';

  // ===== 字幅 =====
  // Shift_JIS（Windows-31J）の2バイト文字は全角。MS ゴシック / BIZ UDゴシックの字幅と一致する
  const jisWide = new Set();
  (() => {
    const bytes = [];
    for (let a = 0x81; a <= 0xEF; a++) {
      if (a > 0x9F && a < 0xE0) continue;
      for (let b = 0x40; b <= 0xFC; b++) if (b !== 0x7F) bytes.push(a, b);
    }
    try {
      const s = new TextDecoder('shift_jis').decode(new Uint8Array(bytes));
      for (const ch of s) if (ch.codePointAt(0) >= 0x80 && ch !== '�') jisWide.add(ch);
    } catch (_) { /* shift_jis 非対応ならレンジ判定だけ */ }
  })();

  function isWideRange(cp) {
    return (cp >= 0x1100 && cp <= 0x115F) || (cp >= 0x2E80 && cp <= 0x303E) || (cp >= 0x3041 && cp <= 0x33FF) ||
      (cp >= 0x3400 && cp <= 0x4DBF) || (cp >= 0x4E00 && cp <= 0x9FFF) || (cp >= 0xA000 && cp <= 0xA4CF) ||
      (cp >= 0xAC00 && cp <= 0xD7A3) || (cp >= 0xF900 && cp <= 0xFAFF) || (cp >= 0xFE30 && cp <= 0xFE4F) ||
      (cp >= 0xFF00 && cp <= 0xFF60) || (cp >= 0xFFE0 && cp <= 0xFFE6) || (cp >= 0x1F000 && cp <= 0x1FAFF) ||
      (cp >= 0x20000 && cp <= 0x3FFFD);
  }

  const widthCache = new Map();
  function gWidth(g) {
    let w = widthCache.get(g);
    if (w) return w;
    const cp = g.codePointAt(0);
    if (cp >= 0xFF61 && cp <= 0xFF9F) w = 1; // 半角カナ
    else if (jisWide.has(String.fromCodePoint(cp)) || isWideRange(cp) || g.includes('️')) w = 2;
    else w = 1;
    widthCache.set(g, w);
    return w;
  }

  // 結合文字・異体字セレクタ・ZWJ は前の文字にくっつける（半角カナの濁点は独立した1マス）
  const MARK_RE = /\p{M}/u;
  function splitGraphemes(str) {
    const out = [];
    let prevZWJ = false;
    for (const ch of str) {
      const cp = ch.codePointAt(0);
      const attach = out.length > 0 && (prevZWJ || cp === 0x200D || (cp >= 0xFE00 && cp <= 0xFE0F) ||
        (cp >= 0x1F3FB && cp <= 0x1F3FF) || (cp >= 0xE0020 && cp <= 0xE007F) ||
        (MARK_RE.test(ch) && cp !== 0xFF9E && cp !== 0xFF9F));
      if (attach) out[out.length - 1] += ch;
      else out.push(ch);
      prevZWJ = cp === 0x200D;
    }
    return out;
  }

  // ===== データ =====
  const chunks = new Map(); // "cx,cy" -> { cx, cy, cells: string[], n }
  const dirty = new Set();

  function getChunk(cx, cy, create) {
    const k = cx + ',' + cy;
    let c = chunks.get(k);
    if (!c && create) {
      c = { cx, cy, cells: new Array(CHUNK_W * CHUNK_H).fill(''), n: 0 };
      chunks.set(k, c);
    }
    return c;
  }

  function cellAt(x, y) {
    const cx = Math.floor(x / CHUNK_W), cy = Math.floor(y / CHUNK_H);
    const c = chunks.get(cx + ',' + cy);
    if (!c) return '';
    return c.cells[(y - cy * CHUNK_H) * CHUNK_W + (x - cx * CHUNK_W)];
  }

  let tx = null; // 記録中の取り消し単位
  function rawSet(x, y, v) {
    const cx = Math.floor(x / CHUNK_W), cy = Math.floor(y / CHUNK_H);
    const c = getChunk(cx, cy, v !== '');
    if (!c) return; // 空のチャンクに空を書く
    const i = (y - cy * CHUNK_H) * CHUNK_W + (x - cx * CHUNK_W);
    const old = c.cells[i];
    if (old === v) return;
    c.cells[i] = v;
    c.n += (v !== '') - (old !== '');
    if (tx) tx.changes.push([x, y, old, v]);
    dirty.add(cx + ',' + cy);
    scheduleSave();
  }

  // (x,y) を占めている文字をまるごと消す（全角の片割れなら相方も）
  function clearAt(x, y) {
    const v = cellAt(x, y);
    if (v === CONT) {
      rawSet(x, y, '');
      const head = cellAt(x - 1, y);
      if (head && head !== CONT) rawSet(x - 1, y, '');
    } else if (v) {
      rawSet(x, y, '');
      if (cellAt(x + 1, y) === CONT) rawSet(x + 1, y, '');
    }
  }

  function putChar(x, y, g) {
    const w = gWidth(g);
    for (let i = 0; i < w; i++) clearAt(x + i, y);
    if (g !== ' ') {
      rawSet(x, y, g);
      if (w === 2) rawSet(x + 1, y, CONT);
    }
    return w;
  }

  // ===== 保存 =====
  let saveTimer = 0;
  function scheduleSave() {
    if (!saveTimer) saveTimer = setTimeout(flushSave, 400);
  }
  function flushSave() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    try {
      for (const k of dirty) {
        const c = chunks.get(k);
        if (!c || c.n === 0) {
          localStorage.removeItem(KEY_CHUNK + k);
          if (c) chunks.delete(k);
          continue;
        }
        const obj = {};
        c.cells.forEach((v, i) => { if (v) obj[i] = v; });
        localStorage.setItem(KEY_CHUNK + k, JSON.stringify(obj));
      }
      dirty.clear();
    } catch (e) {
      toast('保存できませんでした（容量オーバー？）: ' + e.message, 5000);
    }
  }

  function parseChunk(k, str) {
    const [cx, cy] = k.split(',').map(Number);
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;
    if (str == null) { chunks.delete(k); return; }
    let obj;
    try { obj = JSON.parse(str); } catch (_) { return; }
    const c = { cx, cy, cells: new Array(CHUNK_W * CHUNK_H).fill(''), n: 0 };
    for (const i in obj) {
      const idx = +i;
      if (idx >= 0 && idx < c.cells.length && typeof obj[i] === 'string' && obj[i]) { c.cells[idx] = obj[i]; c.n++; }
    }
    chunks.set(k, c);
  }

  function loadAll() {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(KEY_CHUNK)) parseChunk(key.slice(KEY_CHUNK.length), localStorage.getItem(key));
    }
  }

  // 別タブで書いた内容を反映
  addEventListener('storage', (e) => {
    if (e.key && e.key.startsWith(KEY_CHUNK)) {
      parseChunk(e.key.slice(KEY_CHUNK.length), e.newValue);
      requestRender();
    }
  });
  addEventListener('pagehide', () => { flushSave(); saveView(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { flushSave(); saveView(); } });

  // ===== 設定・表示状態 =====
  let prefs = {};
  try { prefs = JSON.parse(localStorage.getItem(KEY_PREFS)) || {}; } catch (_) { }
  function savePrefs() { try { localStorage.setItem(KEY_PREFS, JSON.stringify(prefs)); } catch (_) { } }

  let zoomF = clamp(+prefs.fontSize || DEFAULT_FS, MIN_FS, MAX_FS);
  let fontSize, cw, ch;
  function updateMetrics() {
    fontSize = clamp(Math.round(zoomF / 2) * 2, MIN_FS, MAX_FS); // 偶数にしてマス幅を整数pxに
    cw = fontSize / 2;
    ch = Math.round(fontSize * 1.125);
  }
  updateMetrics();
  let showGrid = !!prefs.grid;

  let vx = 0, vy = 0; // 画面左上のマス座標（小数）
  const cursor = { x: 0, y: 0 };
  let anchorX = 0; // Enter で戻る列
  let sel = null; // { ax, ay, bx, by }
  let comp = ''; // IME 変換中の文字列
  let composing = false;
  let focused = false;

  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }

  // ===== DOM =====
  const canvas = document.getElementById('tw-canvas');
  const ctx = canvas.getContext('2d');
  const ta = document.getElementById('tw-input');
  const hud = document.getElementById('tw-hud');
  const menuBtn = document.getElementById('tw-menu-btn');
  const menu = document.getElementById('tw-menu');
  const help = document.getElementById('tw-help');
  const fileInput = document.getElementById('tw-file');
  const toastEl = document.getElementById('tw-toast');
  let W = 0, H = 0, dpr = 1;

  function resize() {
    dpr = window.devicePixelRatio || 1;
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    requestRender();
  }
  addEventListener('resize', resize);

  let theme;
  const darkMQ = matchMedia('(prefers-color-scheme: dark)');
  function updateTheme() {
    theme = darkMQ.matches
      ? { bg: '#111', fg: '#e8e8e8', grid: 'rgba(255,255,255,.07)', cursor: 'rgba(255,214,0,.45)', cursorLine: '#c9a800', sel: 'rgba(80,140,255,.30)', comp: 'rgba(255,255,255,.12)', axis: 'rgba(255,255,255,.12)' }
      : { bg: '#fff', fg: '#111', grid: 'rgba(0,0,0,.06)', cursor: 'rgba(255,214,0,.55)', cursorLine: '#b89600', sel: 'rgba(60,120,255,.22)', comp: 'rgba(0,0,0,.06)', axis: 'rgba(0,0,0,.10)' };
    requestRender();
  }
  darkMQ.addEventListener('change', updateTheme);

  // ===== フォント =====
  const measureCache = new Map(); // 100px での字幅
  const mctx = document.createElement('canvas').getContext('2d');
  function measure(g) {
    let m = measureCache.get(g);
    if (m === undefined) {
      mctx.font = `100px ${FONT_FAMILY}`;
      m = mctx.measureText(g).width / 100;
      measureCache.set(g, m);
    }
    return m;
  }
  // Google Fonts の BIZ UDゴシックは unicode-range で分割配信なので、使う文字を明示的に読み込ませる
  const fontRequested = new Set();
  let fontPending = '';
  function requestGlyph(g) {
    if (fontRequested.has(g)) return;
    fontRequested.add(g);
    fontPending += g;
  }
  function flushFontLoad() {
    if (!fontPending || !document.fonts) { fontPending = ''; return; }
    const text = fontPending;
    fontPending = '';
    document.fonts.load(`16px "${FONT_NAME}"`, text).then((faces) => {
      if (faces.length) { measureCache.clear(); requestRender(); }
    }).catch(() => { });
  }
  if (document.fonts) {
    document.fonts.addEventListener('loadingdone', () => { measureCache.clear(); requestRender(); });
  }

  let baselineRatio = 0.88;
  function updateBaseline() {
    mctx.font = `100px ${FONT_FAMILY}`;
    const m = mctx.measureText('あ');
    if (m.fontBoundingBoxAscent) {
      const asc = m.fontBoundingBoxAscent / 100, desc = m.fontBoundingBoxDescent / 100;
      baselineRatio = asc / (asc + desc);
    }
  }

  // ===== 描画 =====
  let renderQueued = false;
  function requestRender() {
    if (!renderQueued) { renderQueued = true; requestAnimationFrame(render); }
  }

  function render() {
    renderQueued = false;
    if (!theme) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, W, H);

    const x0 = Math.floor(vx), y0 = Math.floor(vy);
    const cols = Math.ceil(W / cw) + 2, rows = Math.ceil(H / ch) + 2;
    const sx = (x) => (x - vx) * cw;
    const sy = (y) => (y - vy) * ch;

    // グリッド
    if (showGrid) {
      ctx.fillStyle = theme.grid;
      for (let c = 0; c < cols; c++) {
        const x = x0 + c;
        ctx.fillRect(Math.round(sx(x)), 0, 1, H);
      }
      for (let r = 0; r < rows; r++) ctx.fillRect(0, Math.round(sy(y0 + r)), W, 1);
    }
    // 原点の目印
    ctx.fillStyle = theme.axis;
    ctx.fillRect(Math.round(sx(0)) - 1, Math.round(sy(0)), 1, ch);

    // 選択範囲
    if (sel) {
      const s = normSel();
      ctx.fillStyle = theme.sel;
      ctx.fillRect(sx(s.x0), sy(s.y0), (s.x1 - s.x0 + 1) * cw, (s.y1 - s.y0 + 1) * ch);
    }

    // カーソル
    if (!comp) {
      const cwid = curWidth();
      if (focused) {
        ctx.fillStyle = theme.cursor;
        ctx.fillRect(sx(cursor.x), sy(cursor.y), cwid * cw, ch);
      } else {
        ctx.strokeStyle = theme.cursorLine;
        ctx.lineWidth = 1;
        ctx.strokeRect(sx(cursor.x) + 0.5, sy(cursor.y) + 0.5, cwid * cw - 1, ch - 1);
      }
    }

    // 文字
    ctx.font = `${fontSize}px ${FONT_FAMILY}`;
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = theme.fg;
    const baseOff = (ch - fontSize) / 2 + fontSize * baselineRatio;
    const xa = x0 - 1, xb = x0 + cols, ya = y0, yb = y0 + rows;
    for (let cy = Math.floor(ya / CHUNK_H); cy <= Math.floor(yb / CHUNK_H); cy++) {
      for (let cx = Math.floor(xa / CHUNK_W); cx <= Math.floor(xb / CHUNK_W); cx++) {
        const c = chunks.get(cx + ',' + cy);
        if (!c || c.n === 0) continue;
        const bx = cx * CHUNK_W, by = cy * CHUNK_H;
        const ly0 = Math.max(0, ya - by), ly1 = Math.min(CHUNK_H - 1, yb - by);
        const lx0 = Math.max(0, xa - bx), lx1 = Math.min(CHUNK_W - 1, xb - bx);
        for (let ly = ly0; ly <= ly1; ly++) {
          const py = sy(by + ly) + baseOff;
          for (let lx = lx0; lx <= lx1; lx++) {
            const v = c.cells[ly * CHUNK_W + lx];
            if (!v || v === CONT) continue;
            drawGlyph(v, sx(bx + lx), py);
          }
        }
      }
    }

    // IME 変換中の文字列
    if (comp) {
      const gs = splitGraphemes(comp);
      let w = 0;
      for (const g of gs) w += gWidth(g);
      const px = sx(cursor.x), py = sy(cursor.y);
      ctx.fillStyle = theme.bg;
      ctx.fillRect(px, py, w * cw, ch);
      ctx.fillStyle = theme.comp;
      ctx.fillRect(px, py, w * cw, ch);
      ctx.fillStyle = theme.fg;
      let x = px;
      for (const g of gs) { drawGlyph(g, x, py + baseOff); x += gWidth(g) * cw; }
      ctx.fillRect(px, py + ch - 2, w * cw, 1);
    }

    flushFontLoad();
    placeInput();
    updateHud();
  }

  function drawGlyph(g, x, baseline) {
    requestGlyph(g);
    const w = gWidth(g) * cw;
    const m = measure(g) * fontSize;
    if (Math.abs(m - w) < 0.5) ctx.fillText(g, x, baseline);
    else if (m > w) ctx.fillText(g, x, baseline, w); // はみ出す字（フォールバックの絵文字など）は押し込む
    else ctx.fillText(g, x + (w - m) / 2, baseline); // 細い字は真ん中に
  }

  function curWidth() {
    const v = cellAt(cursor.x, cursor.y);
    return v && v !== CONT ? gWidth(v) : 1;
  }

  // IME の変換候補がカーソルの位置に出るよう、見えない入力欄を動かす
  function placeInput() {
    const x = (cursor.x - vx) * cw, y = (cursor.y - vy) * ch;
    ta.style.transform = `translate(${Math.round(clamp(x, 0, W - 4))}px, ${Math.round(clamp(y, 0, H - ch))}px)`;
    ta.style.height = ch + 'px';
  }

  let hudText = '';
  function updateHud() {
    let t = `${cursor.x}, ${cursor.y}`;
    if (sel) { const s = normSel(); t += `  選択 ${s.x1 - s.x0 + 1}×${s.y1 - s.y0 + 1}`; }
    if (WORLD !== 'main') t += `  ·  ${WORLD}`;
    if (t !== hudText) { hud.textContent = t; hudText = t; }
  }

  // ===== 取り消し =====
  const undoStack = [], redoStack = [];
  let lastKind = '', lastTime = 0;
  function begin(kind) {
    const now = performance.now();
    if (kind === 'type' && lastKind === 'type' && now - lastTime < 1000 && undoStack.length) {
      tx = undoStack.pop();
    } else {
      tx = { changes: [], before: { x: cursor.x, y: cursor.y, a: anchorX } };
    }
    lastKind = kind;
    lastTime = now;
  }
  function commit() {
    if (tx && tx.changes.length) {
      tx.after = { x: cursor.x, y: cursor.y, a: anchorX };
      undoStack.push(tx);
      if (undoStack.length > 1000) undoStack.shift();
      redoStack.length = 0;
    }
    tx = null;
  }
  function breakMerge() { lastKind = ''; }
  function applyTx(t, forward) {
    const list = forward ? t.changes : t.changes.slice().reverse();
    for (const [x, y, o, n] of list) rawSet(x, y, forward ? n : o);
    const c = forward ? t.after : t.before;
    cursor.x = c.x; cursor.y = c.y; anchorX = c.a;
    breakMerge();
    sel = null;
    ensureVisible();
    requestRender();
  }
  function undo() { const t = undoStack.pop(); if (t) { applyTx(t, false); redoStack.push(t); } }
  function redo() { const t = redoStack.pop(); if (t) { applyTx(t, true); undoStack.push(t); } }

  // ===== 編集 =====
  function insertText(text, kind) {
    text = text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
    begin(kind);
    // 貼り付けは2行目以降も貼り始めた列にそろえる（AAが崩れないように）
    const lineStart = kind === 'paste' ? cursor.x : anchorX;
    text.split('\n').forEach((line, i) => {
      if (i > 0) { cursor.y++; cursor.x = lineStart; }
      for (const g of splitGraphemes(line)) {
        const cp = g.codePointAt(0);
        if (cp < 0x20 || (cp >= 0x7F && cp < 0xA0) || cp === 0x200B || cp === 0xFEFF) continue;
        cursor.x += putChar(cursor.x, cursor.y, g);
      }
    });
    commit();
    sel = null;
    ensureVisible();
    requestRender();
  }

  function backspace() {
    let nx = cursor.x - 1;
    if (cellAt(nx, cursor.y) === CONT) nx--;
    begin('del');
    cursor.x = nx;
    clearAt(nx, cursor.y);
    commit();
    breakMerge();
  }

  function deleteHere() {
    begin('del');
    clearAt(cursor.x, cursor.y);
    commit();
    breakMerge();
  }

  function normSel() {
    return {
      x0: Math.min(sel.ax, sel.bx), x1: Math.max(sel.ax, sel.bx),
      y0: Math.min(sel.ay, sel.by), y1: Math.max(sel.ay, sel.by),
    };
  }

  function selText() {
    const s = normSel();
    const lines = [];
    for (let y = s.y0; y <= s.y1; y++) {
      let line = '';
      for (let x = s.x0; x <= s.x1; x++) {
        const v = cellAt(x, y);
        if (v === CONT) { if (x === s.x0) line += ' '; continue; } // 左端で全角が切れたら空白で埋める
        line += v || ' ';
      }
      lines.push(line.replace(/ +$/, ''));
    }
    return lines.join('\n');
  }

  function clearSel() {
    const s = normSel();
    begin('del');
    for (let y = s.y0; y <= s.y1; y++) for (let x = s.x0; x <= s.x1; x++) clearAt(x, y);
    commit();
    breakMerge();
  }

  // ===== カーソル・表示位置 =====
  function normalizeCursor() {
    if (cellAt(cursor.x, cursor.y) === CONT) cursor.x--;
  }

  function placeCursor(x, y) {
    cursor.x = x; cursor.y = y;
    normalizeCursor();
    anchorX = cursor.x;
    breakMerge();
  }

  function ensureVisible() {
    const m = 2;
    const cols = W / cw, rows = H / ch;
    if (cursor.x < vx + m) vx = cursor.x - m;
    else if (cursor.x + 2 > vx + cols - m) vx = cursor.x + 2 - cols + m;
    if (cursor.y < vy + 1) vy = cursor.y - 1;
    else if (cursor.y + 1 > vy + rows - 2) vy = cursor.y + 1 - rows + 2;
  }

  function centerOn(x, y) {
    vx = x - W / cw / 2;
    vy = y - H / ch / 2;
  }

  function zoomAt(px, py, newZ) {
    const wx = vx + px / cw, wy = vy + py / ch;
    zoomF = clamp(newZ, MIN_FS, MAX_FS);
    const before = fontSize;
    updateMetrics();
    vx = wx - px / cw;
    vy = wy - py / ch;
    if (fontSize !== before) { prefs.fontSize = fontSize; savePrefsSoon(); }
    requestRender();
  }
  let prefsTimer = 0;
  function savePrefsSoon() { clearTimeout(prefsTimer); prefsTimer = setTimeout(savePrefs, 500); }

  function saveView() {
    try { localStorage.setItem(KEY_VIEW, JSON.stringify({ vx, vy, x: cursor.x, y: cursor.y, a: anchorX })); } catch (_) { }
  }
  let viewTimer = 0;
  function saveViewSoon() { clearTimeout(viewTimer); viewTimer = setTimeout(saveView, 800); }

  function cellFromScreen(px, py) {
    return { x: Math.floor(vx + px / cw), y: Math.floor(vy + py / ch) };
  }

  // ===== キーボード・IME =====
  function moveCursor(dx, dy, extend) {
    if (extend && !sel) sel = { ax: cursor.x, ay: cursor.y, bx: cursor.x, by: cursor.y };
    if (dx > 0) cursor.x += curWidth();
    else if (dx < 0) { cursor.x--; normalizeCursor(); }
    cursor.y += dy;
    if (dy) normalizeCursor();
    if (extend) { sel.bx = cursor.x; sel.by = cursor.y; }
    else sel = null;
    if (dx && !extend) anchorX = cursor.x; // 上下移動では Enter の戻り列を変えない
    breakMerge();
    ensureVisible();
  }

  ta.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod) {
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { undo(); e.preventDefault(); }
      else if (k === 'y' || (k === 'z' && e.shiftKey)) { redo(); e.preventDefault(); }
      else if (k === '=' || k === '+' || k === ';') { zoomAt(W / 2, H / 2, fontSize + 2); e.preventDefault(); }
      else if (k === '-') { zoomAt(W / 2, H / 2, fontSize - 2); e.preventDefault(); }
      else if (k === '0') { zoomAt(W / 2, H / 2, DEFAULT_FS); e.preventDefault(); }
      else if (k === 'a') e.preventDefault();
      // c / x / v は copy / cut / paste イベントで処理する
      return;
    }
    switch (e.key) {
      case 'ArrowLeft': moveCursor(-1, 0, e.shiftKey); break;
      case 'ArrowRight': moveCursor(1, 0, e.shiftKey); break;
      case 'ArrowUp': moveCursor(0, -1, e.shiftKey); break;
      case 'ArrowDown': moveCursor(0, 1, e.shiftKey); break;
      case 'Enter': cursor.y++; cursor.x = anchorX; normalizeCursor(); sel = null; breakMerge(); ensureVisible(); break;
      case 'Backspace': if (sel) { clearSel(); sel = null; } else backspace(); ensureVisible(); break;
      case 'Delete': if (sel) { clearSel(); sel = null; } else deleteHere(); break;
      case 'Tab': insertText('    ', 'type'); break;
      case 'Home': cursor.x = anchorX; normalizeCursor(); sel = null; ensureVisible(); break;
      case 'Escape': sel = null; if (!menu.hidden) closeMenu(); break;
      case 'PageUp': vy -= H / ch * 0.8; break;
      case 'PageDown': vy += H / ch * 0.8; break;
      default: return;
    }
    e.preventDefault();
    saveViewSoon();
    requestRender();
  });

  function flushInput() {
    const v = ta.value;
    ta.value = '';
    if (v) insertText(v, 'type');
  }
  ta.addEventListener('input', (e) => {
    if (e.isComposing || composing) return;
    flushInput();
  });
  ta.addEventListener('compositionstart', () => { composing = true; comp = ''; sel = null; requestRender(); });
  ta.addEventListener('compositionupdate', (e) => { comp = e.data || ''; requestRender(); });
  ta.addEventListener('compositionend', () => {
    composing = false;
    comp = '';
    flushInput();
    requestRender();
  });
  // スマホのキーボードは BS が keydown で来ないことがある
  ta.addEventListener('beforeinput', (e) => {
    if (composing || e.isComposing) return;
    if (e.inputType === 'deleteContentBackward' && ta.value === '') { e.preventDefault(); backspace(); requestRender(); }
    else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') {
      e.preventDefault(); cursor.y++; cursor.x = anchorX; normalizeCursor(); ensureVisible(); requestRender();
    }
  });

  ta.addEventListener('copy', (e) => {
    if (!sel) return;
    e.clipboardData.setData('text/plain', selText());
    e.preventDefault();
    toast('コピーしました');
  });
  ta.addEventListener('cut', (e) => {
    if (!sel) return;
    e.clipboardData.setData('text/plain', selText());
    e.preventDefault();
    clearSel();
    sel = null;
    requestRender();
  });
  ta.addEventListener('paste', (e) => {
    const t = e.clipboardData.getData('text/plain');
    e.preventDefault();
    if (!t) return;
    if (sel) { const s = normSel(); placeCursor(s.x0, s.y0); }
    insertText(t, 'paste');
    breakMerge();
  });

  ta.addEventListener('focus', () => { focused = true; requestRender(); });
  ta.addEventListener('blur', () => { focused = false; composing = false; comp = ''; requestRender(); });
  function focusInput() { ta.focus({ preventScroll: true }); }

  // ===== マウス・タッチ =====
  const pointers = new Map();
  let drag = null, pinch = null;

  canvas.addEventListener('pointerdown', (e) => {
    if (!menu.hidden) closeMenu();
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { canvas.setPointerCapture(e.pointerId); } catch (_) { }
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, z: zoomF, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
      drag = null;
      return;
    }
    if (pointers.size > 2) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const mode = e.shiftKey ? 'select' : 'pan';
    drag = { sx: e.clientX, sy: e.clientY, lx: e.clientX, ly: e.clientY, moved: false, mode };
    if (mode === 'select') {
      const c = cellFromScreen(e.clientX, e.clientY);
      if (sel && e.shiftKey && !e.altKey) { /* 既存の選択の起点から伸ばす */ sel.bx = c.x; sel.by = c.y; }
      else sel = { ax: c.x, ay: c.y, bx: c.x, by: c.y };
      requestRender();
    }
    e.preventDefault();
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      vx -= (cx - pinch.cx) / cw;
      vy -= (cy - pinch.cy) / ch;
      pinch.cx = cx; pinch.cy = cy;
      zoomAt(cx, cy, pinch.z * d / pinch.d);
      return;
    }
    if (!drag) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) {
      drag.moved = true;
      if (drag.mode === 'pan') canvas.classList.add('panning');
    }
    if (!drag.moved) return;
    if (drag.mode === 'pan') {
      vx -= (e.clientX - drag.lx) / cw;
      vy -= (e.clientY - drag.ly) / ch;
    } else {
      const c = cellFromScreen(e.clientX, e.clientY);
      sel.bx = c.x; sel.by = c.y;
    }
    drag.lx = e.clientX; drag.ly = e.clientY;
    requestRender();
  });

  function endPointer(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    canvas.classList.remove('panning');
    if (pinch) {
      if (pointers.size < 2) pinch = null;
      drag = null;
      saveViewSoon();
      return;
    }
    if (!drag) return;
    const d = drag;
    drag = null;
    if (e.type === 'pointerup' && !d.moved) {
      const c = cellFromScreen(e.clientX, e.clientY);
      if (d.mode === 'pan') { sel = null; placeCursor(c.x, c.y); }
      else if (sel && sel.ax === sel.bx && sel.ay === sel.by) { sel = null; placeCursor(c.x, c.y); }
    } else if (d.mode === 'select' && sel) {
      cursor.x = sel.bx; cursor.y = sel.by;
    }
    focusInput();
    saveViewSoon();
    requestRender();
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? H : 1;
    if (e.ctrlKey || e.metaKey) {
      zoomAt(e.clientX, e.clientY, zoomF * Math.exp(-e.deltaY * unit * 0.0025));
      return;
    }
    let dx = e.deltaX * unit, dy = e.deltaY * unit;
    if (e.shiftKey && !dx) { dx = dy; dy = 0; }
    vx += dx / cw;
    vy += dy / ch;
    saveViewSoon();
    requestRender();
  }, { passive: false });

  // キャンバス以外を触っていないときは常に入力欄にフォーカスを戻す
  document.addEventListener('keydown', (e) => {
    if (document.activeElement === document.body && menu.hidden && help.hidden && !e.ctrlKey && !e.metaKey && e.key.length === 1) focusInput();
  });

  // ===== メニュー =====
  function openMenu() { menu.hidden = false; updateMenuLabels(); }
  function closeMenu() { menu.hidden = true; focusInput(); }
  function updateMenuLabels() {
    menu.querySelector('[data-act=grid]').textContent = (showGrid ? '✓ ' : '　') + 'グリッド表示';
  }
  menuBtn.addEventListener('click', () => { if (menu.hidden) openMenu(); else closeMenu(); });

  menu.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act !== 'grid' && act !== 'zoomin' && act !== 'zoomout') menu.hidden = true;
    switch (act) {
      case 'goto': {
        const s = prompt('移動先の座標（x, y）', `${cursor.x}, ${cursor.y}`);
        const m = s && s.match(/(-?\d+)\D+(-?\d+)/);
        if (m) { placeCursor(+m[1], +m[2]); centerOn(cursor.x, cursor.y); }
        break;
      }
      case 'origin': placeCursor(0, 0); centerOn(0, 0); break;
      case 'link': {
        const url = `${location.origin}${location.pathname}${location.search}#${cursor.x},${cursor.y}`;
        navigator.clipboard.writeText(url).then(() => toast('リンクをコピーしました'), () => prompt('リンク', url));
        break;
      }
      case 'grid': showGrid = !showGrid; prefs.grid = showGrid; savePrefs(); updateMenuLabels(); break;
      case 'zoomin': zoomAt(W / 2, H / 2, fontSize + 2); break;
      case 'zoomout': zoomAt(W / 2, H / 2, fontSize - 2); break;
      case 'world': {
        const name = prompt('ワールド名（英数字・かな漢字。空欄で main）', WORLD === 'main' ? '' : WORLD);
        if (name !== null) {
          flushSave(); saveView();
          location.href = location.pathname + (name.trim() ? '?w=' + encodeURIComponent(name.trim()) : '');
        }
        break;
      }
      case 'export': exportWorld(); break;
      case 'import': fileInput.value = ''; fileInput.click(); break;
      case 'help': help.hidden = false; break;
      case 'home': flushSave(); saveView(); location.href = '/'; break;
    }
    if (menu.hidden && help.hidden) focusInput();
    requestRender();
  });
  help.querySelector('.close').addEventListener('click', () => { help.hidden = true; prefs.helped = true; savePrefs(); focusInput(); });

  // ===== 書き出し・読み込み =====
  function exportWorld() {
    flushSave();
    const out = { format: 'wp041-world', version: 1, world: WORLD, chunkW: CHUNK_W, chunkH: CHUNK_H, exported: new Date().toISOString(), chunks: {} };
    for (const [k, c] of chunks) {
      if (!c.n) continue;
      const obj = {};
      c.cells.forEach((v, i) => { if (v) obj[i] = v; });
      out.chunks[k] = obj;
    }
    const blob = new Blob([JSON.stringify(out)], { type: 'application/json' });
    const a = document.createElement('a');
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    a.href = URL.createObjectURL(blob);
    a.download = `world-${WORLD}-${stamp}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  fileInput.addEventListener('change', async () => {
    const f = fileInput.files[0];
    if (!f) return;
    let data;
    try { data = JSON.parse(await f.text()); } catch (_) { toast('JSON を読めませんでした', 4000); return; }
    if (!data || data.format !== 'wp041-world' || !data.chunks) { toast('world の書き出しファイルではありません', 4000); return; }
    const cwn = data.chunkW || CHUNK_W, chn = data.chunkH || CHUNK_H;
    if (!confirm(`「${data.world}」の内容をこのワールド（${WORLD}）に重ねて書き込みます。同じマスは上書きされます（Ctrl+Z で戻せます）。`)) return;
    begin('import');
    let count = 0;
    for (const k in data.chunks) {
      const [cx, cy] = k.split(',').map(Number);
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
      const obj = data.chunks[k];
      for (const i in obj) {
        const v = obj[i];
        if (typeof v !== 'string' || !v) continue;
        const idx = +i;
        const x = cx * cwn + (idx % cwn), y = cy * chn + Math.floor(idx / cwn);
        rawSet(x, y, v);
        count++;
      }
    }
    commit();
    breakMerge();
    toast(`${count} マス読み込みました`);
    requestRender();
    focusInput();
  });

  // ===== トースト =====
  let toastTimer = 0;
  function toast(msg, ms = 1600) {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
  }

  // ===== 起動 =====
  function jumpToHash() {
    const m = location.hash.match(/^#(-?\d+),(-?\d+)$/);
    if (!m) return false;
    placeCursor(+m[1], +m[2]);
    centerOn(cursor.x, cursor.y);
    requestRender();
    return true;
  }
  addEventListener('hashchange', jumpToHash);

  loadAll();
  resize();
  updateTheme();
  if (!jumpToHash()) {
    let v = null;
    try { v = JSON.parse(localStorage.getItem(KEY_VIEW)); } catch (_) { }
    if (v && Number.isFinite(v.vx)) {
      vx = v.vx; vy = v.vy; cursor.x = v.x | 0; cursor.y = v.y | 0; anchorX = Number.isFinite(v.a) ? v.a : cursor.x;
    } else {
      vx = -4; vy = -3;
    }
  }
  if (!prefs.helped) help.hidden = false;
  if (document.fonts) {
    document.fonts.load(`16px "${FONT_NAME}"`, 'あア亜Aa|/\\_￣').then(() => {
      updateBaseline(); measureCache.clear(); requestRender();
    }).catch(() => { });
  }
  updateBaseline();
  focusInput();
  requestRender();
})();
