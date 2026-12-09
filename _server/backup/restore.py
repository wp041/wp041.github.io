#!/usr/bin/env python3
"""掲示板のバックアップ（GitHub の world-board-backup）から、サーバーの world.db を作り直す

  python3 restore.py <バックアップのフォルダ> <作る world.db>

- edits/*.tsv（日ごと。前の月ごとのファイルも読める）を入れて、履歴（年表）を戻す
- cells.tsv を入れて、盤面を戻す（書き出した時点の盤面。履歴と同じ時点で書き出している）
- 作る DB がもうあるときは、上書きせずに止まる

できた world.db を自宅サーバーの ~/world-server/data/ に置き（-wal と -shm は消す）、docker compose restart。
自宅サーバーでは world-backup-verify が週1回これで作り直し、本番と照らし合わせている。
"""
import glob
import json
import os
import sqlite3
import sys

# server.py と同じ形
SCHEMA = """
CREATE TABLE cells(
  x INTEGER NOT NULL, y INTEGER NOT NULL, ch TEXT NOT NULL,
  PRIMARY KEY (y, x)
) WITHOUT ROWID;
CREATE TABLE edits(
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL,
  x INTEGER NOT NULL, y INTEGER NOT NULL, ch TEXT NOT NULL
);
CREATE INDEX edits_yx ON edits(y, x);
"""


def read_tsv(path, columns):
    """1行目が見出しの TSV。最後の列は JSON 文字列（タブや改行は JSON の中で \\t \\n になっているので、そのまま区切れる）"""
    with open(path, encoding="utf-8", newline="\n") as f:
        head = f.readline().rstrip("\n").split("\t")
        if head != columns:
            raise SystemExit(f"{path}: 見出しが {head}（{columns} のはず）")
        for n, line in enumerate(f, 2):
            parts = line.rstrip("\n").split("\t")
            if len(parts) != len(columns):
                raise SystemExit(f"{path}:{n}: 列の数がおかしい: {line!r}")
            ch = json.loads(parts[-1])
            if not isinstance(ch, str):
                raise SystemExit(f"{path}:{n}: 文字が文字列でない: {line!r}")
            yield [int(v) for v in parts[:-1]] + [ch]


def main():
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    src, dst = sys.argv[1], sys.argv[2]
    if os.path.exists(dst):
        raise SystemExit(f"{dst} はもうあります（上書きしません）")
    paths = sorted(glob.glob(os.path.join(src, "edits", "*.tsv")))
    if not paths or not os.path.exists(os.path.join(src, "cells.tsv")):
        raise SystemExit(f"{src} に edits/*.tsv と cells.tsv がありません")
    db = sqlite3.connect(dst)
    db.executescript(SCHEMA)
    with db:
        for path in paths:
            # 同じ id が2つのファイルにあっても（月ごとから日ごとへの切り替えの途中など）、1件として入れる
            db.executemany("INSERT OR IGNORE INTO edits(id, ts, x, y, ch) VALUES (?, ?, ?, ?, ?)",
                           read_tsv(path, ["id", "ts", "x", "y", "ch"]))
        db.executemany("INSERT INTO cells(x, y, ch) VALUES (?, ?, ?)",
                       read_tsv(os.path.join(src, "cells.tsv"), ["x", "y", "ch"]))
    edits, first, last = db.execute("SELECT count(*), min(id), max(id) FROM edits").fetchone()
    cells = db.execute("SELECT count(*) FROM cells").fetchone()[0]
    db.execute("PRAGMA journal_mode=WAL")  # server.py と同じ
    db.close()
    print(f"作り直しました: {dst}（履歴 {edits:,} 件: id {first}〜{last}、盤面 {cells:,} マス、ファイル {len(paths)} 個）")


if __name__ == "__main__":
    main()
