// 掲示板（/yourworldoftext/）を、本物のブラウザで動かして確かめる（ふだんは run.sh から使う）
//
//   node browser-check.mjs --site <作り直した _site> --out <出力フォルダ> [--only 名前,…] [シナリオ…]
//   node browser-check.mjs --url <開くページ> --out <出力フォルダ> [--only 名前,…] [シナリオ…]
//
// ブラウザと画面（--only で絞れる）:
//   chromium-desktop / chromium-android / webkit-desktop / webkit-iphone / webkit-ipad / firefox-desktop
//   （WebKit は Safari と同じ描画エンジン。iPhone・iPad の本物のキーボードの動きまでは再現できないので、最後は実機で確かめる）
// 書き込み先: http のページは試し用サーバー（ws://192.168.10.14:8096）につながる。本番には書き込まない。
// 各シナリオの画面を PNG で残し、ページのエラー（例外・console.error）と、期待した状態になったかを調べる。
// 1つでも失敗があれば終了コード 1。known（既知の問題）に書いたシナリオは、失敗しても「既知」として数えない。
import { chromium, devices, firefox, webkit } from 'playwright';
import http from 'node:http';
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

// ===== 引数 =====
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args.splice(i, 2)[1] : null; };
const siteDir = opt('--site');
let pageUrl = opt('--url');
const outDir = opt('--out');
const only = (opt('--only') || '').split(',').filter(Boolean);
const wanted = args;
if ((!siteDir && !pageUrl) || !outDir) {
  console.error('使い方: browser-check.mjs (--site <_site> | --url <URL>) --out <フォルダ> [--only 名前,…] [シナリオ…]');
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });

// ===== 作り直した _site をその場で配る（キャッシュさせない） =====
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json',
  '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2',
};
let siteServer = null;
if (siteDir) {
  const root = resolve(siteDir);
  if (!existsSync(join(root, 'yourworldoftext', 'index.html'))) { console.error(`${root} に掲示板のページがありません（作り直しに失敗？）`); process.exit(2); }
  siteServer = http.createServer((req, res) => {
    let f = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname)));
    if (!f.startsWith(root)) { res.writeHead(403); res.end(); return; }
    if (existsSync(f) && statSync(f).isDirectory()) f = join(f, 'index.html');
    if (!existsSync(f)) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': TYPES[extname(f)] || 'application/octet-stream', 'cache-control': 'no-store' });
    createReadStream(f).pipe(res);
  });
  await new Promise((r) => siteServer.listen(0, '127.0.0.1', r));
  pageUrl = `http://127.0.0.1:${siteServer.address().port}/yourworldoftext/`;
}
const origin = new URL(pageUrl).origin;
// 手元・LAN のページ（localhost・127.0.0.1・192.168.x.x）だけが試し用サーバーにつながる（world.js と同じ決まり）。
// それ以外は本番につながるので、書き込むシナリオは動かさない（http で開いた本番のページも）
const production = !/^(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|\[::1\])$/.test(new URL(pageUrl).hostname);

// ===== ブラウザと画面 =====
const pick = (name) => { if (!devices[name]) throw new Error(`Playwright に ${name} の設定がありません`); return devices[name]; };
const PROFILES = [
  { name: 'chromium-desktop', engine: chromium, touch: false, opts: { viewport: { width: 1200, height: 800 } } },
  { name: 'chromium-android', engine: chromium, touch: true, opts: pick('Pixel 7') },
  { name: 'webkit-desktop', engine: webkit, touch: false, opts: { viewport: { width: 1200, height: 800 } } },
  { name: 'webkit-iphone', engine: webkit, touch: true, opts: pick('iPhone 13') },
  { name: 'webkit-ipad', engine: webkit, touch: true, opts: pick('iPad (gen 7)') },
  { name: 'firefox-desktop', engine: firefox, touch: false, opts: { viewport: { width: 1200, height: 800 } } },
].filter((p) => !only.length || only.includes(p.name));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// テストの書き込みは、ほかと重ならないよう遠くのランダムな場所で行う
const randomSpot = () => ({ x: 100000 + Math.floor(Math.random() * 800000), y: 100000 + Math.floor(Math.random() * 800000) });
const TOUCH = ['chromium-android', 'webkit-iphone', 'webkit-ipad']; // 指で使う画面
const OFFLINE = 'ws://127.0.0.1:65000/'; // つながらないサーバー（9 番などはブラウザが始めから禁止しているので使わない）

class Fail extends Error { }
function expect(ok, msg) { if (!ok) throw new Fail(msg); }

// ===== ページを開く =====
async function openBoard(t, { prefs = null, server = null, spot = null, ctx = null } = {}) {
  const context = ctx || await t.newContext();
  const page = await context.newPage();
  t.pages.push(page); // 失敗したときは、最後に開いたページの画面を残す
  page.on('pageerror', (e) => t.errors.push(`例外: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const s = m.text();
    // つながらないサーバーを指定したときの接続エラーは、わざとなので数えない
    if (server === OFFLINE && /WebSocket|127\.0\.0\.1:65000|ERR_CONNECTION_REFUSED|Failed to load resource/i.test(s)) return;
    t.errors.push(`console.error: ${s}`);
  });
  if (prefs) {
    await page.goto(origin + '/404.html');
    await page.evaluate((p) => localStorage.setItem('tw:prefs', JSON.stringify(p)), prefs);
  }
  const q = new URLSearchParams({ debug: 'test' });
  if (server) q.set('server', server);
  await page.goto(`${pageUrl}?${q}${spot ? `#${spot.x},${spot.y}` : ''}`);
  await page.waitForFunction(() => window.__board, null, { timeout: 10000 });
  if (server !== OFFLINE) await waitOnline(page);
  return page;
}
const state = (page) => page.evaluate(() => window.__board.state());
async function waitOnline(page) {
  await page.waitForFunction(() => window.__board.state().online, null, { timeout: 10000 })
    .catch(() => { throw new Fail('サーバーにつながらない（試し用サーバーは動いている？）'); });
}
async function waitRow(page, x, y, text, ms = 8000) {
  await page.waitForFunction(([x, y, t]) => window.__board.row(x, y, t.length * 2).startsWith(t), [x, y, text], { timeout: ms })
    .catch(async () => { throw new Fail(`(${x}, ${y}) に「${text}」が出ない。実際は「${await page.evaluate(([x, y, n]) => window.__board.row(x, y, n), [x, y, text.length * 2])}」`); });
}
// マス (x, y) の画面上の位置
const screenOf = (page, x, y) => page.evaluate(([x, y]) => window.__board.screenOf(x, y), [x, y]);
// マス (0, 0) の左上が、画面の点（デバイスピクセル）の境目にあるか。ずれていると文字がぼやける
async function expectSnapped(page, when) {
  const off = await page.evaluate(() => {
    const a = window.__board.screenOf(0, 0), b = window.__board.screenOf(1, 1), k = devicePixelRatio;
    return [(a.x - (b.x - a.x) / 2) * k, (a.y - (b.y - a.y) / 2) * k].map((v) => Math.abs(v - Math.round(v)));
  });
  expect(off.every((d) => d < 1e-6), `${when}、表示位置が画面の点の境目にそろっていない（ずれ ${off.map((d) => d.toFixed(3)).join(', ')} 点）`);
}

// ===== 指の操作 =====
// Chromium は本物のタッチを送れる。WebKit はページの中でタッチ・ポインターのイベントを作って送る
async function finger(t, page) {
  if (t.profile.engine === chromium) {
    const cdp = await page.context().newCDPSession(page);
    const send = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], i) => ({ x, y, id: i })) });
    return { down: (x, y) => send('touchStart', [[x, y]]), move: (x, y) => send('touchMove', [[x, y]]), up: () => send('touchEnd', []) };
  }
  const synth = ([phase, x, y]) => {
    const st = window.__fingerState || (window.__fingerState = { x: 0, y: 0, target: null });
    if (phase !== 'end') { st.x = x; st.y = y; }
    if (phase === 'start') st.target = document.elementFromPoint(x, y);
    const target = st.target || document.body;
    const type = { start: ['pointerdown', 'touchstart'], move: ['pointermove', 'touchmove'], end: ['pointerup', 'touchend'] }[phase];
    target.dispatchEvent(new PointerEvent(type[0], { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: st.x, clientY: st.y, bubbles: true, cancelable: true, composed: true }));
    try {
      const touch = new Touch({ identifier: 7, target, clientX: st.x, clientY: st.y });
      const list = phase === 'end' ? [] : [touch];
      target.dispatchEvent(new TouchEvent(type[1], { touches: list, targetTouches: list, changedTouches: [touch], bubbles: true, cancelable: true, composed: true }));
    } catch (_) { /* TouchEvent を作れないブラウザはポインターだけ */ }
  };
  return { down: (x, y) => page.evaluate(synth, ['start', x, y]), move: (x, y) => page.evaluate(synth, ['move', x, y]), up: () => page.evaluate(synth, ['end', 0, 0]) };
}
async function tap(t, page, x, y) {
  if (!t.profile.touch) { await page.mouse.click(x, y); return; }
  const f = await finger(t, page);
  await f.down(x, y); await sleep(60); await f.up();
}
// holdMs: 離す前に止める時間（止めてから離すと、指で払ったときの慣性が出ない）
async function dragBy(t, page, x, y, dx, dy, { stepMs = 16, holdMs = 0, steps = 12 } = {}) {
  if (!t.profile.touch) {
    await page.mouse.move(x, y); await page.mouse.down();
    for (let i = 1; i <= steps; i++) { await page.mouse.move(x + dx * i / steps, y + dy * i / steps); await sleep(stepMs); }
    await sleep(holdMs);
    await page.mouse.up();
    return;
  }
  const f = await finger(t, page);
  await f.down(x, y);
  for (let i = 1; i <= steps; i++) { await f.move(x + dx * i / steps, y + dy * i / steps); await sleep(stepMs); }
  await sleep(holdMs);
  await f.up();
}
// 長押ししてから、指を (dx, dy) だけ動かして離す
async function longPress(t, page, x, y, dx, dy) {
  const f = await finger(t, page);
  await f.down(x, y);
  await sleep(650);
  for (let i = 1; i <= 6; i++) { await f.move(x + dx * i / 6, y + dy * i / 6); await sleep(30); }
  await f.up();
}
// spot から w×h マスが、すべて保存されているか（新しく開いたページで確かめる）
async function missingCells(t, spot, w, h) {
  const b = await openBoard(t, { prefs: { fontSize: 6 } });
  await b.evaluate(([x, y]) => window.__board.goto(x, y), [spot.x + w / 2, spot.y + h / 2]);
  await sleep(3000);
  const missing = await b.evaluate(([x, y, w, h]) => {
    let n = 0;
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (!window.__board.cellAt(x + i, y + j)) n++;
    return n;
  }, [spot.x, spot.y, w, h]);
  expect(missing === 0, `貼り付けた ${w * h} マスのうち ${missing} マスが保存されていない`);
}
// 2つの要素が重なっていないか（下に出るバーとクレジットなど）
async function expectNoOverlap(page, a, b) {
  const [ra, rb] = await page.evaluate(([a, b]) => [a, b].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; }), [a, b]);
  const overlap = ra[0] < rb[2] && rb[0] < ra[2] && ra[1] < rb[3] && rb[1] < ra[3];
  expect(!overlap || ra[3] - ra[1] === 0 || rb[3] - rb[1] === 0, `${a} と ${b} が重なっている`);
}
// ボタンを押す（指で使う画面はタップ）
async function press(t, page, selector) {
  if (t.profile.touch) await page.locator(selector).tap();
  else await page.click(selector);
  await sleep(150);
}
// 書きたい場所へ行って、そのマスをタップ（クリック）してカーソルを置く
async function placeAt(t, page, spot) {
  await page.evaluate(([x, y]) => window.__board.goto(x, y), [spot.x, spot.y]);
  await sleep(150);
  const p = await screenOf(page, spot.x, spot.y);
  await tap(t, page, p.x, p.y);
  await sleep(200);
  const s = await state(page);
  expect(s.cursor.x === spot.x && s.cursor.y === spot.y, `タップした (${spot.x}, ${spot.y}) にカーソルが来ない（実際は ${s.cursor.x}, ${s.cursor.y}）`);
  expect(s.active === 'tw-input', `タップしたあと、入力欄が選ばれていない（${s.active || 'なし'}）`);
}
async function pasteText(page, text) {
  await page.evaluate((s) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', s);
    document.getElementById('tw-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);
}

// ===== シナリオ =====
// on: どの画面で動かすか（省略ですべて）。writes: 書き込むか（本番の URL では動かさない）。known: 既知の問題
const SCENARIOS = {
  async fresh(t) {
    const page = await openBoard(t);
    expect(await page.evaluate(() => window.__board.cellAt(0, 0)) === '掲', '左上の説明文（書き換えできない文字）が届いていない');
    return page;
  },
  async zoomed(t) {
    const page = await openBoard(t, { prefs: { fontSize: 72 } });
    expect((await state(page)).fontSize === 72, '保存した文字の大きさ（72）で開かない');
    return page;
  },
  async offline(t) {
    const page = await openBoard(t, { server: OFFLINE });
    await sleep(1500);
    expect(!(await state(page)).online, 'つながらないはずのサーバーにつながっている');
    expect((await page.textContent('#tw-hud')).includes('接続中'), '「接続中…」が出ていない');
    return page;
  },
  async drag(t) {
    const page = await openBoard(t, { server: OFFLINE, prefs: { fontSize: 24 } });
    const before = await state(page);
    await dragBy(t, page, 300, 400, -200.4, -120.6, { holdMs: 200 });
    await sleep(200);
    const after = await state(page);
    expect(Math.abs(after.vx - before.vx - 200 / 12) < 1.5 && Math.abs(after.vy - before.vy - 120 / 27) < 1.5,
      `ドラッグで画面が動かない（${before.vx.toFixed(1)},${before.vy.toFixed(1)} → ${after.vx.toFixed(1)},${after.vy.toFixed(1)}）`);
    // 動かしたあとも、真ん中に合わせたあとも、文字がくっきり描かれる位置にある（そろえる処理がないと、スマホ・タブレットの画面で失敗する）
    await expectSnapped(page, 'ドラッグのあと');
    await page.evaluate(() => window.__board.goto(10, 10));
    await expectSnapped(page, '真ん中に合わせたあと');
    return page;
  },
  type: {
    writes: true,
    async run(t) {
      const spot = randomSpot();
      const page = await openBoard(t);
      await placeAt(t, page, spot);
      await page.keyboard.insertText('テスト ｱｲｳ abc');
      await sleep(300);
      await waitRow(page, spot.x, spot.y, 'テスト ｱｲｳ abc', 2000);
      return page;
    },
  },
  emoji: {
    writes: true,
    async run(t) {
      const spot = randomSpot();
      const page = await openBoard(t, { prefs: { fontSize: 32 } });
      await placeAt(t, page, spot);
      // 各行の後ろの | の位置で、字幅（絵文字は全角）を確かめる。♡ は Shift_JIS にないので半角
      // キーキャップ（1️⃣ #️⃣）と国旗（🇯🇵 🇺🇸）も全角1文字
      const lines = [['💩😁✨⭐|', 8], ['❤☺⌚☀|', 8], ['❤️👍🏻👍👀|', 8], ['1️⃣🇯🇵#️⃣🇺🇸|', 8], ['あいうえ|', 8], ['★♡↑∀|', 7], ['abcdefgh|', 8]];
      for (const [l] of lines) { await page.keyboard.insertText(l); await page.keyboard.press('Enter'); await sleep(80); }
      await sleep(1500);
      for (const [i, [l, col]] of lines.entries()) {
        const v = await page.evaluate(([x, y]) => window.__board.cellAt(x, y), [spot.x + col, spot.y + i]);
        expect(v === '|', `「${l}」の | が ${col} マス目にない`);
      }
      const flag = await page.evaluate(([x, y]) => window.__board.cellAt(x, y), [spot.x + 2, spot.y + 3]);
      expect(flag === '🇯🇵', `国旗が1マスに入っていない（${flag}）`);
      // サーバーにも保存された（別のタブで開いても見える）
      const other = await openBoard(t, { spot });
      await waitRow(other, spot.x, spot.y + 3, '1️⃣🇯🇵#️⃣🇺🇸|');
      // 絵文字の行（上の4行）に、青以外の色（カラー絵文字）がないか。文字が描き終わるのを待ってから数える。
      // Firefox は国旗だけ、指定した単色のフォントを使わずカラーで描く（Firefox の決まり）ので、国旗の行は見ない
      await sleep(1500);
      const rows = t.profile.engine === firefox ? 2 : 3;
      const colored = await page.evaluate(([x, y, rows]) => {
        const c = document.getElementById('tw-canvas'), k = devicePixelRatio;
        const a = window.__board.screenOf(x, y), b = window.__board.screenOf(x + 8, y + rows);
        const d = c.getContext('2d').getImageData(Math.round((a.x - 8) * k), Math.round((a.y - 20) * k), Math.round((b.x - a.x + 16) * k), Math.round((b.y - a.y + 40) * k)).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) {
          const [r, g, bl] = [d[i], d[i + 1], d[i + 2]];
          if (Math.abs(r - 251) + Math.abs(g - 251) + Math.abs(bl - 246) < 40) continue; // 地の色
          if (bl + 20 < Math.max(r, g) || Math.abs(r - g) > 40) n++;
        }
        return n;
      }, [spot.x, spot.y, rows]);
      expect(colored < 20, `絵文字がカラーで描かれている（青以外の点が ${colored} 個）`);
      return page;
    },
  },
  tap: {
    on: TOUCH,
    async run(t) {
      const page = await openBoard(t, { server: OFFLINE });
      expect((await state(page)).active !== 'tw-input', '開いただけで入力欄が選ばれている（キーボードが勝手に開く）');
      await dragBy(t, page, 200, 500, -60, -40, { holdMs: 200 });
      await sleep(200);
      expect((await state(page)).active !== 'tw-input', 'ドラッグしただけで入力欄が選ばれた（キーボードが勝手に開く）');
      await placeAt(t, page, { x: 30, y: 20 });
      await dragBy(t, page, 200, 500, -60, -40, { holdMs: 200 });
      await sleep(200);
      expect((await state(page)).active === 'tw-input', 'キーボードが開いているときにドラッグしたら、入力欄が外れた（キーボードが閉じる）');
      await placeAt(t, page, { x: 31, y: 21 });
      await page.keyboard.insertText('あ');
      await sleep(200);
      await waitRow(page, 31, 21, 'あ', 1000);
      return page;
    },
  },
  buttons: {
    on: TOUCH,
    async run(t) {
      const page = await openBoard(t, { server: OFFLINE });
      const fs = (await state(page)).fontSize;
      await press(t, page, '[data-act=zoomin]');
      const s = await state(page);
      expect(s.fontSize > fs, '「拡大」が効かない');
      expect(s.active !== 'tw-input', '「拡大」を押したら入力欄が選ばれた（キーボードが勝手に開く）');
      for (const act of ['undo', 'redo', 'paste']) expect(await page.isVisible(`[data-act=${act}]`), `指で使う画面に「${act}」のボタンが出ていない`);
      return page;
    },
  },
  longpress: {
    on: TOUCH,
    writes: true,
    async run(t) {
      const spot = randomSpot();
      const ctx = await t.newContext(t.profile.engine === chromium ? { permissions: ['clipboard-read', 'clipboard-write'] } : {});
      const page = await openBoard(t, { prefs: { fontSize: 24 }, ctx });
      await placeAt(t, page, spot);
      await page.keyboard.insertText('ABCDEFGH');
      await sleep(200);
      const a = await screenOf(page, spot.x, spot.y);
      const b = await screenOf(page, spot.x + 3, spot.y);
      await longPress(t, page, a.x, a.y, b.x - a.x, 0);
      await sleep(200);
      const s = await state(page);
      expect(s.sel && s.sel.x0 === spot.x && s.sel.x1 === spot.x + 3 && s.sel.y0 === spot.y && s.sel.y1 === spot.y,
        `長押しから指を動かしても、範囲が選べない（${JSON.stringify(s.sel)}）`);
      expect(await page.isVisible('#tw-selbar'), '範囲を選んでも、コピー・消すなどのボタンが出ない');
      await expectNoOverlap(page, '#tw-selbar', '.credit');
      await t.shot(page, 'selected');
      await press(t, page, '[data-act=sel-copy]');
      const msg = await page.textContent('#tw-toast');
      expect(msg === 'コピーしました', `「コピー」を押しても、コピーできない（${msg}）`);
      // Chrome は、コピーした中身も確かめる（https か手元のページのときだけ、クリップボードを読める）
      if (t.profile.engine === chromium && await page.evaluate(() => window.isSecureContext)) {
        const got = await page.evaluate(() => navigator.clipboard.readText());
        expect(got === 'ABCD', `コピーした中身が違う（${got}）`);
      }
      await press(t, page, '[data-act=sel-clear]');
      await waitRow(page, spot.x, spot.y, '    EFGH', 2000);
      expect(!(await page.isVisible('#tw-selbar')), '消したあとも、選択のボタンが残っている');
      return page;
    },
  },
  'undo-touch': {
    on: TOUCH,
    async run(t) {
      const page = await openBoard(t, { server: OFFLINE });
      await placeAt(t, page, { x: 40, y: 30 });
      await page.keyboard.insertText('xyz');
      await sleep(200);
      await press(t, page, '[data-act=undo]');
      const after = await page.evaluate(() => window.__board.row(40, 30, 3));
      expect(after === '   ', `「取り消し」で消えない（${after}）`);
      await press(t, page, '[data-act=redo]');
      await waitRow(page, 40, 30, 'xyz', 1000);
      return page;
    },
  },
  'paste-touch': {
    on: TOUCH,
    async run(t) {
      const ctx = await t.newContext(t.profile.engine === chromium ? { permissions: ['clipboard-read', 'clipboard-write'] } : {});
      const page = await openBoard(t, { server: OFFLINE, ctx });
      await placeAt(t, page, { x: 50, y: 40 });
      const text = 'はり\nつけ';
      // Chrome は、クリップボードに入れておく（https か手元のページのときだけ。LAN の試し用ページは http なので、貼り付けの欄になる）
      if (t.profile.engine === chromium && await page.evaluate(() => window.isSecureContext)) await page.evaluate((s) => navigator.clipboard.writeText(s), text);
      await press(t, page, '[data-act=paste]');
      await sleep(400);
      // クリップボードを読めないブラウザでは、長押しで貼り付ける欄が出る
      if (await page.isVisible('#tw-pastebox')) {
        await expectNoOverlap(page, '#tw-pastebox', '.credit');
        await t.shot(page, 'pastebox');
        await page.evaluate((s) => {
          const dt = new DataTransfer();
          dt.setData('text/plain', s);
          document.getElementById('tw-pastebox-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        }, text);
      }
      await waitRow(page, 50, 40, 'はり', 1500);
      await waitRow(page, 50, 41, 'つけ', 1500);
      expect(!(await page.isVisible('#tw-pastebox')), '貼り付けたあとも、貼り付けの欄が残っている');
      return page;
    },
  },
  keyboard: {
    on: TOUCH,
    async run(t) {
      // キーボードが開いた状態を、visualViewport の高さを縮めて真似る
      const ctx = await t.newContext();
      await ctx.addInitScript(() => {
        const vv = new EventTarget();
        Object.assign(vv, { height: innerHeight, width: innerWidth, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 });
        Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => vv });
        window.__fakeKeyboard = (h) => { vv.height = h; vv.dispatchEvent(new Event('resize')); };
      });
      const page = await openBoard(t, { server: OFFLINE, ctx });
      const H = await page.evaluate(() => innerHeight);
      // 画面の下のほうのマスをタップしてから、キーボードを開く
      const c = await page.evaluate(([y]) => { const s = window.__board.state(); return { x: Math.floor(s.vx + 5), y: Math.floor(s.vy + y) }; }, [Math.floor((H - 90) / 18)]);
      await placeAt(t, page, c);
      await page.evaluate((h) => window.__fakeKeyboard(h), Math.round(H * 0.5));
      await sleep(300);
      const p = await screenOf(page, c.x, c.y);
      expect(p.y < H * 0.5 - 10, `キーボードが開いても、カーソルがキーボードの下に隠れたまま（画面の ${Math.round(p.y)}px、見えるのは ${Math.round(H * 0.5)}px まで）`);
      expect(await page.evaluate(() => document.body.classList.contains('kb-open')), 'キーボードが開いたことに気づいていない');
      expect(!(await page.isVisible('.credit')), 'キーボードが開いている間も、クレジットが出ている');
      expect(await page.isVisible('[data-act=kbclose]'), '「キーボードを閉じる」が出ていない');
      await t.shot(page, 'open');
      await press(t, page, '[data-act=kbclose]');
      expect((await state(page)).active !== 'tw-input', '「キーボードを閉じる」で入力欄が外れない');
      await page.evaluate((h) => window.__fakeKeyboard(h), H);
      await sleep(200);
      expect(!(await page.evaluate(() => document.body.classList.contains('kb-open'))), 'キーボードを閉じても、開いたままの表示');
      return page;
    },
  },
  'android-backspace': {
    on: ['chromium-android'],
    async run(t) {
      const page = await openBoard(t, { server: OFFLINE });
      await placeAt(t, page, { x: 60, y: 50 });
      await page.keyboard.insertText('abc');
      await sleep(150);
      // Android のキーボードは、Backspace を keydown で送らず、入力欄の文字を消すだけのことがある。それを真似る
      await page.evaluate(() => { const ta = document.getElementById('tw-input'); ta.setSelectionRange(ta.value.length, ta.value.length); document.execCommand('delete'); });
      await sleep(200);
      const row = await page.evaluate(() => window.__board.row(60, 50, 3));
      expect(row === 'ab ', `入力欄が空のときの Backspace が効かない（${row}）`);
      return page;
    },
  },
  fling: {
    on: TOUCH,
    async run(t) {
      const page = await openBoard(t, { server: OFFLINE });
      await dragBy(t, page, 300, 500, -240, 0, { steps: 6 });
      const v0 = (await state(page)).vx;
      await sleep(400);
      const v1 = (await state(page)).vx;
      expect(v1 - v0 > 3, `指で払っても、すべらない（離したあと ${(v1 - v0).toFixed(1)} マス）`);
      return page;
    },
  },
  timeline: {
    on: ['chromium-desktop', 'webkit-iphone', 'firefox-desktop'],
    async run(t) {
      const page = await openBoard(t);
      // 年表は見ている場所の履歴だけを読み込む。試し用サーバーでは、はじめの場所に何もないことがあるので書いておく（本番には書かない）
      if (!production) {
        await placeAt(t, page, { x: 4, y: 9 });
        await page.keyboard.insertText('tl');
        await page.waitForFunction(() => window.__board.state().pending === 0, null, { timeout: 5000 });
      }
      await page.click('[data-act=timeline]');
      await page.waitForFunction(() => window.__board.state().timelineReady && !document.getElementById('tw-tl-range').disabled, null, { timeout: 20000 })
        .catch(() => { throw new Fail('年表が読み込めない'); });
      const max = +(await page.getAttribute('#tw-tl-range', 'max'));
      expect(max > 0, '年表に履歴が1件もない');
      await page.$eval('#tw-tl-range', (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, Math.floor(max / 2));
      await sleep(300);
      expect((await page.textContent('#tw-tl-date')).includes(' / '), '時点を動かしても日時が出ない');
      await expectNoOverlap(page, '#tw-timeline', '.credit');
      await t.shot(page, 'open');
      await page.click('#tw-tl-close');
      await sleep(200);
      expect(!(await state(page)).timeline, '年表を閉じられない');
      return page;
    },
  },
  sync: {
    on: ['chromium-desktop', 'webkit-iphone'],
    writes: true,
    async run(t) {
      const spot = randomSpot();
      const token = 'sync' + Math.random().toString(36).slice(2, 8);
      const a = await openBoard(t, { spot });
      const b = await openBoard(t, { spot }); // 別のタブ（別の保存領域）
      await placeAt(t, a, spot);
      await a.keyboard.insertText(token);
      await waitRow(b, spot.x, spot.y, token);
      return b;
    },
  },
  goto: {
    on: ['chromium-desktop', 'webkit-iphone', 'firefox-desktop'],
    async run(t) {
      const page = await openBoard(t, { server: OFFLINE });
      await press(t, page, '[data-act=goto]');
      expect(await page.isVisible('#tw-goto-input'), '「座標へ移動…」で入力欄が出ない');
      await page.fill('#tw-goto-input', 'あいう');
      await page.press('#tw-goto-input', 'Enter');
      await sleep(150);
      expect(await page.isVisible('#tw-goto-input') && /x, y/.test(await page.textContent('#tw-toast')), '座標でない文字を入れたら、入力欄を残して形を知らせる');
      // 全角・日本語の書き方も
      for (const [text, x, y] of [['１２，ー３４', 12, -34], ['-5 7', -5, 7], ['1234, -567', 1234, -567]]) {
        if (!(await page.isVisible('#tw-goto-input'))) await press(t, page, '[data-act=goto]');
        await page.fill('#tw-goto-input', text);
        if (x === 1234) await t.shot(page, 'input');
        await page.press('#tw-goto-input', 'Enter');
        await sleep(200);
        const c = (await state(page)).cursor;
        expect(c.x === x && c.y === y, `「${text}」で ${x}, ${y} へ移動しない（${JSON.stringify(c)}）`);
      }
      const s = await state(page);
      expect(!(await page.isVisible('#tw-goto-input')), '移動したあとも入力欄が残っている');
      if (!t.profile.touch) expect(s.active === 'tw-input', '移動したあと、すぐに打てない（入力欄に戻っていない）');
      // Esc でやめる
      await press(t, page, '[data-act=goto]');
      await page.press('#tw-goto-input', 'Escape');
      await sleep(100);
      expect(!(await page.isVisible('#tw-goto-input')), 'Esc で入力欄が閉じない');
      return page;
    },
  },
  protected: {
    on: ['chromium-desktop'],
    writes: true, // 書けないはずだが、念のため本番では動かさない
    async run(t) {
      const page = await openBoard(t); // 書けない範囲はサーバーから届く
      await page.waitForFunction(() => window.__board.cellAt(0, 0) === '掲', null, { timeout: 5000 });
      // 説明文の上をクリックして打つ
      const p = await screenOf(page, 3, 2);
      await page.mouse.click(p.x, p.y);
      await page.keyboard.insertText('x');
      await sleep(100);
      const msg = await page.textContent('#tw-toast');
      expect(/書けません/.test(msg) && await page.evaluate(() => document.getElementById('tw-toast').classList.contains('show')), `説明文の上で打っても知らせない（${msg}）`);
      return page;
    },
  },
  link: {
    on: ['chromium-desktop', 'webkit-iphone'],
    async run(t) {
      const touch = t.profile.touch;
      const ctx = await t.newContext(touch ? {} : { permissions: ['clipboard-read', 'clipboard-write'] });
      // スマホは共有メニューを出すので、navigator.share を記録だけするものに差し替える
      if (touch) await ctx.addInitScript(() => { window.__shared = []; navigator.share = (d) => { window.__shared.push(d); return Promise.resolve(); }; });
      const page = await openBoard(t, { server: OFFLINE, ctx });
      await page.evaluate(() => window.__board.goto(500, 300));
      const label = (await page.textContent('[data-act=link]')).trim();
      await press(t, page, '[data-act=link]');
      await sleep(200);
      let url;
      if (touch) {
        expect(label === 'この場所のリンクを送る…', `スマホのボタンの名前が「送る」になっていない（${label}）`);
        const shared = await page.evaluate(() => window.__shared);
        expect(shared.length === 1, 'スマホで共有メニューが出ない');
        url = shared[0] && shared[0].url;
        // 共有メニューを閉じただけ（AbortError）なら何も出さない。出せなかったときは、リンクを画面に出す
        await page.evaluate(() => { navigator.share = () => Promise.reject(new DOMException('閉じた', 'AbortError')); });
        await press(t, page, '[data-act=link]');
        await sleep(200);
        expect(!(await page.isVisible('#tw-linkbox')), '共有メニューを閉じただけなのに、リンクの欄が出た');
        await page.evaluate(() => { navigator.share = () => Promise.reject(new DOMException('出せない', 'NotAllowedError')); });
        await press(t, page, '[data-act=link]');
        await sleep(200);
        expect(await page.isVisible('#tw-linkbox') && (await page.inputValue('#tw-linkbox-input')) === url, '共有メニューを出せなかったとき、リンクを画面に出さない');
        await t.shot(page, 'linkbox');
        await press(t, page, '[data-act=linkbox-close]');
        await sleep(100);
        expect(!(await page.isVisible('#tw-linkbox')), '「閉じる」でリンクの欄が閉じない');
      } else {
        expect(label === 'この場所のリンクをコピー', `ボタンの名前（${label}）`);
        if (await page.evaluate(() => window.isSecureContext)) url = await page.evaluate(() => navigator.clipboard.readText());
        else {
          // http のページ（LAN の試し用ページ）では、テストからクリップボードを読めない。コピーしたと知らせたか、リンクを画面に出したかを見る
          const msg = await page.textContent('#tw-toast'), shown = await page.isVisible('#tw-linkbox');
          expect(/コピーしました/.test(msg) || shown, `コピーしたとも知らせず、リンクも出さない（${msg}）`);
          url = shown ? await page.inputValue('#tw-linkbox-input') : null;
        }
      }
      if (url !== null) {
        const m = /#(-?\d+),(-?\d+)$/.exec(url || '');
        expect(m && Math.abs(+m[1] - 500) <= 1 && Math.abs(+m[2] - 300) <= 1, `リンクが見ている場所を指していない（${url}）`);
      }
      return page;
    },
  },
  // 開いた場所で、つなぐ先が正しく変わるか（手元・LAN → 試し用サーバー、公開しているサイト → 本番。http で開かれても本番）。
  // 本物のサーバーにはつながず、横取りして、つなごうとした先だけを見る。ページは、テストしているサイトのものを出す
  'server-choice': {
    on: ['chromium-desktop', 'webkit-iphone'],
    async run(t) {
      const TEST = 'ws://192.168.10.14:8096/', PROD = 'wss://world.okiko.cc/';
      const cases = [
        ['http://127.0.0.1:4000', TEST], ['http://localhost:4000', TEST], ['http://192.168.10.14:4000', TEST],
        ['https://oki.half-create.org', PROD], ['http://oki.half-create.org', PROD], ['https://wp041.github.io', PROD],
      ];
      let page;
      for (const [host, want] of cases) {
        const ctx = await t.newContext();
        const tried = [];
        await ctx.routeWebSocket(() => true, (ws) => { tried.push(ws.url()); ws.close(); });
        await ctx.route((u) => u.origin === host, async (route) => {
          const u = new URL(route.request().url());
          await route.fulfill({ response: await route.fetch({ url: origin + u.pathname + u.search }) });
        });
        page = await ctx.newPage();
        t.pages.push(page);
        page.on('pageerror', (e) => t.errors.push(`例外（${host}）: ${e.message}`));
        await page.goto(`${host}/yourworldoftext/?debug=test`);
        await page.waitForFunction(() => window.__board, null, { timeout: 10000 });
        await sleep(300);
        const at = await page.evaluate(() => location.origin);
        expect(at === host, `${host} で開いたつもりが、${at} になった（ブラウザが https に変えた？）`);
        expect(tried[0] === want, `${host} で開いたら ${want === PROD ? '本番' : '試し用サーバー'}（${want}）につなぐはずが、${tried[0] || 'どこにもつながない'}`);
      }
      return page;
    },
  },
  'timeline-area': {
    on: ['chromium-desktop'],
    writes: true,
    async run(t) {
      // 遠く離れた2か所に書いておき、片方で年表を開いてから、もう片方へ動かす
      const p1 = randomSpot(), p2 = randomSpot();
      const inside = (p, r) => p.x >= r[0] && p.x <= r[2] && p.y >= r[1] && p.y <= r[3];
      const page = await openBoard(t, { spot: p1 });
      await placeAt(t, page, p1);
      await page.keyboard.insertText('ONE');
      await page.evaluate(([x, y]) => window.__board.goto(x, y), [p2.x, p2.y]);
      await sleep(300);
      await page.keyboard.insertText('TWO');
      await page.waitForFunction(() => window.__board.state().pending === 0, null, { timeout: 5000 });
      await page.evaluate(([x, y]) => window.__board.goto(x, y), [p1.x, p1.y]);
      await sleep(300);
      await page.click('[data-act=timeline]');
      await page.waitForFunction(() => window.__board.state().timelineReady, null, { timeout: 20000 })
        .catch(() => { throw new Fail('年表が読み込めない'); });
      let s = await state(page);
      expect(s.timelineRect && inside(p1, s.timelineRect) && !inside(p2, s.timelineRect),
        `年表が、見ている場所の周りだけを読み込んでいない（${JSON.stringify(s.timelineRect)}）`);
      expect(s.timelineRect[2] - s.timelineRect[0] < 4096 && s.timelineCount >= 3, `読み込んだ範囲・件数がおかしい（${JSON.stringify(s.timelineRect)}、${s.timelineCount} 件）`);
      // いちばん新しい所を見たまま、もう1か所へ動かす → 読み込み直して、そこでもいちばん新しい所
      await page.evaluate(([x, y]) => window.__board.goto(x, y), [p2.x, p2.y]);
      await page.waitForFunction((p) => { const s = window.__board.state(); const r = s.timelineRect; return !s.timelineLoading && r && p.x >= r[0] && p.x <= r[2] && p.y >= r[1] && p.y <= r[3]; }, p2, { timeout: 10000 })
        .catch(() => { throw new Fail('年表を開いたまま動かしても、その場所の履歴を読み込み直さない'); });
      s = await state(page);
      const max = +(await page.getAttribute('#tw-tl-range', 'max'));
      expect(+(await page.inputValue('#tw-tl-range')) === max && max === s.timelineCount, '読み込み直したあと、いちばん新しい所になっていない');
      // はじまりを見たまま戻る → はじまりのまま
      await page.$eval('#tw-tl-range', (el) => { el.value = 0; el.dispatchEvent(new Event('input', { bubbles: true })); });
      await page.evaluate(([x, y]) => window.__board.goto(x, y), [p1.x, p1.y]);
      await page.waitForFunction((p) => { const s = window.__board.state(); const r = s.timelineRect; return !s.timelineLoading && r && p.x >= r[0] && p.x <= r[2] && p.y >= r[1] && p.y <= r[3]; }, p1, { timeout: 10000 })
        .catch(() => { throw new Fail('元の場所に戻っても、読み込み直さない'); });
      expect(+(await page.inputValue('#tw-tl-range')) === 0, '読み込み直すと、見ていた時点（はじまり）がずれる');
      await t.shot(page, 'moved');
      return page;
    },
  },
  'paste-big': {
    on: ['chromium-desktop'],
    writes: true,
    async run(t) {
      const spot = randomSpot();
      const W = 100, Hh = 100; // 1万マス
      const rows = Array.from({ length: Hh }, (_, i) => String(i % 10).repeat(W));
      const a = await openBoard(t, { spot });
      await placeAt(t, a, spot);
      await pasteText(a, rows.join('\n'));
      await sleep(3000);
      const hud = await a.textContent('#tw-hud');
      expect(/送信中 [\d,]+ マス/.test(hud), `大きな貼り付けを送っている間、「送信中 N マス」が出ない（${hud}）`);
      await a.waitForFunction(() => window.__board.state().pending === 0, null, { timeout: 40000 })
        .catch(() => { throw new Fail('40 秒たっても送り終わらない'); });
      await missingCells(t, spot, W, Hh);
      expect(!/送信中/.test(await a.textContent('#tw-hud')), '送り終わっても「送信中」が消えない');
      return a;
    },
  },
  // 同じ回線（IP）の2つのタブで、同時に大きな貼り付けをする。サーバーの制限は IP ごとなので途中で切られるが、送り直してすべて保存される
  'paste-two-tabs': {
    on: ['chromium-desktop'],
    writes: true,
    async run(t) {
      const W = 100, Hh = 50; // 5,000 マスずつ（合わせると、一度に書ける 6,000 マスを超える）
      const text = Array.from({ length: Hh }, (_, i) => String.fromCharCode(65 + i % 26).repeat(W)).join('\n');
      const spots = [randomSpot(), randomSpot()];
      const pages = [];
      for (const spot of spots) { const p = await openBoard(t, { spot }); await placeAt(t, p, spot); pages.push(p); }
      await Promise.all(pages.map((p) => pasteText(p, text)));
      await Promise.all(pages.map((p) => p.waitForFunction(() => window.__board.state().pending === 0, null, { timeout: 40000 })))
        .catch(() => { throw new Fail('40 秒たっても送り終わらない'); });
      for (const spot of spots) await missingCells(t, spot, W, Hh);
      return pages[0];
    },
  },
  'offline-reload': {
    on: ['chromium-desktop', 'webkit-iphone'],
    writes: true,
    async run(t) {
      const spot = randomSpot();
      const token = 'off' + Math.random().toString(36).slice(2, 8);
      const a = await openBoard(t, { server: OFFLINE });
      await placeAt(t, a, spot);
      await a.keyboard.insertText(token);
      await sleep(500);
      const hud = await a.textContent('#tw-hud');
      expect(hud.includes(`未送信 ${token.length} マス`), `つながっていない間に打つと「未送信 N マス」が出る（${hud}）`);
      // 同じタブで、今度はつながるサーバーで開き直す
      await a.goto(`${pageUrl}?debug=test#${spot.x},${spot.y}`);
      await waitOnline(a);
      await sleep(1500);
      const b = await openBoard(t, { spot });
      await waitRow(b, spot.x, spot.y, token, 4000);
      return b;
    },
  },
};

// ===== 実行 =====
const results = [];
let failed = 0, known = 0;
const browsers = new Map();
for (const profile of PROFILES) {
  if (!browsers.has(profile.engine)) browsers.set(profile.engine, await profile.engine.launch());
  const browser = browsers.get(profile.engine);
  for (const [name, def] of Object.entries(SCENARIOS)) {
    const sc = typeof def === 'function' ? { run: def } : def;
    if (wanted.length && !wanted.includes(name)) continue;
    if (sc.on && !sc.on.includes(profile.name)) continue;
    if (production && sc.writes) continue; // 本番のページでは、書き込むシナリオは動かさない
    const label = `${profile.name} ${name}`;
    const contexts = [];
    const t = {
      profile, errors: [], pages: [],
      async newContext(extra = {}) { const c = await browser.newContext({ ...profile.opts, locale: 'ja-JP', ...extra }); contexts.push(c); return c; },
      async shot(page, suffix) { await page.screenshot({ path: join(outDir, `${profile.name}--${name}--${suffix}.png`) }); },
    };
    const started = Date.now();
    let page = null, problem = null;
    try {
      page = await sc.run(t);
      await sleep(300);
    } catch (e) {
      problem = e instanceof Fail ? e.message : `テストが止まった: ${e.message.split('\n')[0]}`;
    }
    const last = page || t.pages[t.pages.length - 1];
    if (last) { try { await last.screenshot({ path: join(outDir, `${profile.name}--${name}.png`) }); } catch (_) { } }
    for (const c of contexts) await c.close().catch(() => { });
    const problems = [...(problem ? [problem] : []), ...t.errors];
    const isKnown = problems.length && sc.known;
    const status = !problems.length ? (sc.known ? 'OK（既知の問題が出なかった）' : 'OK') : isKnown ? '既知' : 'FAIL';
    if (status === 'FAIL') failed++;
    if (isKnown) known++;
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`${status.padEnd(4)} ${label}  (${secs}s)${problems.length ? '\n       ' + problems.join('\n       ') + (isKnown ? `\n       → ${sc.known}` : '') : ''}`);
    results.push({ profile: profile.name, scenario: name, status, problems, secs: +secs });
  }
}
for (const b of browsers.values()) await b.close();
if (siteServer) siteServer.close();
writeFileSync(join(outDir, 'results.json'), JSON.stringify(results, null, 2));
console.log(`\n${results.length} 件: 失敗 ${failed}・既知 ${known}・成功 ${results.length - failed - known}`);
process.exit(failed ? 1 : 0);
