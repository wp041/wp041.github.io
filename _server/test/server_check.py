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


async def open_client(origin=ORIGIN):
    ws = await connect(URL, origin=origin, max_size=8 * 1024 * 1024)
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
    for origin, label in [(None, "Origin なし"), ("https://evil.example", "知らないサイト")]:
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

    print("書き込みの速さの制限", flush=True)
    c, _ = await open_client()
    base_y = y + 10
    burst = [[x + i % 1000, base_y + i // 1000, "z"] for i in range(6000)]
    await c.send(json.dumps({"t": "w", "e": burst}))
    slow = await recv_until(c, lambda m: m.get("t") == "slow", timeout=1.0)
    check(slow is None, "一度に 6,000 マスまでは受け付ける")
    await c.send(json.dumps({"t": "w", "e": [[x + i, base_y + 10, "y"] for i in range(3000)]}))
    slow = await recv_until(c, lambda m: m.get("t") == "slow", timeout=2.0)
    check(slow is not None, "続けて書きすぎると「速すぎる」と知らせる")

    for ws in (a, b, c):
        await ws.close()
    print(f"\n{'すべて OK' if not failures else f'失敗 {len(failures)} 件'}", flush=True)
    sys.exit(1 if failures else 0)


asyncio.run(main())
