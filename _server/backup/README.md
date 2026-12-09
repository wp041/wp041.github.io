# 掲示板（wp041.github.io/yourworldoftext/）のバックアップ

自宅サーバーの `world-backup.timer` が1時間ごとに書き出している。

- `edits/YYYY-MM-DD.tsv` … 書き込みの履歴（日本時間の日ごと）。列は `id ts x y ch`
  - `ts` は UNIX 時刻（ミリ秒）
  - `ch` は JSON 文字列。`""` は消去、`"\u0001"` は全角文字の右半分のマス
  - 2026-12-10 より前は、月ごとのファイル（`edits/YYYY-MM.tsv`）だった。git の履歴に残っている
- `cells.tsv` … 書き出した時点の盤面（`x y ch`）。履歴と同じ時点で書き出している
- `restore.py` … このフォルダから、サーバーの `world.db` を作り直すスクリプト

## 復元

```sh
python3 restore.py . world.db
```

できた `world.db` を自宅サーバーの `~/world-server/data/` に置き（`world.db-wal` と `world.db-shm` は消す）、
`~/world-server` で `docker compose restart`。

自宅サーバーの `world-backup-verify.timer` が週1回（日曜の 13:47。自宅サーバーの時計は UTC なので、設定は 04:47）、GitHub からこのバックアップを取ってきて
`restore.py` で作り直し、本番の DB と照らし合わせている。結果は `journalctl --user -u world-backup-verify`。

DB まるごとのスナップショット（1日1回、30日分）は、自宅サーバーの `/mnt/backup/world/` にもある。

## 自宅サーバーへの入れ方（スクリプトを直したとき）

元はサイトのリポジトリ（wp041.github.io）の `_server/backup/` にある。

```sh
cp world-backup world-backup-verify ~/.local/bin/ && cp restore.py ~/.local/bin/world-restore
cp world-backup*.service world-backup*.timer ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now world-backup.timer world-backup-verify.timer
cp README.md restore.py ~/world-backup-repo/   # このバックアップにも入れておく（サイトのリポジトリがなくても復元できるように）
```
