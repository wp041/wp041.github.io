// 掲示板の画面を手元の Chrome（ヘッドレス）で実際に動かして確かめる
//   node --experimental-websocket _server/test/browser-check.mjs <URL> <出力フォルダ> [シナリオ...]
// type 以外は本番サーバーを読むだけ。type はつながらないサーバーで打つので、本番には書き込まない。
// シナリオ: fresh（初めて開く） / zoomed（最大まで拡大した状態） / offline（サーバーにつながらない） / drag（ドラッグで移動） / type（文字を打つ）
// 各シナリオの画面を PNG に保存し、ページのエラー（console.error / 例外）を表示する。エラーがあれば終了コード 1。
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const [url, outDir, ...scenarios] = process.argv.slice(2);
if (!url || !outDir) { console.error('usage: browser-check.mjs <url> <outdir> [scenario...]'); process.exit(2); }
mkdirSync(outDir, { recursive: true });
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 9300 + Math.floor(Math.random() * 500);
const profile = join(tmpdir(), `board-check-${port}`);
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--window-size=1200,800', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let target;
for (let i = 0; i < 50 && !target; i++) {
  await sleep(200);
  try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'); } catch (_) { }
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let seq = 0;
const pending = new Map();
const errors = [];
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
});
const cdp = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expr) => (await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
const shot = async (name) => {
  const r = await cdp('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(outDir, `${name}.png`), Buffer.from(r.result.data, 'base64'));
};
const mouse = (type, x, y, extra = {}) => cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });

await cdp('Runtime.enable');
await cdp('Page.enable');
const origin = new URL(url).origin;
const open = async (u, prefs) => {
  await cdp('Page.navigate', { url: origin + '/404.html' });
  await sleep(800);
  await evaluate(`localStorage.clear(); ${prefs ? `localStorage.setItem('tw:prefs', ${JSON.stringify(JSON.stringify(prefs))});` : ''} true`);
  await cdp('Page.navigate', { url: u });
  await sleep(3000);
};

const run = {
  async fresh() { await open(url); },
  async zoomed() { await open(url, { fontSize: 72 }); },
  async offline() { await open(url + (url.includes('?') ? '&' : '?') + 'server=ws://127.0.0.1:9/'); },
  async drag() {
    await open(url + (url.includes('?') ? '&' : '?') + 'server=ws://127.0.0.1:9/', { fontSize: 72 });
    await mouse('mousePressed', 600, 400, { buttons: 0 });
    for (let i = 1; i <= 30; i++) { await mouse('mouseMoved', 600 - i * 15, 400 - Math.sin(i / 5) * 200); await sleep(16); }
    await mouse('mouseReleased', 150, 300);
    await sleep(500);
  },
  async type() {
    // 本番の掲示板に書き込まないよう、つながらないサーバーを指定して打つ
    await open(url + (url.includes('?') ? '&' : '?') + 'server=ws://127.0.0.1:9/');
    await mouse('mousePressed', 60, 260, { buttons: 0 }); await mouse('mouseReleased', 60, 260); await sleep(200);
    await cdp('Input.insertText', { text: 'テスト ｱｲｳ abc' });
    await sleep(800);
  },
  async emoji() {
    // 絵文字が青い単色で、全角（2マス）に収まるか。各行の後ろの | がそろえば幅が正しい
    await open(url + (url.includes('?') ? '&' : '?') + 'server=ws://127.0.0.1:9/', { fontSize: 32 });
    await mouse('mousePressed', 40, 300, { buttons: 0 }); await mouse('mouseReleased', 40, 300); await sleep(200);
    const lines = ['💩😁✨⭐|', '❤☺⌚☀|', '❤️👍🏻👍👀|', 'あいうえ|', '★♡↑∀|', 'abcdefgh|'];
    for (const l of lines) {
      await cdp('Input.insertText', { text: l });
      for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await sleep(150);
    }
    await sleep(1500);
  },
};

let failed = false;
for (const name of scenarios.length ? scenarios : Object.keys(run)) {
  errors.length = 0;
  await run[name]();
  await shot(name);
  const hud = await evaluate(`document.getElementById('tw-hud')?.textContent`);
  const ok = errors.length === 0;
  if (!ok) failed = true;
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}  hud="${hud}"${ok ? '' : '\n     ' + errors.join('\n     ')}`);
}
ws.close();
chrome.kill();
process.exit(failed ? 1 : 0);
