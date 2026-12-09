"""world 掲示板のサーバー（WebSocket + SQLite）

- cells: いまの状態（1マス1行）
- edits: すべての書き込みの履歴（年表の再生に使う）
誰でも匿名で上書きできる。サーバーはマスの値を受け取って保存し、ほかの接続に配るだけ。
"""
import asyncio
import json
import os
import re
import sqlite3
import time
import unicodedata

from websockets.asyncio.server import broadcast, serve

PORT = int(os.environ.get("PORT", "8095"))
DB_PATH = os.environ.get("DB_PATH", "/data/world.db")
ALLOWED_ORIGINS = re.compile(os.environ.get(
    "ALLOWED_ORIGINS",
    r"^(https://wp041\.github\.io|http://(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3})(:\d+)?)$",
))
CHUNK_W, CHUNK_H = 32, 16
MAX_ABS = 10**9
MAX_CELL_LEN = 16          # 1マスの文字列の最大長（結合文字・絵文字の組み合わせ用）
MAX_CHUNKS_PER_GET = 300
HISTORY_PAGE = 20000
BUCKET_SIZE = 6000         # 一度に書けるマス数（大きめのAAの貼り付け）
BUCKET_RATE = 400          # 1秒あたりに回復するマス数

db = sqlite3.connect(DB_PATH)
db.execute("PRAGMA journal_mode=WAL")
db.execute("PRAGMA synchronous=NORMAL")
db.executescript("""
CREATE TABLE IF NOT EXISTS cells(
  x INTEGER NOT NULL, y INTEGER NOT NULL, ch TEXT NOT NULL,
  PRIMARY KEY (y, x)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS edits(
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL,
  x INTEGER NOT NULL, y INTEGER NOT NULL, ch TEXT NOT NULL
);
""")

# 書き換えできない説明文（本家 YWOT の保護されたテキストと同じ扱い）。左上が (x, y)
README = (0, 0, [
    "掲示板",
    "",
    "だれでも、どこにでも書けます。",
    "上から書けば消えます。",
    "書いたものはすべて残り、",
    "右上の「年表」で振り返れます。",
])


def char_width(ch):
    """クライアント（world.js の gWidth）と同じ決まり: Shift_JIS の2バイト文字と東アジアの全角は2マス"""
    cp = ord(ch)
    if 0xFF61 <= cp <= 0xFF9F:
        return 1
    try:
        if len(ch.encode("cp932")) == 2:
            return 2
    except UnicodeEncodeError:
        pass
    return 2 if unicodedata.east_asian_width(ch) in "WF" else 1


def make_area(x, y, lines, pad=1):
    """文字の範囲は (x, y, w, h)。枠線を引くので、その周り pad マスも保護する"""
    w = max(sum(char_width(c) for c in line) for line in lines)
    return {"x": x, "y": y, "w": w, "h": len(lines), "pad": pad, "lines": lines}


def area_rect(a):
    p = a["pad"]
    return a["x"] - p, a["y"] - p, a["x"] + a["w"] + p - 1, a["y"] + a["h"] + p - 1


PROTECTED = [make_area(*README)]


def is_protected(x, y):
    for a in PROTECTED:
        x0, y0, x1, y1 = area_rect(a)
        if x0 <= x <= x1 and y0 <= y <= y1:
            return True
    return False


# 保護する前に書かれていたものは消す（履歴には残る）
with db:
    for a in PROTECTED:
        x0, y0, x1, y1 = area_rect(a)
        db.execute("DELETE FROM cells WHERE y BETWEEN ? AND ? AND x BETWEEN ? AND ?", (y0, y1, x0, x1))


clients = set()


def valid_cell(e):
    if not isinstance(e, list) or len(e) != 3:
        return None
    x, y, ch = e
    if type(x) is not int or type(y) is not int or abs(x) > MAX_ABS or abs(y) > MAX_ABS:
        return None
    if not isinstance(ch, str) or len(ch) > MAX_CELL_LEN:
        return None
    # 制御文字は全角の右半分の印 \x01 だけ許す
    if ch != "\x01" and any(ord(c) < 0x20 or 0x7F <= ord(c) < 0xA0 for c in ch):
        return None
    if is_protected(x, y):
        return None
    return (x, y, ch)


def parse_chunk_key(k):
    if not isinstance(k, str):
        return None
    m = re.fullmatch(r"(-?\d{1,9}),(-?\d{1,9})", k)
    return (int(m[1]), int(m[2])) if m else None


def dumps(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def send_count():
    broadcast(clients, dumps({"t": "n", "n": len(clients)}))


def process_request(connection, request):
    if request.path == "/health":
        return connection.respond(200, "ok\n")
    origin = request.headers.get("Origin")
    if origin is None or not ALLOWED_ORIGINS.match(origin):
        return connection.respond(403, "forbidden\n")
    return None


async def handler(ws):
    clients.add(ws)
    await ws.send(dumps({"t": "p", "areas": PROTECTED}))
    send_count()
    tokens, last = float(BUCKET_SIZE), time.monotonic()
    try:
        async for raw in ws:
            try:
                m = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(m, dict):
                continue
            t = m.get("t")

            if t == "get":  # チャンクの中身を返す
                out = {}
                for k in (m.get("c") or [])[:MAX_CHUNKS_PER_GET]:
                    p = parse_chunk_key(k)
                    if not p:
                        continue
                    cx, cy = p
                    x0, y0 = cx * CHUNK_W, cy * CHUNK_H
                    rows = db.execute(
                        "SELECT x, y, ch FROM cells WHERE y BETWEEN ? AND ? AND x BETWEEN ? AND ?",
                        (y0, y0 + CHUNK_H - 1, x0, x0 + CHUNK_W - 1),
                    ).fetchall()
                    out[k] = [[(y - y0) * CHUNK_W + (x - x0), ch] for x, y, ch in rows]
                await ws.send(dumps({"t": "c", "c": out}))

            elif t == "w":  # 書き込み
                now = time.monotonic()
                tokens = min(BUCKET_SIZE, tokens + (now - last) * BUCKET_RATE)
                last = now
                cells = [c for c in map(valid_cell, (m.get("e") or [])[:BUCKET_SIZE]) if c]
                if len(cells) > tokens:
                    cells = cells[:int(tokens)]
                    await ws.send(dumps({"t": "slow"}))
                if not cells:
                    continue
                tokens -= len(cells)
                ts = int(time.time() * 1000)
                with db:
                    db.executemany("DELETE FROM cells WHERE y = ? AND x = ?",
                                   [(y, x) for x, y, ch in cells if ch == ""])
                    db.executemany("INSERT OR REPLACE INTO cells(x, y, ch) VALUES (?, ?, ?)",
                                   [c for c in cells if c[2] != ""])
                    db.executemany("INSERT INTO edits(ts, x, y, ch) VALUES (?, ?, ?, ?)",
                                   [(ts, x, y, ch) for x, y, ch in cells])
                broadcast(clients - {ws}, dumps({"t": "w", "ts": ts, "e": [list(c) for c in cells]}))

            elif t == "h":  # 履歴（年表用）
                after = m.get("after", 0)
                if type(after) is not int:
                    after = 0
                rows = db.execute(
                    "SELECT id, ts, x, y, ch FROM edits WHERE id > ? ORDER BY id LIMIT ?",
                    (after, HISTORY_PAGE),
                ).fetchall()
                await ws.send(dumps({"t": "h", "e": rows, "more": len(rows) == HISTORY_PAGE}))
    finally:
        clients.discard(ws)
        send_count()


async def main():
    async with serve(handler, "0.0.0.0", PORT, process_request=process_request,
                     max_size=2 * 1024 * 1024, ping_interval=30, ping_timeout=30) as server:
        print(f"world server on :{PORT}, db={DB_PATH}", flush=True)
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
