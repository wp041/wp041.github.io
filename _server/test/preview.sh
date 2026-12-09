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
# 動いている試し用ページのサーバー（前の版の python3 -m http.server も含む）
PROCS="'^python3 .*preview-server\.py|^python3 -m http\.server 4000'"

if [ "${1:-}" = "--stop" ]; then
  "$SSH" -o BatchMode=yes "$HOST" "pkill -f $PROCS || true; rm -rf $DIR ~/world-server-test/preview.log ~/world-server-test/preview-server.py"
  echo "試し用ページを止めました"
  exit 0
fi

cd "$ROOT"
ruby -S bundle exec jekyll build > /dev/null 2>&1 || { echo "サイトの作り直しに失敗しました" >&2; exit 1; }
cmp -s assets/js/world.js _site/assets/js/world.js || { echo "_site の world.js が手元のものと違います" >&2; exit 1; }
# 置き場所の中身だけを入れ替える（置き場所そのものは消さない）
tar cf - -C _site . | "$SSH" -o BatchMode=yes "$HOST" "mkdir -p $DIR && find $DIR -mindepth 1 -delete && tar xf - -C $DIR"
"$SSH" -o BatchMode=yes "$HOST" "cat > ~/world-server-test/preview-server.py" < "$HERE/preview-server.py"
# 前の版のサーバー（python3 -m http.server）が動いていれば止める。新しいほうが止まっていれば起動する
"$SSH" -o BatchMode=yes "$HOST" "pkill -f '^python3 -m http\.server 4000' || true; pgrep -f '^python3 .*preview-server\.py' > /dev/null || (setsid nohup python3 ~/world-server-test/preview-server.py $DIR 4000 > ~/world-server-test/preview.log 2>&1 < /dev/null &)"
sleep 1
code=$(curl -s -o /dev/null -w '%{http_code}' http://192.168.10.14:4000/yourworldoftext/)
[ "$code" = "200" ] || { echo "試し用ページが開けません（$code）" >&2; exit 1; }
# 置いた world.js が手元のものと同じか（古いものが返ってこないか）
curl -s http://192.168.10.14:4000/assets/js/world.js | cmp -s - assets/js/world.js || { echo "試し用ページの world.js が手元のものと違います" >&2; exit 1; }
echo "試し用ページ: http://192.168.10.14:4000/yourworldoftext/  （試し用サーバーにつながる。本番には書き込まない）"
