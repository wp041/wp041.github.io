"""browser-check.mjs のスクリーンショットを1枚の一覧画像にまとめる（目で確かめやすくするため）

  python contact-sheet.py <shots フォルダ> <出力 PNG>

results.json の順に並べ、枠の色で結果を示す（緑: OK、赤: FAIL、黄: 既知の問題）。
"""
import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw

shots, out = Path(sys.argv[1]), Path(sys.argv[2])
results = json.loads((shots / "results.json").read_text(encoding="utf-8"))
BOX, PAD, LABEL, COLS = 300, 8, 18, 6
COLOR = {"OK": (40, 160, 60), "FAIL": (220, 30, 30), "既知": (230, 170, 0)}

tiles = []
for r in results:
    path = shots / f"{r['profile']}--{r['scenario']}.png"
    tiles.append((r, Image.open(path).convert("RGB") if path.exists() else None))

rows = (len(tiles) + COLS - 1) // COLS
sheet = Image.new("RGB", (COLS * (BOX + PAD) + PAD, rows * (BOX + LABEL + PAD) + PAD), (255, 255, 255))
draw = ImageDraw.Draw(sheet)
for i, (r, img) in enumerate(tiles):
    x = PAD + (i % COLS) * (BOX + PAD)
    y = PAD + (i // COLS) * (BOX + LABEL + PAD)
    status = r["status"].split("（")[0]
    color = COLOR.get(status, (40, 160, 60))
    if img:
        img.thumbnail((BOX - 4, BOX - 4))
        sheet.paste(img, (x + 2 + (BOX - 4 - img.width) // 2, y + 2 + (BOX - 4 - img.height) // 2))
    draw.rectangle([x, y, x + BOX - 1, y + BOX - 1], outline=color, width=2)
    ascii_status = {"OK": "OK", "FAIL": "FAIL", "既知": "KNOWN"}.get(status, "OK")
    draw.text((x + 2, y + BOX + 3), f"{ascii_status}  {r['profile']} / {r['scenario']}", fill=color)
sheet.save(out)
print(f"{out} ({len(tiles)} 枚)")
