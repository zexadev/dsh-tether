// 电脑端那份二维码编码器对不对:编出来的方阵画成图,用手机端认码的那个库(jsQR)认回来,要和原文一字不差。
// node scripts/app-test/qr-check.mjs [源文件,默认 index.js]
import { loadEncoder, loadEncoderForcing, draw, decode, shrink } from './qr-lib.mjs'
const qrMatrix = loadEncoder(process.argv[2])
let pass = 0, fail = 0
const ok = (name, cond, extra) => { if (cond) pass++; else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)) } }
let seed = 7
const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
const hex = (n) => Array.from({ length: n }, () => '0123456789abcdef'[rnd(16)]).join('')
const digits = (n) => Array.from({ length: n }, () => '0123456789'[rnd(10)]).join('')

// 配对码那一整行:64 位十六进制的主机 ID + # + 六位数,71 个字符
const lines = Array.from({ length: 200 }, () => hex(64) + '#' + digits(6))
let versions = new Set()
for (const line of lines) {
  const m = qrMatrix(line)
  versions.add(m.version)
  const back = decode(draw(m, { W: 480, H: 480, size: 320 }))
  if (back !== line) { ok('pairing line round trip', false, { line, back }); break }
}
ok('200 pairing lines round trip', fail === 0)
ok('pairing lines are version 5 (37 modules)', versions.size === 1 && versions.has(5), [...versions])
// 八种掩码各强制用一遍:按罚分挑的话配对码只挑得到其中几种,别的几种公式写错了也发现不了
for (let mask = 0; mask < 8; mask++) {
  const forced = loadEncoderForcing(mask, process.argv[2])
  const bad = lines.slice(0, 40).find((line) => { const m = forced(line); return m.mask !== mask || decode(draw(m, { W: 480, H: 480, size: 320 })) !== line })
  ok('mask ' + mask + ' forced: 40 lines round trip', bad === undefined, bad)
}

// 各个版本的容量边界:字节模式、M 级,版本 1–10 能放 14 / 26 / 42 / 62 / 84 / 106 / 122 / 152 / 180 / 213 个字节
const CAP = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213]
CAP.forEach((cap, k) => {
  for (const len of [cap, cap + 1]) {
    if (len > 213) { ok('over capacity returns null', qrMatrix('x'.repeat(len)) === null); continue }
    const text = Array.from({ length: len }, () => 'abcdefghijklmnopqrstuvwxyz0123456789#:/._-'[rnd(42)]).join('')
    const m = qrMatrix(text)
    const want = len === cap ? k + 1 : k + 2
    ok(`${len} bytes -> version ${want}`, m && m.version === want && m.length === want * 4 + 17, m && m.version)
    ok(`${len} bytes round trip`, decode(draw(m, { W: 640, H: 640, size: 480 })) === text)
  }
})
// 非 ASCII、空串、单个字符
for (const text of ['', 'a', '中文也行 ✓', 'https://github.com/zexadev/dsh-tether', ' leading and trailing ']) {
  const m = qrMatrix(text)
  ok('round trip ' + JSON.stringify(text), decode(draw(m, { W: 480, H: 480, size: 320 })) === text, decode(draw(m, { W: 480, H: 480, size: 320 })))
}
// 拍出来的样子:小一点、歪一点、糊一点、带噪点。页面里是两个大小轮着认(原大小、缩一半),这里照这个办法:
// 两个里有一个认得回来就算过。最后记下各是哪个大小认出来的——两个大小各有对方认不出的图,少了哪个都不行
const line = lines[0], m = qrMatrix(line)
const shots = {
  'small (200px in a 720 frame)': { W: 720, H: 720, size: 200 },
  'tiny (140px in a 720 frame)': { W: 720, H: 720, size: 140 },
  'rotated 12°': { W: 720, H: 720, size: 300, rotate: 12 },
  'rotated 45°': { W: 720, H: 720, size: 300, rotate: 45 },
  'upside down': { W: 720, H: 720, size: 300, rotate: 180 },
  'blurred': { W: 720, H: 720, size: 300, blur: 2 },
  'noisy ±20': { W: 720, H: 720, size: 300, noise: 20, rotate: 6 },
  'noisy ±25': { W: 720, H: 720, size: 300, noise: 25, rotate: 6 },
  'low contrast': { W: 720, H: 720, size: 300, dark: 70, light: 170, bg: 110 },
  'small + rotated + blurred + noisy': { W: 720, H: 720, size: 220, rotate: 8, blur: 1, noise: 18 },
  'off centre': { W: 720, H: 720, size: 260, cx: 250, cy: 470 },
}
const by = { full: [], half: [] }
for (const [name, opt] of Object.entries(shots)) {
  const pic = draw(m, opt), full = decode(pic) === line, half = decode(shrink(pic, 2)) === line
  ok('camera-like: ' + name, full || half)
  if (full && !half) by.full.push(name)
  if (half && !full) by.half.push(name)
}
ok('some pictures are only read at full size', by.full.length > 0, by)
ok('some pictures are only read at half size', by.half.length > 0, by)
console.log('only at full size:', by.full.join(', ') || '-', '| only at half size:', by.half.join(', ') || '-')
console.log(`pass ${pass}  fail ${fail}`)
process.exitCode = fail ? 1 : 0
