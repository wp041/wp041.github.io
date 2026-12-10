// world — みんなで書ける無限テキストキャンバス（Your World of Text 風、日本語・AA対応）
// 1マス = 半角1文字。全角（Shift_JIS の2バイト文字や CJK）は2マスを使う（MS ゴシックと同じ字幅の決まり）
// 内容は自宅サーバー（_server/server.py）に WebSocket で保存・同期する。書き込みはすべて履歴に残り、年表で再生できる
(() => {
  'use strict';

  // ===== 設定 =====
  const CHUNK_W = 32;
  const CHUNK_H = 16;
  const CONT = '\u0001'; // 全角文字の右半分のマスに入れる印
  const FONT_NAME = 'BIZ UDGothic';
  // 絵文字は BIZ UDゴシックにないので、単色の Noto Emoji で描く（カラー絵文字にせず、文字と同じ青で塗る）
  const EMOJI_FONT = 'Noto Emoji';
  const FONT_FAMILY = `"${FONT_NAME}", "${EMOJI_FONT}", "MS Gothic", "ＭＳ ゴシック", "Osaka-Mono", monospace`;
  const MIN_FS = 6;
  const MAX_FS = 72;
  const DEFAULT_FS = 16;
  // 公開サイト（https）は Cloudflare Tunnel 経由で本番へ。
  // 手元・LAN で開いたページ（localhost・127.0.0.1・192.168.x.x。手元のテストや LAN の試し用ページ）は、試し用サーバー（:8096）へ。
  // テストや実機確認で本番に書き込まないため。それ以外（公開しているサイト。http で開かれても）は本番へ
  const LOCAL_PAGE = /^(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|\[::1\])$/.test(location.hostname);
  const WS_URL = new URLSearchParams(location.search).get('server') ||
    (LOCAL_PAGE ? 'ws://192.168.10.14:8096/' : 'wss://world.okiko.cc/');
  const KEY_VIEW = 'tw:board:view';
  const KEY_PREFS = 'tw:prefs';
  const KEY_PROT = 'tw:board:protected';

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

  // 絵文字は全角（2マス）。©®™ など昔からの記号（U+2190 より前）は半角のまま
  const EMOJI_RE = /\p{Extended_Pictographic}/u;
  function isEmoji(cp) { return cp >= 0x2190 && EMOJI_RE.test(String.fromCodePoint(cp)); }

  const widthCache = new Map();
  function gWidth(g) {
    let w = widthCache.get(g);
    if (w) return w;
    const cp = g.codePointAt(0);
    if (cp >= 0xFF61 && cp <= 0xFF9F) w = 1; // 半角カナ
    else if (jisWide.has(String.fromCodePoint(cp)) || isWideRange(cp) || g.includes('\uFE0F') || g.includes('\u20E3') || isEmoji(cp)) w = 2;
    else w = 1;
    widthCache.set(g, w);
    return w;
  }

  // 結合文字・異体字セレクタ・ZWJ は前の文字にくっつける（半角カナの濁点は独立した1マス）
  const MARK_RE = /\p{M}/u;
  // 国旗は地域指示記号（🇦〜🇿）2つで1文字
  function isRegional(cp) { return cp >= 0x1F1E6 && cp <= 0x1F1FF; }
  function splitGraphemes(str) {
    const out = [];
    let prevZWJ = false, riOpen = false; // riOpen: 直前が、まだ対になっていない地域指示記号
    for (const ch of str) {
      const cp = ch.codePointAt(0);
      const ri = isRegional(cp);
      const attach = out.length > 0 && (prevZWJ || cp === 0x200D || (cp >= 0xFE00 && cp <= 0xFE0F) ||
        (cp >= 0x1F3FB && cp <= 0x1F3FF) || (cp >= 0xE0020 && cp <= 0xE007F) || (ri && riOpen) ||
        (MARK_RE.test(ch) && cp !== 0xFF9E && cp !== 0xFF9F));
      if (attach) out[out.length - 1] += ch;
      else out.push(ch);
      prevZWJ = cp === 0x200D;
      riOpen = ri && !riOpen;
    }
    return out;
  }

  // ===== マス目のデータ =====
  // Map<"cx,cy", { cells: string[], n }>。いまの状態（chunks）と年表の再生用（tl.chunks）で同じ形を使う
  function newChunk() { return { cells: new Array(CHUNK_W * CHUNK_H).fill(''), n: 0 }; }

  function getIn(map, x, y) {
    const cx = Math.floor(x / CHUNK_W), cy = Math.floor(y / CHUNK_H);
    const c = map.get(cx + ',' + cy);
    return c ? c.cells[(y - cy * CHUNK_H) * CHUNK_W + (x - cx * CHUNK_W)] : '';
  }

  // 戻り値: 変わる前の値（変わらなければ null）
  function setIn(map, x, y, v) {
    const cx = Math.floor(x / CHUNK_W), cy = Math.floor(y / CHUNK_H);
    const k = cx + ',' + cy;
    let c = map.get(k);
    if (!c) {
      if (v === '') return null;
      c = newChunk();
      map.set(k, c);
    }
    const i = (y - cy * CHUNK_H) * CHUNK_W + (x - cx * CHUNK_W);
    const old = c.cells[i];
    if (old === v) return null;
    c.cells[i] = v;
    c.n += (v !== '') - (old !== '');
    return old;
  }

  const chunks = new Map();
  // 保護された範囲（説明文など）。サーバーが決めて送ってくる。だれも書き換えられない
  let protChunks = new Map();
  let protAreas = []; // [{ x, y, w, h, lines }]
  function isProtected(x, y) {
    for (const a of protAreas) {
      const p = a.pad || 0;
      if (x >= a.x - p && x < a.x + a.w + p && y >= a.y - p && y < a.y + a.h + p) return true;
    }
    return false;
  }
  function protBottom() { return protAreas.reduce((m, a) => (a.x <= 0 && a.x + a.w > 0 ? Math.max(m, a.y + a.h + (a.pad || 0) + 1) : m), 0); }
  function setProtected(areas) {
    protAreas = Array.isArray(areas) ? areas : [];
    protChunks = new Map();
    for (const a of protAreas) {
      a.lines.forEach((line, i) => {
        let x = a.x;
        for (const g of splitGraphemes(line)) {
          const w = gWidth(g);
          if (g !== ' ') { setIn(protChunks, x, a.y + i, g); if (w === 2) setIn(protChunks, x + 1, a.y + i, CONT); }
          x += w;
        }
      });
    }
    try { localStorage.setItem(KEY_PROT, JSON.stringify(protAreas)); } catch (_) { }
    if (isProtected(cursor.x, cursor.y)) placeCursor(0, protBottom()); // 説明文の上にカーソルがあったら下へ
    requestRender();
  }
  function cellAt(x, y) { return getIn(protChunks, x, y) || getIn(chunks, x, y); }

  let tx = null; // 記録中の取り消し単位
  // 自分の書き込み: 画面に反映してサーバーに送る
  let protWarnAt = -Infinity; // 最後に知らせた時刻（ページを開いてすぐでも知らせる）
  function rawSet(x, y, v) {
    if (isProtected(x, y)) {
      // 説明文の上には書けない。打っても何も起きないと戸惑うので知らせる（3秒に1回まで）
      const now = performance.now();
      if (now - protWarnAt > 3000) { protWarnAt = now; toast('ここ（説明文の上）には書けません', 2000); }
      return;
    }
    const old = setIn(chunks, x, y, v);
    if (old === null) return;
    if (tx) tx.changes.push([x, y, old, v]);
    net.queue(x, y, v);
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

  // ===== 通信 =====
  // 書き込みは、サーバーの制限（1人あたり一度に BUCKET_SIZE マス、毎秒 BUCKET_RATE マス回復）を超えないよう、少しずつ送る。
  // 送った書き込みには番号（id）を付け、サーバーから「保存した（ok）」が届くまで手元に残す。
  // 途中で切られた（slow）分や、接続が切れて返事が来なかった分は、送り直す。
  // まだ保存されていない書き込みは localStorage にも残し、ページを閉じても、次に開いたときに送る
  const BUCKET_SIZE = 6000, BUCKET_RATE = 400; // server.py と同じ
  const KEY_OUT = 'tw:board:outbox:'; // ＋ページごとの印。まだ保存されていない書き込み
  const OUT_MAX = 50000; // 端末に残しておく上限（マス）
  const net = (() => {
    let ws = null;
    let online = false;
    let people = 0;
    let retry = 0;
    let outbox = []; // 送る前の書き込み [x, y, v, n]（古い順。n は書いた順の番号）
    const inflight = new Map(); // 送ったが、まだ「保存した」が届いていない書き込み。id -> [[x, y, v, n], ...]
    const pend = new Map(); // まだ保存されていないマス。"x,y" -> そのマスにいちばん新しく書いたときの n
    let pendSince = 0; // まだ保存されていない書き込みが、いつからあるか
    let seq = 0, msgId = 0;
    let tokens = BUCKET_SIZE, tokensAt = 0; // サーバーの制限の残り（手元での見積もり）
    let sendTimer = 0, sendDue = 0;
    const loaded = new Set(); // 中身を受け取ったチャンク
    const requested = new Set(); // 問い合わせ中のチャンク
    let histCb = null;

    function connect() {
      try { ws = new WebSocket(WS_URL); } catch (_) { scheduleReconnect(); return; }
      ws.onopen = () => {
        online = true;
        retry = 0;
        requested.clear();
        loaded.clear(); // つながり直したら見えている所を取り直す
        tokens = BUCKET_SIZE;
        tokensAt = performance.now();
        flush();
        requestRender();
      };
      ws.onclose = () => {
        online = false;
        ws = null;
        // 「保存した」が届いていない書き込みは、つながり直したら送り直す（送る前の書き込みより古いので、前へ）
        if (inflight.size) { outbox = [...inflight.values()].flat().concat(outbox); inflight.clear(); }
        if (histCb) { histCb(null); histCb = null; }
        scheduleReconnect();
        requestRender();
      };
      ws.onerror = () => { };
      ws.onmessage = (ev) => {
        let m;
        try { m = JSON.parse(ev.data); } catch (_) { return; }
        if (m.t === 'c') {
          const got = new Set();
          for (const k in m.c) {
            const c = newChunk();
            for (const [i, v] of m.c[k]) { if (i >= 0 && i < c.cells.length && v) { c.cells[i] = v; c.n++; } }
            chunks.set(k, c);
            requested.delete(k);
            loaded.add(k);
            got.add(k);
          }
          if (pend.size) overlay(got);
          requestRender();
        } else if (m.t === 'w') {
          // ほかの人の書き込み。自分がまだ保存されていない書き込みをしたマスは、あとで自分のが保存されるので上書きしない
          for (const [x, y, v] of m.e) if (!pend.has(x + ',' + y)) setIn(chunks, x, y, v);
          if (tl) tl.addLive(m.ts, m.e);
          requestRender();
        } else if (m.t === 'p') {
          setProtected(m.areas);
        } else if (m.t === 'n') {
          people = m.n;
          requestRender();
        } else if (m.t === 'h') {
          if (histCb) histCb(m);
        } else if (m.t === 'ok') {
          settle(m.id, Infinity);
        } else if (m.t === 'slow') {
          if (typeof m.id === 'number') settle(m.id, m.keep);
          else toast('書き込みが速すぎるので、一部が保存されませんでした', 4000); // 古いサーバー
        }
      };
    }

    function scheduleReconnect() {
      const ms = Math.min(15000, 500 * 2 ** retry++);
      setTimeout(connect, ms);
    }

    function send(obj) {
      if (ws && ws.readyState === 1) { ws.send(JSON.stringify(obj)); return true; }
      return false;
    }

    // 送るのを ms 後に。すでにもっと早く送る予定なら、そのまま
    function schedule(ms) {
      const due = performance.now() + ms;
      if (sendTimer && sendDue <= due) return;
      clearTimeout(sendTimer);
      sendDue = due;
      sendTimer = setTimeout(flush, ms);
    }

    function queue(x, y, v) {
      const n = ++seq;
      outbox.push([x, y, v, n]);
      if (!pend.size) pendSince = performance.now();
      pend.set(x + ',' + y, n);
      schedule(40);
      saveSoon();
    }

    function flush() {
      clearTimeout(sendTimer);
      sendTimer = 0;
      if (!online || !outbox.length) return;
      const now = performance.now();
      tokens = Math.min(BUCKET_SIZE, tokens + (now - tokensAt) * BUCKET_RATE / 1000);
      tokensAt = now;
      // 同じマスへの書き込みは最後のものだけ送る
      const last = new Map();
      for (const e of outbox) last.set(e[0] + ',' + e[1], e);
      const list = [...last.values()];
      let sent = 0;
      while (sent < list.length && tokens >= 1) {
        const part = list.slice(sent, sent + Math.min(3000, Math.floor(tokens)));
        const id = ++msgId;
        if (!send({ t: 'w', id, e: part.map((e) => [e[0], e[1], e[2]]) })) break;
        inflight.set(id, part);
        tokens -= part.length;
        sent += part.length;
      }
      outbox = list.slice(sent);
      // 残りは、制限が回復してから
      if (outbox.length) schedule(clamp((Math.min(outbox.length, BUCKET_RATE) - tokens) / BUCKET_RATE * 1000, 100, 1000));
      saveSoon();
      requestRender();
    }

    // id の書き込みのうち、先頭から keep 個はサーバーが保存した。残りは送り直す
    function settle(id, keep) {
      const part = inflight.get(id);
      if (!part) return;
      inflight.delete(id);
      const n = Math.min(keep, part.length);
      for (let i = 0; i < n; i++) {
        const e = part[i], k = e[0] + ',' + e[1];
        if (pend.get(k) === e[3]) pend.delete(k);
      }
      if (n < part.length) {
        // そのあとで同じマスに書き直したものは、そちらが新しいので送り直さない
        const rest = part.slice(n).filter((e) => pend.get(e[0] + ',' + e[1]) === e[3]);
        outbox = rest.concat(outbox);
        tokens = 0; // サーバーの制限の残りは、見積もりより少なかった（同じ回線のほかのタブなど）。回復を待つ
        tokensAt = performance.now();
        schedule(1000);
      }
      saveSoon();
      requestRender();
    }

    // まだ保存されていない自分の書き込みを、届いたチャンクの中身の上に書き直す（古い順に。最後に書いたものが残る）
    function overlay(keys) {
      const put = (e) => { if (keys.has(Math.floor(e[0] / CHUNK_W) + ',' + Math.floor(e[1] / CHUNK_H))) setIn(chunks, e[0], e[1], e[2]); };
      for (const part of inflight.values()) part.forEach(put);
      outbox.forEach(put);
    }

    // ===== まだ保存されていない書き込みを、端末（localStorage）に残す =====
    // ページごとに別のキーにする（同時に開いているほかのタブの分を消さないため）
    const TAB = Math.random().toString(36).slice(2, 10);
    let saveTimer = 0, saveWarned = false;
    function saveSoon() { if (!saveTimer) saveTimer = setTimeout(save, 400); }
    function save() {
      clearTimeout(saveTimer);
      saveTimer = 0;
      try {
        if (!pend.size) { localStorage.removeItem(KEY_OUT + TAB); return; }
        const last = new Map();
        for (const part of inflight.values()) for (const e of part) last.set(e[0] + ',' + e[1], e);
        for (const e of outbox) last.set(e[0] + ',' + e[1], e);
        const list = [...last.values()].filter((e) => pend.get(e[0] + ',' + e[1]) === e[3]).slice(-OUT_MAX);
        localStorage.setItem(KEY_OUT + TAB, JSON.stringify({ t: Date.now(), e: list.map((e) => [e[0], e[1], e[2]]) }));
      } catch (_) {
        if (!saveWarned) { saveWarned = true; toast('まだ送れていない書き込みを、この端末に残せませんでした', 4000); }
      }
    }
    // 前に開いたときに送れなかった書き込みを引き継ぐ。引き継ぐのは、同じタブの前のページ（再読み込み）の分と、
    // しばらく更新されていない（閉じたタブの）分。ほかのタブで開いている分は、そのタブに任せる
    function restore() {
      let prev = null;
      try { prev = sessionStorage.getItem('tw:tab'); sessionStorage.setItem('tw:tab', TAB); } catch (_) { }
      let n = 0;
      try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const key = localStorage.key(i);
          if (!key || !key.startsWith(KEY_OUT)) continue;
          let d = null;
          try { d = JSON.parse(localStorage.getItem(key)); } catch (_) { }
          if (key !== KEY_OUT + prev && d && Date.now() - d.t < 120000) continue;
          localStorage.removeItem(key);
          if (d && Array.isArray(d.e)) {
            for (const e of d.e) {
              if (Array.isArray(e) && e.length === 3 && Number.isInteger(e[0]) && Number.isInteger(e[1]) && typeof e[2] === 'string') { queue(e[0], e[1], e[2]); n++; }
            }
          }
        }
      } catch (_) { }
      if (n) save();
      return n;
    }
    setInterval(() => { if (pend.size) save(); }, 30000); // 開いている間は、ほかのタブに引き継がれないよう時刻を新しくしておく
    addEventListener('pagehide', () => { flush(); save(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) save(); });

    // 見えている範囲（＋周り1チャンク）を問い合わせる
    function want(cx0, cy0, cx1, cy1) {
      if (!online) return;
      const need = [];
      for (let cy = cy0 - 1; cy <= cy1 + 1; cy++) {
        for (let cx = cx0 - 1; cx <= cx1 + 1; cx++) {
          const k = cx + ',' + cy;
          if (!loaded.has(k) && !requested.has(k)) { requested.add(k); need.push(k); }
        }
      }
      for (let i = 0; i < need.length; i += 200) send({ t: 'get', c: need.slice(i, i + 200) });
      // 遠くに行ったチャンクは捨てる（メモリ節約）
      if (loaded.size > 4000) {
        for (const k of loaded) {
          const [cx, cy] = k.split(',').map(Number);
          if (cx < cx0 - 8 || cx > cx1 + 8 || cy < cy0 - 8 || cy > cy1 + 8) { loaded.delete(k); chunks.delete(k); }
        }
      }
    }

    // 履歴を取ってくる。rect [x0, y0, x1, y1] を渡すと、その範囲だけ
    function history(onPage, rect) {
      return new Promise((resolve, reject) => {
        const all = [];
        const ask = (after) => send(rect ? { t: 'h', after, r: rect } : { t: 'h', after });
        histCb = (m) => {
          if (!m) { reject(new Error('切断されました')); return; }
          for (const e of m.e) all.push(e);
          onPage(all.length);
          if (m.more && m.e.length) ask(m.e[m.e.length - 1][0]);
          else { histCb = null; resolve(all); }
        };
        if (!ask(0)) { histCb = null; reject(new Error('サーバーにつながっていません')); }
      });
    }

    return {
      connect, queue, flush, want, history, restore,
      get online() { return online; },
      get people() { return people; },
      get pending() { return pend.size; }, // まだ保存されていないマスの数
      get pendingFor() { return pend.size ? performance.now() - pendSince : 0; }, // それがいつからあるか（ms）
      isLoaded: (k) => loaded.has(k),
    };
  })();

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

  let vx = 0, vy = 0; // 画面左上のマス座標（小数）
  const cursor = { x: 0, y: 0 };
  let anchorX = 0; // Enter で戻る列
  let sel = null; // { ax, ay, bx, by }
  let comp = ''; // IME 変換中の文字列
  let composing = false;
  let focused = false;
  let tl = null; // 年表モードのときの状態

  // 指で使う端末（スマホ・タブレット）か。キーボードを勝手に開かない、貼り付け・取り消しのボタンを出す、などに使う
  const TOUCH_UI = matchMedia('(pointer: coarse)').matches;
  let lastPointer = TOUCH_UI ? 'touch' : 'mouse'; // 直前に触ったのが指（ペン）かマウスか
  // Android は、何も入っていない入力欄で Backspace を押しても知らせが来ないことがある。見えない印を1文字入れておき、消えたら Backspace とみなす
  const SENTINEL = /Android/i.test(navigator.userAgent) ? '\u200B' : '';

  function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }

  // ===== DOM =====
  const canvas = document.getElementById('tw-canvas');
  const ctx = canvas.getContext('2d');
  const ta = document.getElementById('tw-input');
  const hud = document.getElementById('tw-hud');
  const menuCheck = document.getElementById('menu-btn-check');
  const menu = document.getElementById('tw-menu');
  const toastEl = document.getElementById('tw-toast');
  const tlBar = document.getElementById('tw-timeline');
  const tlRange = document.getElementById('tw-tl-range');
  const tlPlay = document.getElementById('tw-tl-play');
  const tlDate = document.getElementById('tw-tl-date');
  const selBar = document.getElementById('tw-selbar');
  const pasteBox = document.getElementById('tw-pastebox');
  const pasteInput = document.getElementById('tw-pastebox-input');
  const undoBtn = document.querySelector('[data-act=undo]');
  const redoBtn = document.querySelector('[data-act=redo]');
  let W = 0, H = 0, dpr = 1;

  function resize() {
    dpr = window.devicePixelRatio || 1;
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    requestRender();
  }
  addEventListener('resize', () => { resize(); updateKeyboard(); });
  // 画面の細かさ（devicePixelRatio）が変わったら描き直す（ウィンドウを細かさの違うモニターへ動かしたときなど。大きさは同じなので resize は来ない）
  (function watchDpr() {
    const mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    if (mq.addEventListener) mq.addEventListener('change', () => { resize(); watchDpr(); }, { once: true });
  })();

  // 年表のバー・選択のボタン・貼り付けの欄を、左下のクレジットのすぐ上に出す（クレジットの高さは画面の幅で変わる）。
  // スマホのキーボードが開いているときは、キーボードのすぐ上に出す
  const creditEl = document.querySelector('.credit');
  function placeBars() {
    const r = creditEl.getBoundingClientRect();
    const vv = window.visualViewport;
    const visibleBottom = vv ? vv.offsetTop + vv.height : innerHeight;
    const top = Math.min(r.height ? r.top : innerHeight, visibleBottom);
    document.documentElement.style.setProperty('--above-credit', Math.max(8, Math.round(innerHeight - top + 8)) + 'px');
  }
  // フォントが届いて折り返しが変わったときも置き直す
  if (window.ResizeObserver) new ResizeObserver(placeBars).observe(creditEl);

  // サイト（_sass/main.scss）と同じ: 紙色の地に青一色
  const BLUE = '#0500ff';
  const theme = {
    bg: '#fbfbf6', fg: BLUE, cursor: BLUE, cursorLine: BLUE,
    sel: 'rgba(5,0,255,.10)', comp: 'rgba(5,0,255,.06)', axis: 'rgba(5,0,255,.18)', loading: 'rgba(5,0,255,.025)',
  };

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
    Promise.all([FONT_NAME, EMOJI_FONT].map((f) => document.fonts.load(`16px "${f}"`, text).catch(() => []))).then((r) => {
      if (r.some((faces) => faces.length)) { measureCache.clear(); requestRender(); }
    });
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
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, W, H);

    const src = tl ? tl.chunks : chunks;
    const x0 = Math.floor(vx), y0 = Math.floor(vy);
    const cols = Math.ceil(W / cw) + 2, rows = Math.ceil(H / ch) + 2;
    const [ox, oy] = viewPx();
    const sx = (x) => x * cw - ox;
    const sy = (y) => y * ch - oy;
    const xa = x0 - 1, xb = x0 + cols, ya = y0, yb = y0 + rows;
    const cx0 = Math.floor(xa / CHUNK_W), cx1 = Math.floor(xb / CHUNK_W);
    const cy0 = Math.floor(ya / CHUNK_H), cy1 = Math.floor(yb / CHUNK_H);
    if (!tl) net.want(cx0, cy0, cx1, cy1);
    else checkTimelineRange();

    // まだ届いていないチャンクはうっすら塗る（年表では、履歴を読み込んでいない所）
    ctx.fillStyle = theme.loading;
    for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) {
      const ready = tl ? inRect(tl.rect, cx * CHUNK_W, cy * CHUNK_H) : net.isLoaded(cx + ',' + cy);
      if (!ready) ctx.fillRect(sx(cx * CHUNK_W), sy(cy * CHUNK_H), CHUNK_W * cw, CHUNK_H * ch);
    }

    // 原点の目印
    ctx.fillStyle = theme.axis;
    ctx.fillRect(Math.round(sx(0)) - 1, Math.round(sy(0)), 1, ch);

    // 選択範囲
    if (sel && !tl) {
      const s = normSel();
      ctx.fillStyle = theme.sel;
      ctx.fillRect(sx(s.x0), sy(s.y0), (s.x1 - s.x0 + 1) * cw, (s.y1 - s.y0 + 1) * ch);
    }

    // カーソル
    if (!comp && !tl) {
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
    for (const map of [src, protChunks]) for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const c = map.get(cx + ',' + cy);
        if (!c || c.n === 0) continue;
        const bx = cx * CHUNK_W, by = cy * CHUNK_H;
        const ly0 = Math.max(0, ya - by), ly1 = Math.min(CHUNK_H - 1, yb - by);
        const lx0 = Math.max(0, xa - bx), lx1 = Math.min(CHUNK_W - 1, xb - bx);
        for (let ly = ly0; ly <= ly1; ly++) {
          const py = sy(by + ly) + baseOff;
          for (let lx = lx0; lx <= lx1; lx++) {
            const v = c.cells[ly * CHUNK_W + lx];
            if (!v || v === CONT) continue;
            if (map !== protChunks && protAreas.length && isProtected(bx + lx, by + ly)) continue;
            drawGlyph(v, sx(bx + lx), py);
          }
        }
      }
    }

    // カーソル位置の文字は、青く塗ったカーソルの上に地の色で描き直す（反転表示）
    if (!comp && !tl && focused) {
      const v = cellAt(cursor.x, cursor.y);
      if (v && v !== CONT) { ctx.fillStyle = theme.bg; drawGlyph(v, sx(cursor.x), sy(cursor.y) + baseOff); }
    }

    // 保護されたマス（書き換えできない所）は枠線で囲む
    ctx.strokeStyle = theme.fg;
    ctx.lineWidth = 1;
    for (const a of protAreas) {
      const h = (a.pad || 0) / 2; // 周りの保護マスの真ん中に線を引く（書けるマスにはかからない）
      const x0 = Math.round(sx(a.x - h)) + 0.5, y0 = Math.round(sy(a.y - h)) + 0.5;
      const x1 = Math.round(sx(a.x + a.w + h)) - 0.5, y1 = Math.round(sy(a.y + a.h + h)) - 0.5;
      ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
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
    selBar.hidden = !(sel && !tl && lastPointer !== 'mouse'); // 指で選んだときだけ、コピーなどのボタンを出す
    undoBtn.classList.toggle('off', !undoStack.length);
    redoBtn.classList.toggle('off', !redoStack.length);
  }

  function drawGlyph(g, x, baseline) {
    const cp = g.codePointAt(0);
    // 絵文字・国旗・キーキャップ（1️⃣ = 1 + U+FE0F + U+20E3）
    if ((isEmoji(cp) && !jisWide.has(String.fromCodePoint(cp))) || isRegional(cp) || g.includes('\u20E3')) {
      // 単色の Noto Emoji で青く描く。U+FE0F（絵文字として表示する印）と肌の色（U+1F3FB〜1F3FF）があると、
      // ブラウザがカラー絵文字にするので、描くときだけ外す（単色では肌の色は出せない）
      g = g.replace(/[\uFE0F\u{1F3FB}-\u{1F3FF}]/gu, '');
      const f = ctx.font;
      ctx.font = `${fontSize}px "${EMOJI_FONT}", ${FONT_FAMILY}`;
      requestGlyph(g);
      const w = gWidth(g) * cw, m = ctx.measureText(g).width;
      ctx.fillText(g, x + Math.max(0, (w - m) / 2), baseline, w);
      ctx.font = f;
      return;
    }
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
    const [ox, oy] = viewPx();
    const x = cursor.x * cw - ox, y = cursor.y * ch - oy;
    // 指で使う端末は、入力欄を画面の上のほうに置く（下にあると、iPhone がキーボードの上に見せようとして画面ごと動かすため）
    const maxY = TOUCH_UI ? Math.max(0, H * 0.3) : H - ch;
    ta.style.transform = `translate(${Math.round(clamp(x, 0, W - 4))}px, ${Math.round(clamp(y, 0, maxY))}px)`;
    ta.style.height = ch + 'px';
  }

  let hudText = '';
  function updateHud() {
    let t = `${cursor.x}, ${cursor.y}`;
    if (sel && !tl) { const s = normSel(); t += `  選択 ${s.x1 - s.x0 + 1}×${s.y1 - s.y0 + 1}`; }
    t += net.online ? `  ·  ● ${net.people}人` : '  ·  ○ 接続中…';
    // まだ保存されていない書き込み。つながっていなければすぐ、つながっていれば長引いたとき（大きな貼り付け）だけ出す
    const p = net.pending;
    if (p && !net.online) t += `  ·  未送信 ${p.toLocaleString()} マス`;
    else if (p && net.pendingFor > 1500) t += `  ·  送信中 ${p.toLocaleString()} マス`;
    if (t !== hudText) { hud.textContent = t; hudText = t; }
  }

  // ===== 取り消し（自分の書き込みだけ。戻した結果もふつうの書き込みとして送られる） =====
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
    if (tl) return;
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

  // 画面のうち、いま見えている範囲（スマホでキーボードが開いていると、その上だけ）
  function visibleRect() {
    const vv = window.visualViewport;
    if (!vv) return { top: 0, h: H };
    const top = clamp(vv.offsetTop, 0, H);
    return { top, h: clamp(vv.height, ch * 3, H - top) };
  }

  function ensureVisible() {
    const m = 2;
    const cols = W / cw;
    const r = visibleRect();
    const top = r.top / ch, rows = r.h / ch;
    if (cursor.x < vx + m) vx = cursor.x - m;
    else if (cursor.x + 2 > vx + cols - m) vx = cursor.x + 2 - cols + m;
    if (cursor.y < vy + top + 1) vy = cursor.y - 1 - top;
    else if (cursor.y + 1 > vy + top + rows - 2) vy = cursor.y + 1 - rows + 2 - top;
  }

  // スマホのキーボードが開いているか。開いている間は、クレジットとロゴを隠し、「キーボードを閉じる」を出す
  // iPhone は visualViewport の高さが、Android は画面（innerHeight）そのものが縮む。入力していないときの高さと比べる
  let fullH = 0, lastW = 0, kbOpen = false;
  function updateKeyboard() {
    const vv = window.visualViewport;
    const h = vv ? vv.height : innerHeight;
    if (innerWidth !== lastW) { lastW = innerWidth; fullH = 0; } // 向きが変わったら測り直す
    if (!focused || !fullH) fullH = Math.max(innerHeight, h);
    const open = TOUCH_UI && focused && h < fullH - 120;
    if (open !== kbOpen) { kbOpen = open; document.body.classList.toggle('kb-open', open); }
    if (open) ensureVisible();
    placeBars();
    requestRender();
  }
  if (window.visualViewport) {
    visualViewport.addEventListener('resize', updateKeyboard);
    visualViewport.addEventListener('scroll', updateKeyboard);
  }

  // はじめの場所: 説明文が左上に見える位置。狭い画面（スマホ）では右上の操作の文字と重ならないよう、その下から
  function goHome() {
    vx = -3;
    vy = -3;
    if (W < 700) {
      const side = document.getElementById('tw-side').getBoundingClientRect();
      vy = -Math.ceil((side.bottom + 8) / ch) - 1;
    }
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
  addEventListener('pagehide', saveView);

  // 表示位置（画面の左上に来る盤面の位置 vx, vy）を px にしたもの。画面の点（デバイスピクセル）の境目にそろえる
  // （ドラッグが中途半端な位置で止まっても、文字がぼやけないように）。描くのも、触った位置からマスを求めるのも、これを使う
  function viewPx() { return [Math.round(vx * cw * dpr) / dpr, Math.round(vy * ch * dpr) / dpr]; }
  function cellFromScreen(px, py) {
    const [ox, oy] = viewPx();
    return { x: Math.floor((px + ox) / cw), y: Math.floor((py + oy) / ch) };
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
    if (tl) {
      if (e.key === 'Escape') closeTimeline();
      else if (e.key === ' ') tl.toggle();
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        tl.seek(tl.idx + (e.key === 'ArrowLeft' ? -1 : 1) * Math.max(1, Math.round(tl.edits.length / 200)));
      } else if (!mod) return;
      e.preventDefault();
      return;
    }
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
      case 'Escape': sel = null; if (menuCheck.checked) closeMenu(); break;
      case 'PageUp': vy -= H / ch * 0.8; break;
      case 'PageDown': vy += H / ch * 0.8; break;
      default: return;
    }
    e.preventDefault();
    saveViewSoon();
    requestRender();
  });

  function resetInput() {
    ta.value = SENTINEL;
    if (SENTINEL && document.activeElement === ta) ta.setSelectionRange(SENTINEL.length, SENTINEL.length);
  }
  function flushInput() {
    const raw = ta.value;
    // Android: 入れておいた印が消えた = Backspace が押された
    if (SENTINEL && raw === '') {
      resetInput();
      if (!tl) { if (sel) { clearSel(); sel = null; } else backspace(); ensureVisible(); requestRender(); }
      return;
    }
    const v = SENTINEL ? raw.split(SENTINEL).join('') : raw;
    resetInput();
    if (v) insertText(v, 'type');
  }
  ta.addEventListener('input', (e) => {
    if (e.isComposing || composing) return;
    flushInput();
  });
  ta.addEventListener('compositionstart', () => { composing = true; comp = ''; sel = null; requestRender(); });
  ta.addEventListener('compositionupdate', (e) => { comp = tl ? '' : (e.data || ''); requestRender(); });
  ta.addEventListener('compositionend', () => {
    composing = false;
    comp = '';
    flushInput();
    requestRender();
  });
  // スマホのキーボードは BS が keydown で来ないことがある
  ta.addEventListener('beforeinput', (e) => {
    if (composing || e.isComposing || tl) return;
    if (e.inputType === 'deleteContentBackward' && ta.value === '') { e.preventDefault(); backspace(); requestRender(); }
    else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') {
      e.preventDefault(); cursor.y++; cursor.x = anchorX; normalizeCursor(); ensureVisible(); requestRender();
    }
  });

  ta.addEventListener('copy', (e) => {
    if (!sel || tl) return;
    e.clipboardData.setData('text/plain', selText());
    e.preventDefault();
    toast('コピーしました');
  });
  ta.addEventListener('cut', (e) => {
    if (!sel || tl) return;
    e.clipboardData.setData('text/plain', selText());
    e.preventDefault();
    clearSel();
    sel = null;
    requestRender();
  });
  ta.addEventListener('paste', (e) => {
    const t = e.clipboardData.getData('text/plain');
    e.preventDefault();
    if (!t || tl) return;
    if (sel) { const s = normSel(); placeCursor(s.x0, s.y0); }
    insertText(t, 'paste');
    breakMerge();
  });

  ta.addEventListener('focus', () => { focused = true; resetInput(); updateKeyboard(); requestRender(); });
  ta.addEventListener('blur', () => { focused = false; composing = false; comp = ''; updateKeyboard(); requestRender(); });
  function focusInput() { ta.focus({ preventScroll: true }); }
  // ボタンやメニューを使ったあとに入力欄へ戻す。指で使ったときは戻さない（キーボードが勝手に開いてしまうので）
  function refocus() { if (lastPointer === 'mouse') focusInput(); }
  document.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType === 'mouse' ? 'mouse' : 'touch'; }, true);

  // ===== マウス・タッチ =====
  const pointers = new Map();
  let drag = null, pinch = null;

  let pressTimer = 0; // 長押しで範囲選択を始めるためのタイマー
  let fling = null; // 指で払ったあとの慣性
  let tapToType = false; // 指でタップした（＝ここに書く）。touchend でもう一度入力欄を選ぶ（iPhone はそこでないとキーボードを開かない）
  canvas.addEventListener('pointerdown', (e) => {
    if (menuCheck.checked) closeMenu();
    fling = null;
    clearTimeout(pressTimer);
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
    const touch = e.pointerType !== 'mouse';
    const mode = e.shiftKey && !tl ? 'select' : 'pan';
    drag = { sx: e.clientX, sy: e.clientY, lx: e.clientX, ly: e.clientY, moved: false, mode, touch, samples: [] };
    if (mode === 'select') {
      const c = cellFromScreen(e.clientX, e.clientY);
      if (sel) { sel.bx = c.x; sel.by = c.y; } // 既存の選択を伸ばす
      else sel = { ax: c.x, ay: c.y, bx: c.x, by: c.y };
      requestRender();
    }
    // 指: 動かさずに長押ししたら範囲選択を始める（そのまま指を動かすと広がる）
    if (touch && !tl) {
      pressTimer = setTimeout(() => {
        const d = drag;
        if (!d || d.moved || pointers.size !== 1) return;
        const c = cellFromScreen(d.sx, d.sy);
        d.mode = 'select';
        d.moved = true;
        sel = { ax: c.x, ay: c.y, bx: c.x, by: c.y };
        if (navigator.vibrate) navigator.vibrate(15);
        requestRender();
      }, 450);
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
    if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > (drag.touch ? 8 : 4)) {
      drag.moved = true;
      clearTimeout(pressTimer);
      if (drag.mode === 'pan') canvas.classList.add('panning');
    }
    if (!drag.moved) return;
    if (drag.mode === 'pan') {
      vx -= (e.clientX - drag.lx) / cw;
      vy -= (e.clientY - drag.ly) / ch;
      if (drag.touch) { drag.samples.push([e.timeStamp, e.clientX, e.clientY]); if (drag.samples.length > 6) drag.samples.shift(); }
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
    clearTimeout(pressTimer);
    if (pinch) {
      if (pointers.size < 2) pinch = null;
      drag = null;
      saveViewSoon();
      return;
    }
    if (!drag) return;
    const d = drag;
    drag = null;
    // マウスは今までどおり、離したら入力欄へ。指は「タップ」したときだけ（ドラッグ・長押しではキーボードを開かない）
    let write = !d.touch;
    if (e.type === 'pointerup' && !d.moved && !tl) {
      const c = cellFromScreen(e.clientX, e.clientY);
      if (d.mode === 'pan') { sel = null; placeCursor(c.x, c.y); }
      else if (sel && sel.ax === sel.bx && sel.ay === sel.by) { sel = null; placeCursor(c.x, c.y); }
      write = true;
    } else if (d.mode === 'select' && sel) {
      cursor.x = sel.bx; cursor.y = sel.by;
    } else if (d.touch && d.mode === 'pan' && e.type === 'pointerup') {
      startFling(d.samples, e.timeStamp);
    }
    tapToType = d.touch && write;
    if (write) focusInput();
    saveViewSoon();
    requestRender();
  }

  // 指で払ったら、少しの間すべるように動かす
  function startFling(samples, now) {
    const recent = samples.filter((s) => now - s[0] < 120);
    if (recent.length < 2) return;
    const a = recent[0], b = recent[recent.length - 1];
    const dt = Math.max(16, b[0] - a[0]);
    let px = (b[1] - a[1]) / dt, py = (b[2] - a[2]) / dt; // 1ms あたりの px
    if (Math.hypot(px, py) < 0.3) return;
    const f = fling = {};
    let last = performance.now();
    const step = (t) => {
      if (fling !== f) return; // 次に触ったら止める
      const ms = clamp(t - last, 0, 50);
      last = t;
      vx -= px * ms / cw;
      vy -= py * ms / ch;
      const k = Math.pow(0.996, ms);
      px *= k; py *= k;
      requestRender();
      if (Math.hypot(px, py) < 0.02) { fling = null; saveViewSoon(); return; }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  // iPhone: タップの最後に来るマウスのクリックで入力欄からフォーカスが外れ、キーボードが閉じてしまう。
  // キャンバスのクリックではフォーカスを動かさず、指を離した瞬間（キーボードを出せる操作の中）に入力欄へ戻す
  canvas.addEventListener('mousedown', (e) => e.preventDefault());
  // 指で触ったときのブラウザ標準の動き（長押しのメニュー、ダブルタップの拡大、マウスのクリックの代わり）は使わない。
  // 長押しは範囲選択に使う。これを止めないと、長押しのあとの最初のタップが効かないことがある（Chrome）
  canvas.addEventListener('touchstart', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
  canvas.addEventListener('touchend', (e) => {
    if (e.touches.length) return;
    if (e.cancelable) e.preventDefault(); // タップの最後に来るマウスのクリックで、入力欄が外れないように
    if (tapToType) { tapToType = false; focusInput(); }
  }, { passive: false });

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
    if (document.activeElement === document.body && !menuCheck.checked && !e.ctrlKey && !e.metaKey && e.key.length === 1) focusInput();
  });

  // ===== 年表（履歴の再生） =====
  function fmtDate(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  // 年表は、いま見ている場所（＋周りのチャンク margin 個分）の履歴だけを読み込む（全部だと、書き込みが増えるほど重くなる）
  const TL_MAX_W = 4096, TL_MAX_H = 2048; // server.py の HISTORY_MAX_W / HISTORY_MAX_H と同じ
  function viewRect(margin) {
    const cx0 = Math.floor(vx / CHUNK_W) - margin, cy0 = Math.floor(vy / CHUNK_H) - margin;
    const cx1 = Math.floor((vx + W / cw) / CHUNK_W) + margin, cy1 = Math.floor((vy + H / ch) / CHUNK_H) + margin;
    let x0 = cx0 * CHUNK_W, y0 = cy0 * CHUNK_H, x1 = (cx1 + 1) * CHUNK_W - 1, y1 = (cy1 + 1) * CHUNK_H - 1;
    // 広すぎるときは、真ん中を残して縮める
    if (x1 - x0 + 1 > TL_MAX_W) { x0 = Math.floor((x0 + x1) / 2 / CHUNK_W) * CHUNK_W - TL_MAX_W / 2; x1 = x0 + TL_MAX_W - 1; }
    if (y1 - y0 + 1 > TL_MAX_H) { y0 = Math.floor((y0 + y1) / 2 / CHUNK_H) * CHUNK_H - TL_MAX_H / 2; y1 = y0 + TL_MAX_H - 1; }
    return [x0, y0, x1, y1];
  }
  function inRect(r, x, y) { return x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]; }
  function covers(r, q) { return q[0] >= r[0] && q[1] >= r[1] && q[2] <= r[2] && q[3] <= r[3]; }

  let tlLoading = false, tlTimer = 0, tlRetryAt = 0;
  // edits: [id, ts, x, y, v]
  async function loadHistory() {
    const rect = viewRect(2);
    tlLoading = true;
    tlDate.textContent = '履歴を読み込み中…';
    try {
      const edits = await net.history((n) => { tlDate.textContent = `履歴を読み込み中… ${n.toLocaleString()} 件`; }, rect);
      return { rect, edits: edits.filter((e) => inRect(rect, e[2], e[3])) }; // 古いサーバーは全部を返すので、ここでも絞る
    } catch (err) {
      tlDate.textContent = '読み込めませんでした: ' + err.message;
      return null;
    } finally {
      tlLoading = false;
    }
  }

  // 年表を開いたまま、読み込んだ範囲の外へ動かしたら、動かし終わってから読み込み直す（render から呼ぶ）
  function checkTimelineRange() {
    if (tlLoading || performance.now() < tlRetryAt) return;
    clearTimeout(tlTimer);
    tlTimer = covers(tl.rect, viewRect(0)) ? 0 : setTimeout(reloadTimeline, 400);
  }
  async function reloadTimeline() {
    tlTimer = 0;
    const t = tl;
    if (!t || tlLoading || covers(t.rect, viewRect(0))) return;
    const atEnd = t.idx === t.edits.length;
    const time = t.idx > 0 ? t.edits[t.idx - 1][1] : -Infinity; // 見ていた時刻
    const got = await loadHistory();
    if (tl !== t) return; // 読み込んでいる間に閉じた
    if (!got) { tlRetryAt = performance.now() + 5000; return; }
    t.rect = got.rect;
    t.edits = got.edits;
    t.chunks = new Map();
    t.applied = 0;
    // 同じ時刻の位置へ（いちばん新しい所を見ていたなら、いちばん新しい所へ）
    let lo = 0, hi = t.edits.length;
    if (atEnd) lo = hi;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (t.edits[mid][1] <= time) lo = mid + 1; else hi = mid; }
    t.seek(lo);
  }

  async function openTimeline() {
    if (tl || tlLoading) return;
    sel = null;
    tlBar.hidden = false;
    tlRange.disabled = true;
    tlPlay.disabled = true;
    tlRetryAt = 0;
    const got = await loadHistory();
    if (!got || tlBar.hidden) return; // 読み込めなかった、または読み込んでいる間に閉じた
    const edits = got.edits;
    tl = {
      rect: got.rect, // 読み込んだ範囲 [x0, y0, x1, y1]
      edits,
      chunks: new Map(),
      applied: 0, // tl.chunks に反映済みの件数
      idx: edits.length, // 表示している時点（この件数まで反映した状態）
      playing: false,
      seek(n) {
        n = clamp(Math.round(n), 0, this.edits.length);
        if (n < this.applied) { this.chunks = new Map(); this.applied = 0; }
        for (let i = this.applied; i < n; i++) { const e = this.edits[i]; setIn(this.chunks, e[2], e[3], e[4]); }
        this.applied = n;
        this.idx = n;
        tlRange.max = this.edits.length;
        tlRange.value = n;
        tlDate.textContent = this.edits.length === 0 ? 'まだ何も書かれていません'
          : n === 0 ? `はじまり（${fmtDate(this.edits[0][1])}〜）`
            : `${fmtDate(this.edits[n - 1][1])}  ·  ${n.toLocaleString()} / ${this.edits.length.toLocaleString()}`;
        requestRender();
      },
      toggle() {
        if (this.playing) { this.playing = false; tlPlay.textContent = '▶'; return; }
        if (this.idx >= this.edits.length) this.seek(0);
        this.playing = true;
        tlPlay.textContent = '❚❚';
        const step = Math.max(1, Math.ceil(this.edits.length / (20 * 60))); // 全体を約20秒で
        const tick = () => {
          if (!this.playing || tl !== this) return;
          this.seek(this.idx + step);
          if (this.idx >= this.edits.length) { this.playing = false; tlPlay.textContent = '▶'; return; }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      },
      // 見ている間に届いた書き込みも年表の最後に足す（読み込んだ範囲の中のものだけ）
      addLive(ts, cells) {
        const atEnd = this.idx === this.edits.length;
        for (const [x, y, v] of cells) if (inRect(this.rect, x, y)) this.edits.push([0, ts, x, y, v]);
        if (atEnd && !this.playing) this.seek(this.edits.length);
        else tlRange.max = this.edits.length;
      },
    };
    tlRange.disabled = false;
    tlPlay.disabled = false;
    tl.seek(edits.length);
    refocus();
  }

  function closeTimeline() {
    if (tl) tl.playing = false;
    tl = null;
    clearTimeout(tlTimer);
    tlTimer = 0;
    tlBar.hidden = true;
    tlPlay.textContent = '▶';
    refocus();
    requestRender();
  }

  tlRange.addEventListener('input', () => { if (tl) { tl.playing = false; tlPlay.textContent = '▶'; tl.seek(+tlRange.value); } });
  tlPlay.addEventListener('click', () => { if (tl) tl.toggle(); });
  document.getElementById('tw-tl-close').addEventListener('click', closeTimeline);

  // ===== メニュー =====
  function closeMenu() { menuCheck.checked = false; refocus(); }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && menuCheck.checked) closeMenu(); });
  menuCheck.addEventListener('change', () => { if (!menuCheck.checked) refocus(); });

  document.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    if (act !== 'zoomin' && act !== 'zoomout') menuCheck.checked = false;
    switch (act) {
      case 'goto': openGoto(); return;
      case 'origin': goHome(); placeCursor(0, protBottom()); break;
      case 'link': {
        // いま画面の真ん中に見えている場所（開くとそこが真ん中に来る）
        const mx = Math.floor(vx + W / cw / 2), my = Math.floor(vy + H / ch / 2);
        const url = `${location.origin}${location.pathname}#${mx},${my}`;
        // スマホ・タブレットは共有メニュー（LINE・メッセージ・コピーなどを選べる）。パソコンはコピー
        if (SHARE) {
          // 共有メニューを閉じただけ（AbortError）なら何もしない。出せなかったときは、リンクを画面に出す
          navigator.share({ title: document.title, url }).catch((e) => {
            if (!e || e.name !== 'AbortError') showLink(url, '共有メニューを出せなかったので、下のリンクをコピーしてください');
          });
          break;
        }
        copyText(url).then(() => toast('リンクをコピーしました'), () => showLink(url, 'コピーできなかったので、下のリンクをコピーしてください'));
        break;
      }
      case 'linkbox-close': linkBox.hidden = true; break;
      case 'timeline': openTimeline(); break;
      case 'zoomin': zoomAt(W / 2, H / 2, fontSize + 2); break;
      case 'zoomout': zoomAt(W / 2, H / 2, fontSize - 2); break;
      case 'undo': undo(); break;
      case 'redo': redo(); break;
      case 'paste': pasteFromClipboard(); break;
      case 'pastebox-close': pasteBox.hidden = true; break;
      case 'kbclose': ta.blur(); break;
      case 'sel-copy': copySel(false); break;
      case 'sel-cut': copySel(true); break;
      case 'sel-clear': if (sel) { clearSel(); sel = null; } break;
      case 'sel-cancel': sel = null; break;
    }
    if (!menuCheck.checked && act !== 'kbclose' && act !== 'paste') refocus();
    requestRender();
  });

  // 文字をクリップボードへ。navigator.clipboard は https のページでしか使えないので、
  // 使えないとき（LAN の試し用ページなど）は、見えない欄の文字を選んでコピーする昔の方法を使う
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    const had = document.activeElement;
    const t = document.createElement('textarea');
    t.value = text;
    t.readOnly = true; // スマホでキーボードを出さない
    t.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;font-size:16px';
    document.body.appendChild(t);
    t.select();
    t.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { }
    t.remove();
    if (had === ta) focusInput();
    return ok ? Promise.resolve() : Promise.reject(new Error('copy'));
  }

  // 座標へ移動: 「座標へ移動…」の下に入力欄を出す。Enter で移動、Esc か外を触るとやめる
  const gotoForm = document.getElementById('tw-goto');
  const gotoInput = document.getElementById('tw-goto-input');
  function openGoto() {
    gotoForm.hidden = false;
    gotoInput.value = `${cursor.x}, ${cursor.y}`;
    gotoInput.focus();
    gotoInput.select();
  }
  function closeGoto(back) {
    if (gotoForm.hidden) return;
    gotoForm.hidden = true;
    if (back) refocus();
  }
  gotoForm.addEventListener('submit', (e) => {
    e.preventDefault();
    // 全角の数字・記号も受け付ける。マイナスは「−」「ー」なども
    const v = gotoInput.value.normalize('NFKC').replace(/[\u2010-\u2015\u2212\u30FC\uFF70]/g, '-');
    const m = v.match(/(-?\d+)[^\d-]+(-?\d+)/);
    if (!m) { toast('「x, y」の形で入れてください（例: 120, -45）', 2500); return; }
    placeCursor(+m[1], +m[2]);
    centerOn(cursor.x, cursor.y);
    saveViewSoon();
    requestRender();
    if (TOUCH_UI) gotoInput.blur(); // キーボードを閉じる
    closeGoto(true);
  });
  gotoInput.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); closeGoto(true); } });
  gotoInput.addEventListener('blur', () => setTimeout(() => closeGoto(false), 0));

  // 場所のリンク: スマホ・タブレットは共有メニュー、パソコンはコピー。コピーできないときは、選んだ状態で見せる
  const SHARE = TOUCH_UI && !!navigator.share;
  const linkBox = document.getElementById('tw-linkbox');
  const linkInput = document.getElementById('tw-linkbox-input');
  if (SHARE) document.querySelector('[data-act=link]').textContent = 'この場所のリンクを送る…';
  function showLink(url, msg) {
    linkBox.hidden = false;
    linkInput.value = url;
    linkInput.focus();
    linkInput.select();
    toast(msg, 3000);
  }

  // 指で選んだ範囲のコピー・切り取り（パソコンは Ctrl+C / Ctrl+X）
  function copySel(cut) {
    if (!sel) return;
    copyText(selText()).then(() => {
      toast(cut ? '切り取りました' : 'コピーしました');
      if (cut && sel) { clearSel(); sel = null; requestRender(); }
    }, () => toast('コピーできませんでした'));
  }

  // 貼り付けボタン（指で使う端末）。読めないブラウザでは、長押しで貼り付ける欄を出す
  async function pasteFromClipboard() {
    if (tl) return;
    let text = null;
    try { if (navigator.clipboard && navigator.clipboard.readText) text = await navigator.clipboard.readText(); } catch (_) { text = null; }
    if (text === null) { openPasteBox(); return; }
    if (!text) { toast('クリップボードが空です'); return; }
    insertText(text, 'paste');
    breakMerge();
  }
  function openPasteBox() {
    pasteBox.hidden = false;
    pasteInput.value = '';
    pasteInput.focus();
  }
  function pasteFromBox(text) {
    pasteBox.hidden = true;
    pasteInput.value = '';
    if (text && !tl) { insertText(text, 'paste'); breakMerge(); }
  }
  pasteInput.addEventListener('paste', (e) => { e.preventDefault(); pasteFromBox(e.clipboardData.getData('text/plain')); });
  // キーボードのクリップボードの候補（Android）は、paste ではなく文字の入力として来る。変換中の文字は待つ
  pasteInput.addEventListener('input', (e) => { if (!e.isComposing && pasteInput.value) pasteFromBox(pasteInput.value); });
  pasteInput.addEventListener('compositionend', () => { if (pasteInput.value) pasteFromBox(pasteInput.value); });

  // ===== 実機の確認用（?debug を付けたときだけ）: タップやフォーカスの出来事を画面に出す =====
  // ?debug=test は自動テスト用で、画面には何も出さず window.__board だけを用意する
  const DEBUG = new URLSearchParams(location.search).get('debug');
  if (DEBUG !== null) {
    const box = document.createElement('pre');
    if (DEBUG === 'test') box.hidden = true;
    box.style.cssText = 'position:fixed;left:0;top:0;z-index:9;margin:0;padding:4px;font:10px/1.25 monospace;color:#0500ff;background:rgba(251,251,246,.9);border:1px solid #0500ff;pointer-events:none;max-width:70vw;white-space:pre-wrap';
    document.body.appendChild(box);
    const lines = [];
    const t0 = performance.now();
    const log = (s) => {
      lines.push(`${((performance.now() - t0) / 1000).toFixed(2)} ${s}`);
      while (lines.length > 22) lines.shift();
      box.textContent = 'debug ' + (document.querySelector('script[src*="world.js"]')?.src.split('v=')[1] || '') + '\n' + lines.join('\n');
    };
    const who = (el) => (el ? el.id || el.tagName.toLowerCase() : '-');
    for (const t of ['touchstart', 'touchend', 'touchcancel', 'pointerdown', 'pointerup', 'pointercancel', 'mousedown', 'mouseup', 'click']) {
      window.addEventListener(t, (e) => log(`${t} @${who(e.target)}${e.defaultPrevented ? ' (止めた)' : ''} active=${who(document.activeElement)}`), true);
      window.addEventListener(t, (e) => { if (e.defaultPrevented) log(`  └ ${t} は既定の動作を止めた`); });
    }
    ta.addEventListener('focus', () => log('入力欄 focus'));
    ta.addEventListener('blur', (e) => log(`入力欄 blur → ${who(e.relatedTarget)}`));
    for (const t of ['compositionstart', 'compositionend', 'beforeinput', 'input']) ta.addEventListener(t, (e) => log(`${t} ${e.inputType || ''} ${JSON.stringify(e.data ?? '')}`));
    if (window.visualViewport) visualViewport.addEventListener('resize', () => log(`画面の高さ ${Math.round(visualViewport.height)}（キーボード${visualViewport.height < innerHeight - 100 ? 'あり' : 'なし'}）`));
    log('開始');

    // 自動テスト（_server/test/browser-check.mjs）が、画面の中の状態を読むための窓口
    window.__board = {
      state() {
        return {
          cursor: { x: cursor.x, y: cursor.y }, vx, vy, fontSize, focused, composing,
          online: net.online, people: net.people, sel: sel ? normSel() : null, timeline: !!tl,
          timelineReady: !!(tl && tl.edits), active: document.activeElement ? document.activeElement.id : '',
          timelineRect: tl ? tl.rect : null, timelineLoading: tlLoading, timelineCount: tl ? tl.edits.length : 0,
          timelineTime: tl && tl.idx > 0 ? tl.edits[tl.idx - 1][1] : 0, pending: net.pending,
        };
      },
      cellAt,
      // (x, y) から w マス分の文字列（全角の右半分は飛ばし、空きは空白）
      row(x, y, w) {
        let s = '';
        for (let i = 0; i < w; i++) { const v = cellAt(x + i, y); if (v !== CONT) s += v || ' '; }
        return s;
      },
      goto(x, y) { placeCursor(x, y); centerOn(x, y); requestRender(); },
      screenOf(x, y) { const [ox, oy] = viewPx(); return { x: (x + 0.5) * cw - ox, y: (y + 0.5) * ch - oy }; },
    };
  }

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

  resize();
  if (!jumpToHash()) {
    let v = null;
    try { v = JSON.parse(localStorage.getItem(KEY_VIEW)); } catch (_) { }
    if (v && Number.isFinite(v.vx)) {
      vx = v.vx; vy = v.vy; cursor.x = v.x | 0; cursor.y = v.y | 0; anchorX = Number.isFinite(v.a) ? v.a : cursor.x;
    } else {
      goHome();
    }
  }
  if (document.fonts) {
    document.fonts.load(`16px "${FONT_NAME}"`, 'あア亜Aa|/\\_￣').then(() => {
      updateBaseline(); measureCache.clear(); requestRender();
    }).catch(() => { });
  }
  updateBaseline();
  try { setProtected(JSON.parse(localStorage.getItem(KEY_PROT))); } catch (_) { }
  const restored = net.restore();
  if (restored) toast(`前に送れなかった書き込み ${restored.toLocaleString()} マスを送ります`, 4000);
  net.connect();
  updateKeyboard();
  if (!TOUCH_UI) focusInput();
  requestRender();
})();
