// 二维码相关的测试工具:
//   取出电脑端插件(index.js 的注入脚本)里那份自己写的编码器(qrMatrix),把方阵画成灰度图 / 假摄像头能放的 Y4M 文件,用 jsQR 认回来。
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
import { ROOT } from './paths.mjs'
export { ROOT }
export const jsQR = require(ROOT + 'app/ui/vendor/jsQR.js')

/** 从源文件里把 qrMatrix 这个函数整段取出来(按花括号配对),返回它的源码 */
export function encoderSource(file = ROOT + 'index.js') {
  const src = readFileSync(file, 'utf8')
  const start = src.indexOf('function qrMatrix(')
  if (start < 0) throw new Error('qrMatrix not found in ' + file)
  let depth = 0, i = src.indexOf('{', start)
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}' && --depth === 0) break
  }
  return src.slice(start, i + 1)
}
/** 求值成能调的函数 */
export function loadEncoder(file) { return new Function(encoderSource(file) + '\nreturn qrMatrix')() }
/**
 * 同一份编码器,但不按罚分挑掩码,强制用指定的那一种(核对八种掩码的公式和格式信息用:
 * 平时按罚分挑,配对码这种内容只挑得到其中几种,剩下的永远走不到)。靠改写源码里选定掩码的那一句,那句不在了就报错。
 */
export function loadEncoderForcing(mask, file) {
  const marker = 'masked(best); format(best)', src = encoderSource(file)
  if (src.split(marker).length !== 2) throw new Error('the line that applies the chosen mask is gone: ' + marker)
  return new Function(src.replace(marker, 'best = ' + mask + '; ' + marker) + '\nreturn qrMatrix')()
}
/** 每 k×k 个像素平均成一个(页面里缩小了再认的那一步) */
export function shrink({ W, H, img }, k) {
  const w = Math.floor(W / k), h = Math.floor(H / k), out = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let sum = 0
    for (let dy = 0; dy < k; dy++) for (let dx = 0; dx < k; dx++) sum += img[(y * k + dy) * W + x * k + dx]
    out[y * w + x] = Math.round(sum / (k * k))
  }
  return { W: w, H: h, img: out }
}

/**
 * 把方阵画进一张 W×H 的灰度图(Uint8Array,一个像素一个字节)。
 *   size   码(不含白边)在图里的边长,像素
 *   cx/cy  码中心的位置;rotate 转多少度;quiet 白边留几格;bg 背景灰度;dark/light 黑格白格的灰度
 *   blur   画完之后做几遍 3×3 均值模糊;noise 每个像素加减多少以内的噪点(固定种子,结果可重现)
 */
export function draw(matrix, { W = 720, H = 1280, size = 420, cx = W / 2, cy = H / 2, rotate = 0, quiet = 4, bg = 96, dark = 20, light = 235, blur = 0, noise = 0 } = {}) {
  const n = matrix.length, cell = size / n, full = (n + quiet * 2) * cell
  const cos = Math.cos(-rotate * Math.PI / 180), sin = Math.sin(-rotate * Math.PI / 180)
  let img = new Uint8Array(W * H)
  const S = 3   // 每个像素取 3×3 个点平均,边缘不至于锯齿得厉害
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let sum = 0
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const px = x + (sx + .5) / S - cx, py = y + (sy + .5) / S - cy
      const u = px * cos - py * sin + full / 2, v = px * sin + py * cos + full / 2
      if (u < 0 || v < 0 || u >= full || v >= full) { sum += bg; continue }
      const mx = Math.floor(u / cell) - quiet, my = Math.floor(v / cell) - quiet
      sum += mx >= 0 && my >= 0 && mx < n && my < n && matrix[my][mx] ? dark : light
    }
    img[y * W + x] = Math.round(sum / (S * S))
  }
  for (let pass = 0; pass < blur; pass++) {
    const out = new Uint8Array(W * H)
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let sum = 0, cnt = 0
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy
        if (xx >= 0 && yy >= 0 && xx < W && yy < H) { sum += img[yy * W + xx]; cnt++ }
      }
      out[y * W + x] = Math.round(sum / cnt)
    }
    img = out
  }
  if (noise) {
    let seed = 12345
    for (let i = 0; i < img.length; i++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      img[i] = Math.max(0, Math.min(255, img[i] + Math.round((seed / 0x7fffffff - .5) * 2 * noise)))
    }
  }
  return { W, H, img }
}

/** 灰度图直接交给 jsQR(和页面里认码时传的参数一样),返回认出来的文字或 null */
export function decode({ W, H, img }) {
  const rgba = new Uint8ClampedArray(W * H * 4)
  for (let i = 0; i < img.length; i++) { rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = img[i]; rgba[i * 4 + 3] = 255 }
  const hit = jsQR(rgba, W, H, { inversionAttempts: 'dontInvert' })
  return hit ? hit.data : null
}

/** 灰度图存成只有一帧的 Y4M(Chrome / WebView2 的假摄像头能直接放,自己循环) */
export function writeY4M(file, { W, H, img }) {
  if (W % 2 || H % 2) throw new Error('Y4M needs even dimensions')
  const head = Buffer.from(`YUV4MPEG2 W${W} H${H} F15:1 Ip A1:1 C420jpeg\nFRAME\n`, 'latin1')
  const chroma = Buffer.alloc((W / 2) * (H / 2) * 2, 128)
  writeFileSync(file, Buffer.concat([head, Buffer.from(img.buffer, img.byteOffset, img.length), chroma]))
}
