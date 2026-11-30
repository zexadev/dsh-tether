// 「连接手机」页在 dsh 自己的样式表底下会不会被带歪:同一段注入脚本,分别放进干净页面和带着 dsh 真样式
// (本机解出来的 dsh-web-frontend 的两份 CSS,加上插件自己注入的那份)的页面,逐个元素比位置、字、颜色。
// node scripts/app-test/pc-dsh-css.mjs   (先跑过 pc-check.mjs,用它生成的那一页;dsh 的样式表取自仓库根 .asar-extract/,没有就跳过)
import { readFileSync, writeFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { launch, checker, sleep } from './lib.mjs'
import { ROOT, OUT, ORIGIN } from './paths.mjs'
const DIST = ROOT + '.asar-extract/dsh/node_modules/@deepseek-ai/dsh-web-frontend/dist/assets/'
if (!existsSync(DIST)) { console.log('skipped: no extracted dsh-web-frontend at ' + DIST); process.exit(0) }
const src = readFileSync(ROOT + 'index.js', 'utf8').replace(/\r\n/g, '\n')
const tetherCss = (src.match(/const tetherCss = `([\s\S]*?)`\n/) || [])[1]
if (!tetherCss) throw new Error('tetherCss not found')
const css = ['vendor-DV2921Zo.css', 'index-lh_YM6sT.css'].map((f) => readFileSync(DIST + f, 'utf8')).join('\n') + '\n' + tetherCss.replace(/\$\{[^}]*\}/g, '')
const plain = readFileSync(OUT + 'pc-real.html', 'utf8')
if (css.includes('</style')) throw new Error('stylesheet would close the style tag')
writeFileSync(OUT + 'pc-real-dsh.html', plain.replace('</head>', '<style data-from="dsh">' + css + '</style></head>'))

const b = await launch(9410)
const ok = checker()
// 每个元素:标签、位置大小、字、颜色、底色、边框、圆角
const METRICS = `(function () { var c = document.querySelector('[data-dsh-tether="card"]'), out = []
  ;[c].concat([].slice.call(c.querySelectorAll('*'))).forEach(function (n) {
    if (n.closest('svg') && n.tagName.toLowerCase() !== 'svg') return
    var r = n.getBoundingClientRect(), s = getComputedStyle(n)
    if (s.display === 'none') return
    out.push([n.tagName.toLowerCase(), Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height), s.fontFamily.slice(0, 24), s.fontSize, s.fontWeight, s.lineHeight, s.letterSpacing, s.textTransform, s.color, s.backgroundColor, s.borderTopWidth, s.borderRadius, s.boxSizing, s.textAlign].join('|')) })
  return JSON.stringify(out) })()`
const grab = async (page, opt) => {
  await b.dark(!!opt.dark)
  await b.calm(true)   // 主卡那团光一直在呼吸(缩放),量出来的位置会随时刻差一个像素;按「减少动态效果」量,它就不动了
  await b.send('Emulation.setDeviceMetricsOverride', { width: opt.w, height: opt.h, deviceScaleFactor: 1, mobile: opt.w < 700 })
  await b.send('Page.navigate', { url: 'about:blank' }); await sleep(60)
  await b.send('Page.navigate', { url: ORIGIN + '/out/' + page + (opt.query ? '?' + opt.query : '') }); await sleep(600)
  // 码固定成同一个,两边的内容才一样
  await b.js(`Math.random = function () { return 0.482916 }`)
  await b.js(`document.querySelector('[data-dsh-tether="hosts-trigger"]').click()`)
  for (let i = 0; i < 60; i++) { if (/10:00|9:5\d/.test(await b.js(`(document.querySelector('[data-dsh-tether="card"]') || {}).textContent || ''`))) break; await sleep(80) }
  await sleep(700)   // 进场动画、底色渐变走完
  return JSON.parse(await b.js(METRICS))
}
try {
  for (const opt of [{ name: 'wide light', w: 1280, h: 800 }, { name: 'wide dark', w: 1280, h: 800, dark: true }, { name: 'narrow', w: 390, h: 844 }, { name: 'english', w: 1280, h: 800, query: 'lang=en' }]) {
    const a = await grab('pc-real.html', opt)
    await b.shot('pcdsh_' + opt.name.replace(' ', '_') + '_plain')
    const d = await grab('pc-real-dsh.html', opt)
    await b.shot('pcdsh_' + opt.name.replace(' ', '_') + '_dsh')
    const diff = []
    for (let i = 0; i < Math.max(a.length, d.length); i++) if (a[i] !== d[i]) diff.push([a[i], d[i]])
    ok(opt.name + ': every element measures the same under dsh\'s stylesheet (' + a.length + ' elements)', a.length > 40 && diff.length === 0, diff.slice(0, 6))
  }
  ok('no page errors', b.logs.length === 0, b.logs.slice(0, 3))
} catch (e) { console.log('ABORT', e.message); ok('ran to the end', false) } finally { await b.close(); process.exitCode = ok.done() ? 1 : 0 }
