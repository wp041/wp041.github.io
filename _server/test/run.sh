#!/usr/bin/env bash
# 掲示板のテストを1回で行う
#   1) サイトを作り直す（失敗したらそこで止める。古い _site のままテストしない）
#   2) 作り直した _site を、全ブラウザ・全画面のシナリオで動かす（browser-check.mjs）
#   3) スクリーンショットの一覧画像を作る（out/sheet.png）
# 使い方: _server/test/run.sh [--only chromium-desktop,webkit-iphone] [シナリオ…]
# 書き込み先は試し用サーバー（ws://192.168.10.14:8096）。本番には書き込まない。
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="$HERE/out"
mkdir -p "$OUT"

cd "$ROOT"
echo "サイトを作り直しています…"
# bundle は WindowsApps にある壊れた写しが先に見つかることがあるので、ruby から呼ぶ
if ! ruby -S bundle exec jekyll build > "$OUT/build.log" 2>&1; then
  cat "$OUT/build.log"
  echo "サイトの作り直しに失敗しました。テストは行いません。" >&2
  exit 1
fi
# テストするのが、いま手元にある world.js そのものであることを確かめる
if ! cmp -s assets/js/world.js _site/assets/js/world.js; then
  echo "_site の world.js が手元のものと違います（作り直しに失敗？）" >&2
  exit 1
fi

cd "$HERE"
[ -d node_modules/playwright ] || npm ci --no-audit --no-fund
rm -rf "$OUT/shots"
node browser-check.mjs --site "$ROOT/_site" --out "$OUT/shots" "$@"
status=$?
python contact-sheet.py "$OUT/shots" "$OUT/sheet.png" || true
echo "スクリーンショット: $OUT/shots/（一覧: $OUT/sheet.png）"
exit $status
