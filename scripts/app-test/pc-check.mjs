// 电脑端「连接手机」页的行为核对:用的是 index.js 里真的那段注入脚本,后端两条路由用页面里的假 fetch 顶上。
// node scripts/app-test/pc-check.mjs [--nav]
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { launch, checker, sleep } from './lib.mjs'
import { ROOT, OUT, ORIGIN } from './paths.mjs'
mkdirSync(OUT, { recursive: true })
const src = readFileSync(ROOT + 'index.js', 'utf8').replace(/\r\n/g, '\n')
const m = src.match(/const tetherScript = `([\s\S]*?)`\n/)
if (!m) throw new Error('tetherScript not found')
const script = m[1].replaceAll('${CONFIG_DOCUMENT_PATH}', '/dsh-tether/config-document').replaceAll('${PAIRING_PATH}', '/dsh-tether/pairing')
  .replaceAll('${DEVICES_PATH}', '/dsh-tether/devices').replaceAll('${PROMPT_ORIGIN_PATH}', '/dsh-tether/prompt-origin')
if (script.includes('${') || script.includes('</script')) throw new Error('unexpected placeholder left in the injected script')
writeFileSync(OUT + 'pc-real.html', `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{margin:0;font:14px system-ui;background:#fafafa}@media (prefers-color-scheme:dark){body{background:#1c1c1e;color:#eee}}
aside{position:fixed;left:0;top:0;bottom:0;width:240px;border-right:1px solid rgba(128,128,128,.3);display:flex;flex-direction:column;justify-content:flex-end;padding:8px;box-sizing:border-box}</style>
</head><body><aside><div data-slot="sidebar.footer.action"></div></aside>
<script src="/app/ui/vendor/jsQR.js"></script>
<script>
var q = new URLSearchParams(location.search)
if (q.get('lang') === 'en') document.documentElement.lang = 'en'
if (q.get('app')) window.__DSH_TETHER_APP__ = q.get('app')
if (q.has('nav')) window.__DSH_TETHER_NAV__ = true
// 设置里那一页挂上了的样子(真的 dsh 里是 lib/client.js 立这个标记);late 是页面起来之后才挂上
if (q.has('section') && !q.has('late')) window.__DSH_TETHER_SECTION_READY__ = true
// 假的侧栏底部和假的设置弹窗:section 时有「设置」按钮(0.1.x 的样子),nojump 时只有一行「更多」、设置开不了(桌面版的样子)
document.addEventListener('DOMContentLoaded', function () {
  if (!q.has('section')) return
  var aside = document.querySelector('aside')
  var area = document.createElement('div'); area.className = 'x_settingsArea'
  var row = document.createElement('div'); row.className = 'x_triggerRow'
  var btn = document.createElement('button'); btn.style.cssText = 'width:100%;height:36px'
  btn.innerHTML = q.has('nojump') ? '<span>更多</span>' : '<span data-slot="settings.trigger" style="display:contents"><span>设置</span></span>'
  row.append(btn); area.append(row); aside.append(area)
  if (q.has('nojump')) return
  btn.addEventListener('click', function () {
    var d = document.createElement('div'); d.setAttribute('role', 'dialog'); d.id = 'fake-settings'
    d.style.cssText = 'position:fixed;left:300px;top:40px;width:820px;height:700px;background:#fff;display:flex'
    var nav = document.createElement('nav'), pane = document.createElement('div'); pane.style.cssText = 'flex:1;min-width:0;padding:16px'
    ;['通用设置', document.documentElement.lang === 'en' ? 'Phone remote' : '手机远程'].forEach(function (name, i) {
      var b = document.createElement('button'); b.textContent = name
      b.addEventListener('click', function () { if (i === 1) window.mock.dispose = window.__DSH_TETHER_MOUNT__(pane) })
      nav.append(b)
    })
    d.append(nav, pane); document.body.append(d)
  })
})
// 假后端:顶替插件的两条路由
var mock = window.mock = { pairing: 'ok', ttl: 600, last: null, calls: [], posted: [],
  devices: [
    { id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00', name: 'Redmi K70', online: true },
    { id: '9f8e7d6c5b4a39281706f5e4d3c2b1a000ffeeddccbbaa998877665544332211', name: 'iPad', online: false } ] }
var realFetch = window.fetch
window.fetch = function (url, opts) {
  function reply(ok, data, ms) { return new Promise(function (resolve) { setTimeout(function () { resolve({ ok: ok, json: function () { return Promise.resolve(data) }, text: function () { return Promise.resolve(String(data)) } }) }, ms) }) }
  mock.calls.push(String(url))
  if (url === '/dsh-tether/pairing') {
    if (mock.pairing === 'hang') return new Promise(function () {})
    if (mock.pairing === 'fail') return reply(false, 'sidecar did not answer', 300)
    var code = String(Math.floor(Math.random() * 1e6) + 1e6).slice(1)
    mock.last = '1d5e2e97c0b14e6f8a3d5b7c9e1f2a4b6c8d0e2f4a6b8c0d2e4f6a8b0c2d625a#' + code
    return reply(true, { pairingString: mock.last, expiresInSec: mock.ttl }, 250)
  }
  if (url === '/dsh-tether/devices') {
    if (opts && opts.method === 'POST') { var id = JSON.parse(opts.body).id; mock.devices = mock.devices.filter(function (d) { return d.id !== id }) }
    return reply(true, JSON.parse(JSON.stringify({ devices: mock.devices })), 120)   // 真的接口每次回来的都是新对象
  }
  return realFetch.apply(window, arguments)
}
addEventListener('message', function (e) { mock.posted.push(e.data && e.data.type) })
// 把屏幕上那张二维码(SVG)画成位图,用手机端认码的那个库认回来
window.__readQr = function () {
  var svg = document.querySelector('[data-dsh-tether="card"] [role="img"] svg')
  if (!svg) return Promise.resolve(null)
  var copy = svg.cloneNode(true); copy.setAttribute('width', 360); copy.setAttribute('height', 360)
  var img = new Image()
  return new Promise(function (resolve) {
    img.onload = function () { var c = document.createElement('canvas'); c.width = c.height = 360; var g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 360, 360); g.drawImage(img, 0, 0, 360, 360)
      var hit = jsQR(g.getImageData(0, 0, 360, 360).data, 360, 360); resolve(hit ? hit.data : null) }
    img.onerror = function () { resolve('image error') }
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(copy))
  })
}
</script>
<script>${script}</script></body></html>`)

const b = await launch(9409)
const ok = checker()
const open = async (query = '', { w = 1280, h = 800, dark = false } = {}) => {
  await b.dark(dark)
  await b.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 700 })
  await b.send('Emulation.setTouchEmulationEnabled', { enabled: w < 700 })
  await b.send('Page.navigate', { url: 'about:blank' }); await sleep(60)
  await b.send('Page.navigate', { url: ORIGIN + '/out/pc-real.html' + (query ? '?' + query : '') }); await sleep(500)
  // 浏览器里侧栏那颗按钮现在是退路:等过「设置里那一页没挂上」的宽限才画
  if (!/app=|section/.test(query)) await sleep(2700)
}
const click = (sel) => b.js(`(function () { var el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error('no element ${sel}'); el.click() })()`)
const clickText = (text) => b.js(`(function () { var hit = [].filter.call(document.querySelectorAll('[data-dsh-tether="card"] button'), function (x) { return x.textContent === ${JSON.stringify(text)} && x.style.display !== 'none' })[0]; if (!hit) throw new Error('no button ' + ${JSON.stringify(text)}); hit.click() })()`)
const card = () => b.js(`(function () { var c = document.querySelector('[data-dsh-tether="card"]'); if (!c) return null
  var w = document.createTreeWalker(c, NodeFilter.SHOW_TEXT), out = [], n
  while ((n = w.nextNode())) { var el = n.parentElement, hidden = false; for (var p = el; p && p !== c; p = p.parentElement) if (getComputedStyle(p).display === 'none') hidden = true; var s = n.data.replace(/\\s+/g, ' ').trim(); if (s && !hidden) out.push(s) }
  return out.join(' | ') })()`)
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(80) } return v }
try {
  // —— 浏览器里:侧栏那颗按钮、打开这一页 ——
  await open()
  ok('sidebar button says connect a phone', (await b.js(`document.querySelector('[data-dsh-tether="hosts-trigger"]').textContent`)) === '连接手机')
  await click('[data-dsh-tether="hosts-trigger"]')
  const line1 = await until(() => b.js(`window.mock.last`))
  ok('the QR code on screen reads back as the pairing line', (await until(async () => (await b.js(`window.__readQr()`)) === line1)) === true, [await b.js(`window.__readQr()`), line1])
  let t = await card()
  ok('title, code field (head … tail with the 6 digits), countdown', t.startsWith('连接手机 | 关闭 | 配对码 | ' + line1.slice(0, -11) + ' | ' + line1.slice(-11) + ' | 等待配对 · ') && /等待配对 · (9:5\d|10:00) 后失效 \| 复制 \| 重新获取/.test(t), t)
  ok('paired phones listed with status and id', t.includes('已配对的手机 | Redmi K70 | 在线 | · | a1b2c3d4 | 移除 | iPad | 离线 | · | 9f8e7d6c | 移除'), t)
  ok('how it works', t.endsWith('使用说明 | 1 | 在手机上安装 DSH Tether | github.com/zexadev/dsh-tether | 2 | App 里点「添加电脑」 | 扫上面的二维码，或粘贴配对码 | 3 | 配对后就能在手机上用 dsh | 审批请求会以通知送到手机'), t)
  await sleep(400)   // 那一格的底色是渐变过去的,等它停稳再量
  const tile = JSON.parse(await b.js(`(function () { var el = document.querySelector('[data-dsh-tether="card"] [role="img"]'), r = el.getBoundingClientRect(); return JSON.stringify({ w: r.width, h: r.height, bg: getComputedStyle(el).backgroundColor, label: el.getAttribute('aria-label') }) })()`))
  ok('QR tile is a 180px white square with a label', tile.w === 180 && tile.h === 180 && tile.bg === 'rgb(255, 255, 255)' && tile.label === '配对二维码', tile)
  await b.shot('pc_01_ready')

  // 重新获取:换一个码,二维码跟着换
  await clickText('重新获取')
  const line2 = await until(async () => { const v = await b.js(`window.mock.last`); return v !== line1 && v })
  ok('refresh: a new code, the QR follows', line2 !== line1 && (await until(async () => (await b.js(`window.__readQr()`)) === line2)) === true, [line1, line2])

  // 手机那边配上了:列表里多出一台,两秒内主卡换成那台手机
  await b.js(`window.mock.devices = window.mock.devices.concat([{ id: 'feedbeef' + '0'.repeat(56), name: '我的手机', online: true }])`)
  t = await until(async () => { const v = await card(); return v.includes('已配对 |') && v }, 4000)
  ok('a phone pairs: the card shows it', t && t.startsWith('连接手机 | 关闭 | 已配对 | 我的手机 | 在线 | 再配一台') && t.includes('我的手机 | 在线 | · | feedbeef | 移除'), t)
  ok('no QR left on screen once paired', (await b.js(`window.__readQr()`)) === null)
  await sleep(700); await b.shot('pc_02_paired')
  // 它掉线了:主卡跟着变
  await b.js(`window.mock.devices[2].online = false`)
  t = await until(async () => { const v = await card(); return v.startsWith('连接手机 | 关闭 | 已配对 | 我的手机 | 离线') && v }, 4000)
  ok('its status follows the list', !!t, await card())
  await clickText('再配一台')
  const line3 = await until(async () => { const v = await b.js(`window.mock.last`); return v !== line2 && v })
  ok('pair another: back to a fresh code', (await until(async () => (await b.js(`window.__readQr()`)) === line3)) === true)

  // 移除一台:第一下改文案,第二下才真删
  const rm = (k) => b.js(`(function () { var hit = [].filter.call(document.querySelectorAll('[data-dsh-tether="card"] button'), function (x) { return /移除/.test(x.textContent) })[${k}]; hit.click(); return hit.textContent })()`)
  ok('remove asks first', (await rm(1)) === '确认移除?')
  await sleep(2600)   // 这一页每两秒看一眼列表,期间不能把「确认移除?」打回去
  ok('the armed button survives the polling', (await b.js(`[].filter.call(document.querySelectorAll('[data-dsh-tether="card"] button'), function (x) { return /移除/.test(x.textContent) })[1].textContent`)) === '确认移除?')
  await rm(1); await sleep(600)
  t = await card()
  ok('second press removes it', !t.includes('iPad') && t.includes('Redmi K70') && (await b.js(`window.mock.devices.length`)) === 2, t)

  // 过期
  await b.js(`window.mock.ttl = 1`)
  await clickText('重新获取')
  t = await until(async () => { const v = await card(); return v.includes('已失效') && v }, 4000)
  ok('expired: says so, only refresh left', t && /配对码 \| .* \| 已失效 \| 重新获取 \| 已配对的手机/.test(t) && !t.includes('| 复制 |'), t)
  ok('expired code is blurred out and cannot be read', /blur/.test(await b.js(`document.querySelector('[data-dsh-tether="card"] [role="img"] > div').style.filter`)) && (await b.js(`document.querySelector('[data-dsh-tether="card"] [role="img"]').getAttribute('aria-label')`)) === '')
  await sleep(300); await b.shot('pc_03_expired')
  // 没拿到
  await b.js(`window.mock.ttl = 600; window.mock.pairing = 'fail'`)
  await clickText('重新获取')
  t = await until(async () => { const v = await card(); return v.includes('获取失败') && v }, 4000)
  ok('failed: reason shown, retry', t && t.startsWith('连接手机 | 关闭 | 配对码 | 获取失败 | sidecar did not answer | 重试'), t)
  await sleep(300); await b.shot('pc_04_failed')
  await b.js(`window.mock.pairing = 'ok'`)
  await clickText('重试')
  ok('retry works', (await until(async () => /等待配对/.test(await card()))) === true)

  // 关掉:这一页的定时器都停
  await clickText('关闭'); await sleep(500)
  const callsAt = await b.js(`window.mock.calls.length`)
  await sleep(2600)
  ok('close: gone, and it stops asking the server', (await card()) === null && (await b.js(`window.mock.calls.length`)) === callsAt, [await card(), callsAt, await b.js(`window.mock.calls.length`)])
  // 点遮罩关
  await click('[data-dsh-tether="hosts-trigger"]'); await sleep(600)
  const pt = { x: 30, y: 400 }
  for (const type of ['mousePressed', 'mouseReleased']) await b.send('Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
  await sleep(500)
  ok('clicking outside closes it', (await card()) === null)
  // 在卡片里按下、拖到外面才松手:不算点了遮罩
  await click('[data-dsh-tether="hosts-trigger"]'); await sleep(600)
  await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 640, y: 300, button: 'left', clickCount: 1 })
  await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 30, y: 400, button: 'left' })
  await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 30, y: 400, button: 'left', clickCount: 1 })
  await sleep(500)
  ok('a drag that ends outside does not close it', (await card()) !== null)
  ok('no page errors', b.logs.length === 0, b.logs)

  // —— 深色、英文、窄屏 ——
  await open('lang=en', { dark: true })
  await click('[data-dsh-tether="hosts-trigger"]')
  await until(async () => /Waiting/.test((await card()) || ''))
  t = await card()
  ok('english', t.startsWith('Connect a phone | Close | Pairing code | ') && /Waiting · expires in (9:5\d|10:00) \| Copy \| Refresh \| Paired phones \| Redmi K70 \| Online/.test(t) && t.includes('How it works | 1 | Install DSH Tether on your phone'), t)
  ok('dark: page and cards use the dark tokens', (await b.js(`getComputedStyle(document.querySelector('[data-dsh-tether="card"]')).backgroundColor`)) === 'rgb(21, 21, 23)')
  await sleep(600); await b.shot('pc_05_en_dark')
  await open('', { w: 390, h: 844 })
  await click('[data-dsh-tether="hosts-trigger"]')
  const line4 = await until(() => b.js(`window.mock.last`))
  ok('narrow: QR still reads', (await until(async () => (await b.js(`window.__readQr()`)) === line4)) === true)
  const box = JSON.parse(await b.js(`(function () { var c = document.querySelector('[data-dsh-tether="card"]').getBoundingClientRect(); return JSON.stringify({ w: c.width, h: c.height, sw: document.documentElement.scrollWidth, over: [].filter.call(document.querySelectorAll('[data-dsh-tether="card"] *'), function (n) { var r = n.getBoundingClientRect(); return r.width && (r.left < -0.5 || r.right > innerWidth + 0.5) }).length }) })()`))
  ok('narrow: fills the screen, nothing sticks out sideways', box.w === 390 && box.h === 844 && box.sw === 390 && box.over === 0, box)
  await sleep(600); await b.shot('pc_06_narrow')
  ok('no page errors (2)', b.logs.length === 0, b.logs)

  // —— 入口在设置里:「手机远程」那一页挂上了 ——
  const tip = () => b.js(`(function () { var t = document.querySelector('[data-dsh-tether="moved-tip"]'); return t ? [].map.call(t.querySelectorAll('b,div,button'), function (x) { return x.children.length ? '' : x.textContent }).filter(Boolean).join(' | ') : null })()`)
  const tipButton = (text) => b.js(`[].filter.call(document.querySelectorAll('[data-dsh-tether="moved-tip"] button'), function (x) { return x.textContent === ${JSON.stringify(text)} })[0].click()`)
  await open('section'); await sleep(2900)
  ok('section mounted: no sidebar button, even after the grace period', (await b.js(`document.querySelector('[data-dsh-tether="hosts-trigger"]') === null`)) === true)
  ok('first time: a tip where the button used to be', (await tip()) === '手机远程搬到设置里了 | 设置 → 手机远程 | 带我去 | 知道了', await tip())
  const where = JSON.parse(await b.js(`(function () { var t = document.querySelector('[data-dsh-tether="moved-tip"]').getBoundingClientRect(), a = document.querySelector('.x_triggerRow button').getBoundingClientRect(); return JSON.stringify({ gap: a.top - t.bottom, left: t.left - a.left }) })()`))
  ok('it sits just above that row', where.gap >= 6 && where.gap <= 14 && Math.abs(where.left) <= 8, where)
  await tipButton('知道了'); await sleep(200)
  ok('"got it" removes it and remembers', (await tip()) === null && (await b.js(`localStorage.getItem('dsh-tether:entry-moved')`)) === '1')
  await open('section'); await sleep(600)
  ok('not shown again', (await tip()) === null)
  await b.js(`localStorage.removeItem('dsh-tether:entry-moved')`)
  await open('section'); await sleep(600)
  await tipButton('带我去')
  ok('"take me there" opens settings on that page', await until(() => b.js(`!!document.querySelector('#fake-settings [data-dsh-tether="settings-page"] svg')`)))
  ok('and counts as seen', (await tip()) === null && (await b.js(`localStorage.getItem('dsh-tether:entry-moved')`)) === '1')
  ok('the page is drawn inside settings, not as its own dialog', (await b.js(`document.querySelector('[data-dsh-tether="viewer"]') === null && document.querySelector('[data-dsh-tether="card"]') === null`)) === true)
  await until(() => b.js(`window.mock.calls.filter(function (c) { return String(c).indexOf('devices') >= 0 }).length >= 2`), 6000)
  await b.js(`window.mock.dispose(true)`)
  const callsThen = await b.js(`window.mock.calls.length`); await sleep(2600)
  ok('leaving the page stops its timers', (await b.js(`window.mock.calls.length`)) === callsThen && (await b.js(`document.querySelector('[data-dsh-tether="settings-page"]') === null`)) === true)
  // 设置开不了(桌面版):跳不过去就收起「带我去」,气泡留着
  await b.js(`localStorage.removeItem('dsh-tether:entry-moved')`)
  await open('section&nojump'); await sleep(600)
  await tipButton('带我去'); await sleep(2400)
  ok('cannot jump: the tip stays, without the jump button, and is not marked seen', (await tip()) === '手机远程搬到设置里了 | 设置 → 手机远程 | 知道了' && (await b.js(`localStorage.getItem('dsh-tether:entry-moved')`)) === null, await tip())
  await b.js(`localStorage.setItem('dsh-tether:entry-moved', '1')`)
  // 那一页晚到:先按退路画了侧栏按钮,挂上之后收掉
  await open('section&late'); await sleep(2900)
  ok('section missing: the sidebar button comes back as the fallback', (await b.js(`(document.querySelector('[data-dsh-tether="hosts-trigger"]') || {}).textContent`)) === '连接手机')
  await b.js(`(window.__DSH_TETHER_SECTION_READY__ = true, window.dispatchEvent(new Event('dsh-tether:section')))`); await sleep(200)
  ok('section arrives late: the sidebar button goes away', (await b.js(`document.querySelector('[data-dsh-tether="hosts-trigger"]') === null`)) === true)
  await b.js(`localStorage.removeItem('dsh-tether:entry-moved')`)
  await open('section&lang=en'); await sleep(600)
  ok('english tip', (await tip()) === 'Phone remote moved to Settings | Settings → Phone remote | Take me there | Got it', await tip())
  await b.js(`localStorage.setItem('dsh-tether:entry-moved', '1')`)

  // —— 在手机 App 里(老版本的 App:只有 App 标记)——
  await open('app=0.1.35')
  ok('inside an older app: the button is "my computers" and just tells the app', (await b.js(`document.querySelector('[data-dsh-tether="hosts-trigger"]').textContent`)) === '我的电脑')
  await click('[data-dsh-tether="hosts-trigger"]'); await sleep(300)
  ok('it posts open-hosts instead of opening the page', (await b.js(`window.mock.posted.join()`)) === 'dsh-tether:open-hosts' && (await card()) === null, await b.js(`window.mock.posted.join()`))
  if (process.argv.includes('--nav')) {
    await open('app=0.1.36&nav')
    await sleep(400)
    ok('inside an app that has its own navigation: no button at all', (await b.js(`document.querySelector('[data-dsh-tether="hosts-trigger"]') === null && document.querySelector('[data-slot="sidebar.footer.action"]').children.length === 0`)) === true)
  }
} catch (e) { console.log('ABORT', e.message); ok('ran to the end', false) } finally { await b.close(); process.exitCode = ok.done() ? 1 : 0 }
