# 掲示板（wp041.github.io/yourworldoftext/）のバックアップ

自宅サーバーの `world-backup.timer` が1時間ごとに書き出している。

- `edits/YYYY-MM.tsv` … 全書き込みの履歴（日本時間の月ごと）。列は `id ts x y ch`
  - `ts` は UNIX 時刻（ミリ秒）
  - `ch` は JSON 文字列。`""` は消去、`"\u0001"` は全角文字の右半分のマス
- `cells.tsv` … 書き出した時点の盤面（`x y ch`）

## 復元

`edits` をすべて id 順に流し込めば、履歴（年表）も盤面も元に戻る。

```python
import csv, glob, json, sqlite3
db = sqlite3.connect("world.db")
db.executescript(open("schema.sql").read())  # server.py の CREATE TABLE 文
for path in sorted(glob.glob("edits/*.tsv")):
    for r in csv.DictReader(open(path, encoding="utf-8"), delimiter="\t"):
        x, y, ch = int(r["x"]), int(r["y"]), json.loads(r["ch"])
        db.execute("INSERT INTO edits(id, ts, x, y, ch) VALUES (?, ?, ?, ?, ?)", (int(r["id"]), int(r["ts"]), x, y, ch))
        if ch: db.execute("INSERT OR REPLACE INTO cells(x, y, ch) VALUES (?, ?, ?)", (x, y, ch))
        else: db.execute("DELETE FROM cells WHERE y = ? AND x = ?", (y, x))
db.commit()
```

できた `world.db` を自宅サーバーの `~/world-server/data/` に置いて `docker compose restart`。

DB まるごとのスナップショット（1日1回、30日分）は自宅サーバーの `/mnt/backup/world/` にもある。
