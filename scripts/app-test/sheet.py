# 把 tmp_test_out/ 里的几张截图横着拼成一张(在仓库根下跑):
# uv run --python 3.13 --with pillow scripts/app-test/sheet.py 输出名 缩放 图1 图2 …
import sys
from PIL import Image, ImageDraw
out, scale, names = sys.argv[1], float(sys.argv[2]), sys.argv[3:]
tiles = []
for n in names:
    im = Image.open(f'tmp_test_out/{n}.png').convert('RGB')
    tiles.append((n, im.resize((round(im.width * scale), round(im.height * scale)), Image.LANCZOS)))
pad, cap = 8, 16
w = sum(t[1].width for t in tiles) + pad * (len(tiles) + 1)
h = max(t[1].height for t in tiles) + cap + pad * 2
sheet = Image.new('RGB', (w, h), (120, 120, 126))
d = ImageDraw.Draw(sheet)
x = pad
for n, im in tiles:
    d.text((x + 2, pad), n, fill=(255, 255, 255))
    sheet.paste(im, (x, pad + cap))
    x += im.width + pad
sheet.save(f'tmp_test_out/{out}.png')
print(out, sheet.size)
