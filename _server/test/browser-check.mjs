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
const production = new URL(pageUrl).protocol === 'https:';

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
async function dragBy(t, page, x, y, dx, dy) {
  if (!t.profile.touch) {
    await page.mouse.move(x, y); await page.mouse.down();
    for (let i = 1; i <= 12; i++) { await page.mouse.move(x + dx * i / 12, y + dy * i / 12); await sleep(16); }
    await page.mouse.up();
    return;
  }
  const f = await finger(t, page);
  await f.down(x, y);
  for (let i = 1; i <= 12; i++) { await f.move(x + dx * i / 12, y + dy * i / 12); await sleep(16); }
  await f.up();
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
    await dragBy(t, page, 300, 400, -200, -120);
    await sleep(200);
    const after = await state(page);
    expect(Math.abs(after.vx - before.vx - 200 / 12) < 1.5 && Math.abs(after.vy - before.vy - 120 / 27) < 1.5,
      `ドラッグで画面が動かない（${before.vx.toFixed(1)},${before.vy.toFixed(1)} → ${after.vx.toFixed(1)},${after.vy.toFixed(1)}）`);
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
      const lines = [['💩😁✨⭐|', 8], ['❤☺⌚☀|', 8], ['❤️👍🏻👍👀|', 8], ['あいうえ|', 8], ['★♡↑∀|', 7], ['abcdefgh|', 8]];
      for (const [l] of lines) { await page.keyboard.insertText(l); await page.keyboard.press('Enter'); await sleep(80); }
      await sleep(1500);
      for (const [i, [l, col]] of lines.entries()) {
        const v = await page.evaluate(([x, y]) => window.__board.cellAt(x, y), [spot.x + col, spot.y + i]);
        expect(v === '|', `「${l}」の | が ${col} マス目にない`);
      }
      return page;
    },
  },
  tap: {
    on: ['chromium-android', 'webkit-iphone', 'webkit-ipad'],
    async run(t) {
      const page = await openBoard(t, { server: OFFLINE });
      await placeAt(t, page, { x: 30, y: 20 });
      await dragBy(t, page, 200, 500, -60, -40);
      await sleep(300);
      await placeAt(t, page, { x: 31, y: 21 });
      await page.keyboard.insertText('あ');
      await sleep(200);
      await waitRow(page, 31, 21, 'あ', 1000);
      return page;
    },
  },
  timeline: {
    on: ['chromium-desktop', 'webkit-iphone', 'firefox-desktop'],
    async run(t) {
      const page = await openBoard(t);
      await page.click('[data-act=timeline]');
      await page.waitForFunction(() => window.__board.state().timelineReady && !document.getElementById('tw-tl-range').disabled, null, { timeout: 20000 })
        .catch(() => { throw new Fail('年表が読み込めない'); });
      const max = +(await page.getAttribute('#tw-tl-range', 'max'));
      expect(max > 0, '年表に履歴が1件もない');
      await page.$eval('#tw-tl-range', (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, Math.floor(max / 2));
      await sleep(300);
      expect((await page.textContent('#tw-tl-date')).includes(' / '), '時点を動かしても日時が出ない');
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
  'paste-big': {
    on: ['chromium-desktop'],
    writes: true,
    known: '6,000 マスを超える貼り付けは、サーバーで切られて消える（PR3 で直す）',
    async run(t) {
      const spot = randomSpot();
      const W = 100, Hh = 100; // 1万マス
      const rows = Array.from({ length: Hh }, (_, i) => String(i % 10).repeat(W));
      const a = await openBoard(t, { spot });
      await placeAt(t, a, spot);
      await pasteText(a, rows.join('\n'));
      await sleep(25000); // 送り終わるのを待つ（サーバーの制限: 毎秒400マス）
      const b = await openBoard(t, { prefs: { fontSize: 6 } });
      await b.evaluate(([x, y]) => window.__board.goto(x, y), [spot.x + W / 2, spot.y + Hh / 2]);
      await sleep(3000);
      const missing = await b.evaluate(([x, y, w, h]) => {
        let n = 0;
        for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (!window.__board.cellAt(x + i, y + j)) n++;
        return n;
      }, [spot.x, spot.y, W, Hh]);
      expect(missing === 0, `貼り付けた ${W * Hh} マスのうち ${missing} マスが保存されていない`);
      return b;
    },
  },
  'offline-reload': {
    on: ['chromium-desktop'],
    writes: true,
    known: '接続が切れている間に打った文字が、再読み込みで消える（PR3 で直す）',
    async run(t) {
      const spot = randomSpot();
      const token = 'off' + Math.random().toString(36).slice(2, 8);
      const a = await openBoard(t, { server: OFFLINE });
      await placeAt(t, a, spot);
      await a.keyboard.insertText(token);
      await sleep(500);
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
      async newContext() { const c = await browser.newContext({ ...profile.opts, locale: 'ja-JP' }); contexts.push(c); return c; },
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
