// 主卡的光、状态点光晕、内存条那几处颜色:把动画都停掉,各状态截一张。node scripts/app-test/ui-glow.mjs <目录名>
// 改颜色写法前后各截一遍,用 diff.py 逐像素比。
import { launch, sleep, OUT } from './lib.mjs'
const dir = process.argv[2] || 'glow_a'
const b = await launch(9407)
const WORK = '7b3c09af' + '0'.repeat(52) + 'e1d2'
const freeze = () => b.js(`(function () { var s = document.createElement('style'); s.textContent = '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important }'; document.head.append(s) })()`)
const shot = async (name) => { await sleep(250); await b.shot(dir + '_' + name) }
try {
  for (const dark of [false, true]) {
    const tag = dark ? 'dark_' : ''
    await b.open('lang=zh', 1600, { dark }); await freeze()
    await b.js('back()'); await sleep(500)
    // 连着的时长那几个字会变,固定住
    await b.js(`link.since = Date.now() - 12 * 60000; renderLink()`)
    await shot(tag + '1_direct')
    await b.js(`connectTo(${JSON.stringify(WORK)})`); await sleep(1400)
    await b.js('back()'); await sleep(500)
    await b.js(`link.since = Date.now() - 12 * 60000; renderLink()`)
    await shot(tag + '2_relay')
    await b.js(`disconnect()`); await sleep(400)
    await shot(tag + '3_off')
    await b.js(`window.__mock.plan[link.id] = { ms: 60000, path: 'relay' }; connectTo(link.id)`); await sleep(500)
    await shot(tag + '4_wait_card')
    await b.js(`disconnect(); back()`); await sleep(500)
    await b.js(`show(1)`); await sleep(300)
    await shot(tag + '5_local_off')
    await b.js(`window.__mock.local.uptimeBase = 600; startLocal()`); await sleep(1500)
    await b.js('back()'); await sleep(500)
    await b.js(`local.since = Date.now() - 12 * 60000; renderLocal()`)
    await sleep(300)
    await shot(tag + '6_local_live')
  }
} finally { await b.close() }
console.log('shots in', OUT, 'prefix', dir)
