"""world 掲示板のサーバー（WebSocket + SQLite）

- cells: いまの状態（1マス1行）
- edits: すべての書き込みの履歴（年表の再生に使う）
誰でも匿名で上書きできる。サーバーはマスの値を受け取って保存し、ほかの接続に配るだけ。

やりとり（JSON）
- {"t":"get","c":["cx,cy",...]} → {"t":"c","c":{"cx,cy":[[i,文字],...]}}
- {"t":"w","e":[[x,y,文字],...],"id":n} → 保存して、ほかの接続に {"t":"w","ts","e"} を配る。
  id があれば、全部保存したら {"t":"ok","id"}、速すぎて途中で切ったら {"t":"slow","id","keep"}
  （e の先頭から keep 個までは処理した。残りは処理していないので、画面側が送り直す）。
  id がない（古いページ）ときは、切ったときだけ {"t":"slow"}
- {"t":"h","after":id,"r":[x0,y0,x1,y1]} → 履歴を id 順に HISTORY_PAGE 件ずつ。r があればその範囲だけ
"""
import asyncio
import json
import os
import re
import sqlite3
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor

from websockets.asyncio.server import broadcast, serve
from websockets.exceptions import ConnectionClosed

PORT = int(os.environ.get("PORT", "8095"))
DB_PATH = os.environ.get("DB_PATH", "/data/world.db")
ALLOWED_ORIGINS = re.compile(os.environ.get(
    "ALLOWED_ORIGINS",
    # 公開しているサイト（oki.half-create.org。Cloudflare を通るので http でも開ける。前の wp041.github.io はそこへ転送される）と、手元・LAN
    r"^(https?://oki\.half-create\.org|https://wp041\.github\.io|http://(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3})(:\d+)?)$",
))
CHUNK_W, CHUNK_H = 32, 16
MAX_ABS = 10**9
MAX_CELL_LEN = 16          # 1マスの文字列の最大長（結合文字・絵文字の組み合わせ用）
MAX_CHUNKS_PER_GET = 300
HISTORY_PAGE = 20000
BUCKET_SIZE = 6000         # 一度に書けるマス数（大きめのAAの貼り付け）。1人（IP）ごと
BUCKET_RATE = 400          # 1秒あたりに回復するマス数
MAX_CONN_PER_IP = 32       # 1つの IP から同時につなげる数（同じ回線の家族・学校なども含むので多めに）
HISTORY_MAX_W, HISTORY_MAX_H = 4096, 2048  # 範囲を指定した履歴の、範囲の広さの上限（マス）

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
CREATE INDEX IF NOT EXISTS edits_yx ON edits(y, x);
""")

# 書き換えできない説明文（本家 YWOT の保護されたテキストと同じ扱い）。左上が (x, y)
README = (0, 0, [
    "掲示板（匿名）",
    "",
    "だれでも、どこにでも書けます。",
    "上から書けば消えます。",
    "ログは残り、振り返れます。",
])


WIDE_RANGES = (  # world.js の isWideRange と同じ
    (0x1100, 0x115F), (0x2E80, 0x303E), (0x3041, 0x33FF), (0x3400, 0x4DBF), (0x4E00, 0x9FFF),
    (0xA000, 0xA4CF), (0xAC00, 0xD7A3), (0xF900, 0xFAFF), (0xFE30, 0xFE4F), (0xFF00, 0xFF60),
    (0xFFE0, 0xFFE6), (0x1F000, 0x1FAFF), (0x20000, 0x3FFFD),
)


def char_width(g):
    """1マスの文字（結合文字などを含む）の幅。world.js の gWidth とほぼ同じ決まり:
    Shift_JIS の2バイト文字・東アジアの全角・絵文字は2マス、半角カナは1マス。
    world.js は絵文字を Unicode の Extended_Pictographic で見分けるが、Python の標準ではそれが使えないので、
    East Asian Width が全角のもので代わりにする（ほとんどの絵文字はこれに入る）。説明文の枠の大きさを決めるのに使う"""
    cp = ord(g[0])
    if 0xFF61 <= cp <= 0xFF9F:
        return 1
    if "\ufe0f" in g:  # 絵文字として表示する印
        return 2
    try:
        if len(g[0].encode("cp932")) == 2:
            return 2
    except UnicodeEncodeError:
        pass
    if any(a <= cp <= b for a, b in WIDE_RANGES):
        return 2
    return 2 if unicodedata.east_asian_width(g[0]) in "WF" else 1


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


class Bucket:
    """1人（IP）ごとの書き込みの量の制限。BUCKET_SIZE マスまで一度に書け、毎秒 BUCKET_RATE マス回復する。
    接続を切ってつなぎ直しても戻らないよう、切ったあともしばらく残す"""
    __slots__ = ("tokens", "last", "conns")

    def __init__(self):
        self.tokens, self.last, self.conns = float(BUCKET_SIZE), time.monotonic(), 0

    def refill(self):
        now = time.monotonic()
        self.tokens = min(float(BUCKET_SIZE), self.tokens + (now - self.last) * BUCKET_RATE)
        self.last = now
        return self.tokens


buckets = {}  # IP -> Bucket


tunnel_warned = False


def client_ip(headers, remote_address):
    """Cloudflare を通った接続は CF-Connecting-IP（Cloudflare が付け直すので偽れない）。
    LAN から直接つないだときは、接続元のアドレス"""
    global tunnel_warned
    ip = headers.get("CF-Connecting-IP")
    if ip:
        return ip
    addr = remote_address[0] if remote_address else "?"
    # Cloudflare Tunnel（cloudflared）は同じパソコンの中からつないでくる。そこから CF-Connecting-IP なしで来たら、
    # 全員が同じ1人として制限されてしまうので、ログで知らせる（1回だけ）
    if not tunnel_warned and (addr.startswith("127.") or addr.startswith("172.") or addr == "::1"):
        tunnel_warned = True
        print(f"注意: CF-Connecting-IP のない接続が {addr} から来ました。Cloudflare Tunnel を通った接続なら、"
              "全員が同じ1人として書き込みを制限されます", flush=True)
    return addr


def bucket_for(ip):
    b = buckets.get(ip)
    if b is None:
        if len(buckets) > 10000:  # 使われていない（満タンに戻った）ものを片付ける
            for k in [k for k, v in buckets.items() if v.conns == 0 and v.refill() >= BUCKET_SIZE]:
                del buckets[k]
        b = buckets[ip] = Bucket()
    return b


def take_cells(entries, avail):
    """entries の先頭から、正しいマスを avail 個まで取り出す。(cells, keep) を返す。
    keep は処理した entries の数（それより後ろは処理していない）。おかしなマスは数えずに捨てる"""
    cells = []
    for i, e in enumerate(entries):
        c = valid_cell(e)
        if c is None:
            continue
        if len(cells) >= avail:
            return cells, i
        cells.append(c)
    return cells, len(entries)


# 履歴（年表）の読み出しは件数が多いと時間がかかるので、別のスレッドで行う（その間もほかの人の書き込みを止めない）。
# WAL なので、読み出し中も書き込める
history_pool = ThreadPoolExecutor(max_workers=1)
history_local = threading.local()
INDEX_LIMIT = 50000  # 範囲の中の書き込みがこれより少なければ、索引で探して並べ替える


def read_history(after, rect):
    hdb = getattr(history_local, "db", None)
    if hdb is None:
        hdb = history_local.db = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    if rect is None:  # 全部（古いページ）
        return hdb.execute(
            "SELECT id, ts, x, y, ch FROM edits WHERE id > ? ORDER BY id LIMIT ?", (after, HISTORY_PAGE),
        ).fetchall()
    x0, y0, x1, y1 = rect
    # 範囲の中の書き込みが少なければ索引（edits_yx）で探す。多ければ id 順に全体をなめる（並べ替えが要らない）
    n = hdb.execute(
        "SELECT count(*) FROM edits INDEXED BY edits_yx WHERE y BETWEEN ? AND ? AND x BETWEEN ? AND ? AND id > ?",
        (y0, y1, x0, x1, after),
    ).fetchone()[0]
    how = "INDEXED BY edits_yx" if n <= INDEX_LIMIT else "NOT INDEXED"
    return hdb.execute(
        f"SELECT id, ts, x, y, ch FROM edits {how} WHERE id > ? AND y BETWEEN ? AND ? AND x BETWEEN ? AND ?"
        " ORDER BY id LIMIT ?",
        (after, y0, y1, x0, x1, HISTORY_PAGE),
    ).fetchall()


def parse_rect(r):
    """履歴の範囲 [x0, y0, x1, y1]。広すぎるときは左上から上限までに縮める"""
    if not isinstance(r, list) or len(r) != 4 or any(type(v) is not int or abs(v) > MAX_ABS for v in r):
        return None
    x0, y0, x1, y1 = r
    if x1 < x0 or y1 < y0:
        return None
    return x0, y0, min(x1, x0 + HISTORY_MAX_W - 1), min(y1, y0 + HISTORY_MAX_H - 1)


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
    if bucket_for(client_ip(request.headers, connection.remote_address)).conns >= MAX_CONN_PER_IP:
        return connection.respond(429, "too many connections\n")
    return None


async def handler(ws):
    bucket = bucket_for(client_ip(ws.request.headers, ws.remote_address))
    bucket.conns += 1
    clients.add(ws)
    try:
        await ws.send(dumps({"t": "p", "areas": PROTECTED}))  # つないだら最初に、書き換えできない範囲を知らせる
        send_count()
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
                entries = m.get("e")
                if not isinstance(entries, list):
                    entries = []
                wid = m.get("id")
                if type(wid) is not int:
                    wid = None
                cells, keep = take_cells(entries[:BUCKET_SIZE], int(bucket.refill()))
                if cells:
                    bucket.tokens -= len(cells)
                    ts = int(time.time() * 1000)
                    with db:
                        db.executemany("DELETE FROM cells WHERE y = ? AND x = ?",
                                       [(y, x) for x, y, ch in cells if ch == ""])
                        db.executemany("INSERT OR REPLACE INTO cells(x, y, ch) VALUES (?, ?, ?)",
                                       [c for c in cells if c[2] != ""])
                        db.executemany("INSERT INTO edits(ts, x, y, ch) VALUES (?, ?, ?, ?)",
                                       [(ts, x, y, ch) for x, y, ch in cells])
                    broadcast(clients - {ws}, dumps({"t": "w", "ts": ts, "e": [list(c) for c in cells]}))
                if keep < len(entries):  # 速すぎるので途中で切った
                    await ws.send(dumps({"t": "slow", "id": wid, "keep": keep} if wid is not None else {"t": "slow"}))
                elif wid is not None:
                    await ws.send(dumps({"t": "ok", "id": wid}))

            elif t == "h":  # 履歴（年表用）
                after = m.get("after", 0)
                if type(after) is not int:
                    after = 0
                # r があれば、いま見ている場所だけ。なければ全部（古いページ）
                rows = await asyncio.get_running_loop().run_in_executor(
                    history_pool, read_history, after, parse_rect(m.get("r")))
                await ws.send(dumps({"t": "h", "e": rows, "more": len(rows) == HISTORY_PAGE}))
    except ConnectionClosed:
        pass  # 切断はふつうのこと（スマホの電波が切れた、タブを閉じた）。ログに残さない
    finally:
        bucket.conns -= 1
        clients.discard(ws)
        send_count()


async def main():
    async with serve(handler, "0.0.0.0", PORT, process_request=process_request,
                     max_size=2 * 1024 * 1024, ping_interval=30, ping_timeout=30) as server:
        print(f"world server on :{PORT}, db={DB_PATH}", flush=True)
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
