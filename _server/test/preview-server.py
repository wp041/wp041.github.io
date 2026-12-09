#!/usr/bin/env python3
# LAN の試し用ページを出す小さなサーバー（preview.sh が自宅サーバーに置いて動かす）
#   python3 preview-server.py <置き場所> <ポート>
# スマホが古いページを覚えたままにならないよう、どのファイルも「保存しない」（no-store）で返す。
# 置き場所はリクエストのたびに名前から開くので、中身を入れ替えても動かし直さなくてよい
import functools
import http.server
import sys

root, port = sys.argv[1], int(sys.argv[2])


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


http.server.ThreadingHTTPServer(('', port), functools.partial(Handler, directory=root)).serve_forever()
