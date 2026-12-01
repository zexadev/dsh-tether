# tmp_test_out/ 里两组截图逐像素比(在仓库根下跑):uv run --python 3.13 --with pillow scripts/app-test/diff.py 前缀A 前缀B
# 每张报:最大的通道差、差超过 1 的像素有多少;有差的话另存一张标出位置的图
import sys, glob, os
from PIL import Image, ImageChops
a, b = sys.argv[1], sys.argv[2]
worst = 0
for pa in sorted(glob.glob(f'tmp_test_out/{a}_*.png')):
    name = os.path.basename(pa)[len(a) + 1:]
    pb = f'tmp_test_out/{b}_{name}'
    if not os.path.exists(pb):
        print(name, 'MISSING in', b); continue
    ia, ib = Image.open(pa).convert('RGB'), Image.open(pb).convert('RGB')
    if ia.size != ib.size:
        print(name, 'SIZE', ia.size, ib.size); continue
    diff = ImageChops.difference(ia, ib)
    mx = max(mx for _, mx in diff.getextrema())
    big = sum(1 for px in diff.getdata() if max(px) > 1)
    worst = max(worst, mx)
    print(f'{name:28s} max channel diff {mx:3d}   pixels differing by more than 1: {big}')
    if big:
        diff.point(lambda v: min(255, v * 40)).save(f'tmp_test_out/diff_{name}')
print('worst', worst)
