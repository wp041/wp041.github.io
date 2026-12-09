#!/usr/bin/env bash
# 作り直した _site を、自宅サーバーの LAN 用の試し用ページ（http://192.168.10.14:4000/）に置く
# 家の Wi-Fi のスマホ・タブレットで確かめるため。http のページなので、つながるのは試し用サーバー（:8096）
#   _server/test/preview.sh          … 作り直してから置く
#   _server/test/preview.sh --stop   … 試し用ページを止めて片付ける
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SSH="${SSH:-/c/Windows/System32/OpenSSH/ssh.exe}"
HOST="${HOST:-okiko@192.168.10.14}"
DIR='~/world-server-test/preview'

if [ "${1:-}" = "--stop" ]; then
  "$SSH" -o BatchMode=yes "$HOST" "pkill -f '^python3 -m http.server 4000' || true; rm -rf $DIR ~/world-server-test/preview.log"
  echo "試し用ページを止めました"
  exit 0
fi

cd "$ROOT"
ruby -S bundle exec jekyll build > /dev/null 2>&1 || { echo "サイトの作り直しに失敗しました" >&2; exit 1; }
cmp -s assets/js/world.js _site/assets/js/world.js || { echo "_site の world.js が手元のものと違います" >&2; exit 1; }
tar cf - -C _site . | "$SSH" -o BatchMode=yes "$HOST" "rm -rf $DIR && mkdir -p $DIR && tar xf - -C $DIR"
# すでに動いていればそのまま（中身は差し替え済み）。止まっていれば起動する
"$SSH" -o BatchMode=yes "$HOST" "pgrep -f '^python3 -m http.server 4000' > /dev/null || (cd $DIR && setsid nohup python3 -m http.server 4000 > ../preview.log 2>&1 < /dev/null &)"
sleep 1
code=$(curl -s -o /dev/null -w '%{http_code}' http://192.168.10.14:4000/yourworldoftext/)
[ "$code" = "200" ] || { echo "試し用ページが開けません（$code）" >&2; exit 1; }
echo "試し用ページ: http://192.168.10.14:4000/yourworldoftext/  （試し用サーバーにつながる。本番には書き込まない）"
