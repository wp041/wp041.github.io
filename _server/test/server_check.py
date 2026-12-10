"""掲示板サーバー（server.py）のテスト。試し用サーバーのコンテナの中で動かす

  docker exec -i world-server-test python - < server_check.py

試し用サーバー（既定 ws://localhost:8096）に本物の WebSocket でつないで確かめる。本番には向けないこと。
書き込みは遠くのランダムな場所に行う（試し用のデータなので残ってよい）。失敗があれば終了コード 1。
"""
import asyncio
import json
import os
import random
import sys

import websockets
from websockets.asyncio.client import connect

URL = os.environ.get("BOARD_URL", "ws://localhost:8096/")
ORIGIN = "http://localhost"
CHUNK_W, CHUNK_H = 32, 16
failures = []


def check(ok, msg):
    print(("  OK   " if ok else "  FAIL ") + msg, flush=True)
    if not ok:
        failures.append(msg)


def new_ip():
    """テスト用の IP（文書用に取ってあるアドレス）。書き込みの制限は IP ごとなので、確かめることごとに変える"""
    return f"203.0.113.{random.randint(1, 254)}"


async def open_client(origin=ORIGIN, ip=None):
    # Cloudflare を通ったときと同じく、CF-Connecting-IP で誰からの接続かを伝える
    ws = await connect(URL, origin=origin, max_size=8 * 1024 * 1024,
                       additional_headers={"CF-Connecting-IP": ip or new_ip()})
    first = json.loads(await ws.recv())
    return ws, first


async def recv_until(ws, pred, timeout=5.0):
    """pred に合うメッセージが来るまで読む（来なければ None）"""
    loop = asyncio.get_running_loop()
    end = loop.time() + timeout
    while True:
        left = end - loop.time()
        if left <= 0:
            return None
        try:
            m = json.loads(await asyncio.wait_for(ws.recv(), left))
        except asyncio.TimeoutError:
            return None
        if pred(m):
            return m


async def get_cell(ws, x, y):
    k = f"{x // CHUNK_W},{y // CHUNK_H}"
    await ws.send(json.dumps({"t": "get", "c": [k]}))
    m = await recv_until(ws, lambda m: m.get("t") == "c" and k in m["c"])
    if m is None:
        return None
    i = (y - (y // CHUNK_H) * CHUNK_H) * CHUNK_W + (x - (x // CHUNK_W) * CHUNK_W)
    return dict((j, v) for j, v in m["c"][k]).get(i, "")


async def main():
    print(f"試し用サーバー {URL} を確かめます", flush=True)

    print("つなぐ相手の確認（Origin）", flush=True)
    for origin in ["https://oki.half-create.org", "http://oki.half-create.org", "https://wp041.github.io"]:
        try:
            ws, first = await open_client(origin)
            await ws.close()
            check(first.get("t") == "p", f"公開しているサイト {origin} からつなげる")
        except websockets.exceptions.InvalidStatus as e:
            check(False, f"公開しているサイト {origin} からつなげる（{e.response.status_code}）")
    for origin, label in [(None, "Origin なし"), ("https://evil.example", "知らないサイト"),
                          ("https://oki.half-create.org.evil.example", "名前を似せたサイト"),
                          ("https://evil.half-create.org", "同じドメインのほかの名前"),
                          ("http://oki.half-create.org:8080", "ポート違い")]:
        try:
            ws = await connect(URL, origin=origin)
            await ws.close()
            check(False, f"{label} からの接続を断る")
        except websockets.exceptions.InvalidStatus as e:
            check(e.response.status_code == 403, f"{label} からの接続を断る（{e.response.status_code}）")

    a, first = await open_client()
    b, _ = await open_client()
    check(first.get("t") == "p" and any(ar["x"] == 0 and ar["y"] == 0 for ar in first.get("areas", [])),
          "つないだら最初に、書き換えできない範囲（説明文）が届く")

    print("書き換えできない範囲", flush=True)
    await a.send(json.dumps({"t": "w", "e": [[1, 1, "X"]]}))
    await asyncio.sleep(0.3)
    check(await get_cell(a, 1, 1) in ("", None), "説明文の中には書けない")

    print("書き込み・同期・履歴", flush=True)
    x, y = random.randint(10**6, 9 * 10**6), random.randint(10**6, 9 * 10**6)
    token = random.choice("あいうえおかきくけこ")
    await a.send(json.dumps({"t": "w", "e": [[x, y, token]]}))
    m = await recv_until(b, lambda m: m.get("t") == "w" and [x, y, token] in m["e"])
    check(m is not None, "書いた文字が、ほかの接続にすぐ届く")
    check(await get_cell(b, x, y) == token, "書いた文字が保存され、あとから読める")
    await a.send(json.dumps({"t": "h", "after": 0}))
    found = False
    while True:
        h = await recv_until(a, lambda m: m.get("t") == "h", timeout=10)
        if h is None:
            break
        found = found or any(e[2] == x and e[3] == y and e[4] == token for e in h["e"])
        if not h["more"]:
            break
        await a.send(json.dumps({"t": "h", "after": h["e"][-1][0]}))
    check(found, "書いた文字が履歴（年表）に入る")

    print("おかしな書き込みは捨てる", flush=True)
    bad = [["1", 2, "a"], [x + 1, y, "a" * 17], [x + 2, y, "a\x02"], [x + 3, y], [x + 4, y, 5], [10**10, y, "a"]]
    await a.send(json.dumps({"t": "w", "e": bad}))
    await a.send("これは JSON ではない")
    await asyncio.sleep(0.3)
    stored = [await get_cell(a, x + i, y) for i in range(1, 5)]
    check(all(v in ("", None) for v in stored), "型や長さのおかしい書き込み・制御文字は保存しない")
    check(a.state.name == "OPEN", "おかしなメッセージが来ても接続は切らない")

    print("書き込みの速さの制限（古いページ: id なし）", flush=True)
    c, _ = await open_client()
    base_y = y + 10
    burst = [[x + i % 1000, base_y + i // 1000, "z"] for i in range(6000)]
    await c.send(json.dumps({"t": "w", "e": burst}))
    reply = await recv_until(c, lambda m: m.get("t") in ("slow", "ok"), timeout=1.0)
    check(reply is None, "一度に 6,000 マスまでは受け付ける。id がなければ返事はしない")
    await c.send(json.dumps({"t": "w", "e": [[x + i, base_y + 10, "y"] for i in range(3000)]}))
    slow = await recv_until(c, lambda m: m.get("t") == "slow", timeout=2.0)
    check(slow == {"t": "slow"}, f"続けて書きすぎると「速すぎる」と知らせる（{slow}）")

    print("書き込みの返事と、切った分の送り直し（新しいページ: id あり）", flush=True)
    ip = new_ip()
    d, _ = await open_client(ip=ip)
    await d.send(json.dumps({"t": "w", "id": 1, "e": [[x, y + 30, "a"], ["bad"], [x + 1, y + 30, "b"]]}))
    ok = await recv_until(d, lambda m: m.get("t") in ("ok", "slow"))
    check(ok == {"t": "ok", "id": 1}, f"全部保存したら ok と id を返す（{ok}）")
    big = [[x + i % 1000, y + 40 + i // 1000, "q"] for i in range(5990)]
    await d.send(json.dumps({"t": "w", "id": 2, "e": big}))
    await recv_until(d, lambda m: m.get("t") in ("ok", "slow"))
    rest = [[x + i, y + 50, "r"] for i in range(2000)]
    await d.send(json.dumps({"t": "w", "id": 3, "e": rest}))
    slow = await recv_until(d, lambda m: m.get("t") in ("ok", "slow"))
    keep = slow.get("keep") if slow and slow.get("t") == "slow" and slow.get("id") == 3 else None
    check(keep is not None and 0 <= keep < 2000, f"切ったときは id と、処理した数 keep を返す（{slow}）")
    if keep is not None:
        before = await get_cell(d, x + keep - 1, y + 50) if keep > 0 else "r"
        after = await get_cell(d, x + keep, y + 50)
        check(before == "r" and after == "", f"keep 個目までは保存され、そこから先は保存されていない（{before!r}, {after!r}）")
        await asyncio.sleep(2000 / 400 + 0.5)  # 回復を待ってから、残りを送り直す
        await d.send(json.dumps({"t": "w", "id": 4, "e": rest[keep:]}))
        ok = await recv_until(d, lambda m: m.get("t") in ("ok", "slow"))
        check(ok == {"t": "ok", "id": 4}, f"待ってから送り直した残りは保存される（{ok}）")
        check(await get_cell(d, x + 1999, y + 50) == "r", "送り直した残りの最後のマスまで保存されている")

    print("書き込みの制限は 1人（IP）ごと", flush=True)
    ip = new_ip()
    e1, _ = await open_client(ip=ip)
    e2, _ = await open_client(ip=ip)
    other, _ = await open_client()
    await e1.send(json.dumps({"t": "w", "id": 1, "e": [[x + i % 1000, y + 60 + i // 1000, "s"] for i in range(6000)]}))
    await recv_until(e1, lambda m: m.get("t") in ("ok", "slow"))
    await e2.send(json.dumps({"t": "w", "id": 1, "e": [[x + i, y + 70, "t"] for i in range(1000)]}))
    r2 = await recv_until(e2, lambda m: m.get("t") in ("ok", "slow"))
    check(r2 is not None and r2.get("t") == "slow", f"同じ IP の別の接続（別のタブ）では、制限をすり抜けられない（{r2}）")
    await other.send(json.dumps({"t": "w", "id": 1, "e": [[x + i, y + 80, "u"] for i in range(1000)]}))
    r3 = await recv_until(other, lambda m: m.get("t") in ("ok", "slow"))
    check(r3 == {"t": "ok", "id": 1}, f"ほかの IP は、その影響を受けない（{r3}）")
    await e1.close()
    await e2.close()
    e3, _ = await open_client(ip=ip)
    await e3.send(json.dumps({"t": "w", "id": 1, "e": [[x + i, y + 90, "v"] for i in range(3000)]}))
    r4 = await recv_until(e3, lambda m: m.get("t") in ("ok", "slow"))
    check(r4 is not None and r4.get("t") == "slow", f"つなぎ直しても、制限は元に戻らない（{r4}）")
    await e3.close()
    await other.close()

    print("1つの IP から同時につなげる数", flush=True)
    ip = new_ip()
    many = []
    for _ in range(32):
        many.append((await open_client(ip=ip))[0])
    try:
        extra, _ = await open_client(ip=ip)
        await extra.close()
        check(False, "33 個目の接続を断る")
    except websockets.exceptions.InvalidStatus as e:
        check(e.response.status_code == 429, f"33 個目の接続を断る（{e.response.status_code}）")
    for ws in many:
        await ws.close()
    await asyncio.sleep(0.3)
    again, _ = await open_client(ip=ip)
    check(again.state.name == "OPEN", "切ったあとは、またつなげる")
    await again.close()

    print("範囲を指定した履歴（年表を軽くする）", flush=True)
    f, _ = await open_client()
    rx, ry = random.randint(10**6, 9 * 10**6), random.randint(10**6, 9 * 10**6)
    marks = [[rx, ry, "内"], [rx + 99, ry + 49, "隅"], [rx - 1, ry, "外"], [rx, ry + 50, "外"]]
    await f.send(json.dumps({"t": "w", "id": 1, "e": marks}))
    await recv_until(f, lambda m: m.get("t") in ("ok", "slow"))
    await f.send(json.dumps({"t": "h", "after": 0, "r": [rx, ry, rx + 99, ry + 49]}))
    h = await recv_until(f, lambda m: m.get("t") == "h", timeout=10)
    got = sorted((e[2] - rx, e[3] - ry, e[4]) for e in h["e"]) if h else None
    check(got == [(0, 0, "内"), (99, 49, "隅")], f"範囲の中の書き込みだけが返る（{got}）")
    await f.send(json.dumps({"t": "h", "after": 0, "r": [rx, ry, rx + 10**7, ry + 10**7]}))
    h = await recv_until(f, lambda m: m.get("t") == "h", timeout=10)
    check(h is not None and all(e[2] - rx < 4096 and e[3] - ry < 2048 for e in h["e"]), "広すぎる範囲は上限まで縮めて返す")
    await f.send(json.dumps({"t": "h", "after": 0, "r": "おかしな範囲"}))
    h = await recv_until(f, lambda m: m.get("t") == "h", timeout=10)
    check(h is not None and len(h["e"]) > 0, "範囲がおかしければ、今までどおり全部を返す（古いページと同じ）")

    print("切断（ログに残さない）", flush=True)
    g, _ = await open_client()
    g.transport.abort()  # 電波が切れたときのように、閉じる知らせなしに切る
    await asyncio.sleep(0.3)
    check(f.state.name == "OPEN", "ほかの接続が乱暴に切れても、サーバーは動き続ける")
    await f.close()

    for ws in (a, b, c, d):
        await ws.close()
    print(f"\n{'すべて OK' if not failures else f'失敗 {len(failures)} 件'}", flush=True)
    sys.exit(1 if failures else 0)


asyncio.run(main())
