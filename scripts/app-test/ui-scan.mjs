// 扫码页的行为核对:假后端 + 无头 Chrome 的假摄像头(放一帧画着二维码的 Y4M)。node scripts/app-test/ui-scan.mjs
// 码是电脑端那份编码器编的,认码的是 App 里带的 jsQR:两头在这里对上。
import { launch, checker, sleep, OUT } from './lib.mjs'
import { ORIGIN } from './paths.mjs'
import { loadEncoder, draw, writeY4M } from './qr-lib.mjs'
import { mkdirSync } from 'node:fs'
mkdirSync(OUT, { recursive: true })
const qrMatrix = loadEncoder(process.env.QR_SRC || undefined)
const NEW = 'ab12cd34' + 'e'.repeat(52) + '77ff', LINE = NEW + '#482916'
const cam = (name) => (OUT + name + '.y4m').replaceAll('/', '\\')
// 竖着的一帧(手机相机竖拿就是这个朝向):码在画面中间偏上、歪一点
writeY4M(OUT + 'cam_pair.y4m', draw(qrMatrix(LINE), { size: 360, cy: 600, rotate: 5 }))
writeY4M(OUT + 'cam_other.y4m', draw(qrMatrix('https://example.com/not-a-pairing-code'), { size: 360, cy: 600, rotate: -3 }))
// 亮背景(对着白墙、白色的网页)上那张码小一点:看字和按钮还看不看得清
writeY4M(OUT + 'cam_bright.y4m', draw(qrMatrix('https://example.com/not-a-pairing-code'), { size: 230, cy: 580, rotate: -3, bg: 232 }))
const FAKE = ['--use-fake-device-for-media-stream']
const ok = checker()
const mk = (b) => ({
  text: (sel) => b.js(`(function () { var el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; var w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), out = [], n; while ((n = w.nextNode())) { var s = n.data.replace(/\\s+/g, ' ').trim(); if (s) out.push(s) } return out.join(' ') })()`),
  hidden: (sel) => b.js(`(function () { var el = document.querySelector(${JSON.stringify(sel)}); return !el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden' })()`),
  st: () => b.js(`JSON.stringify({ layers: layers.join(), scan: scan.state, stream: !!scan.stream, data: document.getElementById('scan').dataset.scan, via: pairVia, tip: document.getElementById('scan-tip').classList.contains('on') ? document.getElementById('scan-tip').textContent : '', hit: document.getElementById('scan-frame').classList.contains('hit'), video: document.getElementById('scan-video').videoWidth + 'x' + document.getElementById('scan-video').videoHeight, live: window.__tracks ? window.__tracks.filter(function (t) { return t.readyState === 'live' }).length : -1, asked: window.__asked || 0 })`).then(JSON.parse),
  async until(pred, ms = 6000) { const end = Date.now() + ms; let s; while (Date.now() < end) { s = await this.st(); if (pred(s)) return s; await sleep(80) } return s },
})
// 数一数页面去要了几次相机、拿到的轨道有没有都关掉
const SPY = `(function () { var real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); window.__tracks = []; window.__asked = 0;
  navigator.mediaDevices.getUserMedia = function (c) { window.__asked++; return real(c).then(function (s) { s.getTracks().forEach(function (t) { window.__tracks.push(t) }); return s }) } })()`

// —— 一:镜头对着配对二维码 ——
{
  const b = await launch(9402, [...FAKE, '--use-fake-ui-for-media-stream', '--use-file-for-fake-video-capture=' + cam('cam_pair')])
  const { text, hidden, st } = mk(b), h = mk(b)
  try {
    await b.open('lang=zh&empty', 900)
    await b.js(SPY)
    await b.tap('#pc-empty-add'); await sleep(500)
    ok('add page offers both ways, QR first', (await text('#add')) === '添加电脑 取消 二维码 配对码' && !(await hidden('#opt-qr')), await text('#add'))
    await b.shot('scan_00_add')
    await b.tap('#opt-qr')
    let s = await h.until((x) => x.scan === 'on')
    ok('camera opens', s.layers === 'add,scan' && s.scan === 'on' && s.stream && s.data === 'on' && s.live === 1, s)
    ok('scan page chrome', (await text('#scan .sub-body')) === '扫描二维码 取消' && (await text('#scan .scan-foot')) === '改用配对码' && (await hidden('#scan .scan-none')))
    await b.shot('scan_01_on')
    s = await h.until((x) => x.hit || x.layers.endsWith('sheet-confirm'), 5000)
    ok('code recognised from the camera picture', s.hit || s.layers.endsWith('sheet-confirm'), s)
    s = await h.until((x) => x.layers === 'add,scan,sheet-confirm')
    ok('confirm sheet rises with what was scanned', s.layers === 'add,scan,sheet-confirm' && s.via === 'scan' && (await text('#found-id')) === 'ab12cd34…77ff' && (await text('#found-code')).replace(/ /g, '') === '482916', [s, await text('#found-id'), await text('#found-code')])
    ok('camera released while the sheet covers the page', s.scan === 'off' && !s.stream && s.live === 0 && (await b.js(`document.getElementById('scan-video').srcObject === null`)), s)
    await sleep(400)
    await b.shot('scan_02_confirm')

    // 这个码配不上(码不对):回去重新扫,镜头还对着同一张码
    await b.js(`window.__mock.pair.result = 'bad-code'`)
    await b.tap('#pair-go'); await sleep(900)
    ok('dead code: says so, offers to scan again', (await text('#pair-error')) === '配对码不正确' && (await text('#pair-go')) === '重新扫码', [await text('#pair-error'), await text('#pair-go')])
    await b.tap('#pair-go')
    s = await h.until((x) => x.layers === 'add,scan' && x.scan === 'on')
    ok('back on the scan page, camera on again', s.layers === 'add,scan' && s.scan === 'on' && s.live === 1 && s.asked === 2, s)
    s = await h.until((x) => x.tip !== '', 4000)
    ok('the same dead code is not offered again', s.tip === '这个码已经不能用了' && s.layers === 'add,scan' && !s.hit, s)
    await sleep(1200)
    s = await st()
    ok('tip stays while the code is in view, no sheet', s.tip === '这个码已经不能用了' && s.layers === 'add,scan', s)
    await b.shot('scan_03_stale')

    // 改用配对码:弹层盖上来,相机关;收掉弹层,相机再开
    await b.tap('#scan-code')
    s = await h.until((x) => x.layers === 'add,scan,sheet-paste')
    ok('paste sheet over the scan page, camera off', s.layers === 'add,scan,sheet-paste' && s.scan === 'off' && s.live === 0, s)
    await b.js('back()')
    s = await h.until((x) => x.layers === 'add,scan' && x.scan === 'on')
    ok('sheet dismissed, camera back on', s.scan === 'on' && s.live === 1, s)
    // 关掉扫码页
    await b.js('back()')
    s = await h.until((x) => x.layers === 'add' && x.scan === 'off')
    ok('leaving the page stops the camera', s.layers === 'add' && s.scan === 'off' && s.live === 0 && !s.stream, s)
    await sleep(500)   // 等扫码页滑出去,不然点到的还是它

    // 从扫码页走粘贴:进确认那张时是「粘贴来的」,码不能用了回的是粘贴那张
    await b.tap('#opt-qr'); await h.until((x) => x.scan === 'on')
    await b.tap('#scan-code'); await h.until((x) => x.layers === 'add,scan,sheet-paste')
    await b.js(`(function () { var i = document.getElementById('paste-input'); i.value = ${JSON.stringify('cd'.repeat(32) + '#111111')}; i.dispatchEvent(new Event('input')) })()`)
    await b.tap('#paste-go'); await sleep(500)
    await b.tap('#pair-go'); await sleep(900)
    s = await st()
    ok('pasted from the scan page: dead code goes back to paste', s.via === 'paste' && (await text('#pair-go')) === '重新粘贴', [s, await text('#pair-go')])
    await b.tap('#pair-go'); await sleep(400)
    ok('paste sheet again', (await st()).layers === 'add,scan,sheet-paste')
    await b.js('back()'); await h.until((x) => x.layers === 'add,scan')
    await sleep(400)

    // 电脑那边换了新码(这里把记着的作废码清掉来模拟):扫到 → 配上 → 进会话
    await b.js(`deadLines.clear(); window.__mock.pair.result = 'ok'`)
    s = await h.until((x) => x.layers === 'add,scan,sheet-confirm', 6000)
    ok('fresh code scanned', s.layers === 'add,scan,sheet-confirm' && s.via === 'scan', s)
    await b.js(`document.getElementById('pair-label').value = '书房'`)
    await b.tap('#pair-go')
    s = await h.until((x) => x.layers === 'session', 5000)
    await sleep(900)
    const fin = JSON.parse(await b.js(`JSON.stringify({ layers: layers.join(), link: link.status, n: history.state && history.state.n, hosts: book.hosts.map(function (h) { return h.label }).join(), cur: book.current, scan: scan.state })`))
    ok('paired by scanning: straight into the session, layers underneath gone', fin.layers === 'session' && fin.link === 'live' && fin.n === 1 && fin.hosts === '书房' && fin.cur === NEW && fin.scan === 'off', fin)
    ok('camera fully released at the end', (await st()).live === 0)
    await b.js('back()'); await sleep(500)
    ok('one back from the session lands on the tabs', (await st()).layers === '')
    ok('no page errors', b.logs.length === 0, b.logs)
  } finally { await b.close() }
}

// —— 二:镜头对着别的二维码 ——
{
  const b = await launch(9403, [...FAKE, '--use-fake-ui-for-media-stream', '--use-file-for-fake-video-capture=' + cam('cam_other')])
  const h = mk(b)
  try {
    await b.open('lang=zh&empty', 900)
    await b.tap('#pc-empty-add'); await sleep(400)
    await b.tap('#opt-qr')
    let s = await h.until((x) => x.tip !== '', 6000)
    ok('some other QR code: says it is not a pairing code', s.tip === '这不是配对二维码' && s.layers === 'add,scan' && s.scan === 'on', s)
    await b.shot('scan_04_other')
    await sleep(1500)
    s = await h.st()
    ok('keeps scanning, nothing opens', s.layers === 'add,scan' && s.scan === 'on' && !s.hit, s)
    await b.open('lang=en&empty', 900)
    await b.tap('#pc-empty-add'); await sleep(400)
    await b.tap('#opt-qr')
    s = await h.until((x) => x.tip !== '', 6000)
    ok('english', s.tip === 'Not a pairing QR code' && (await h.text('#scan .sub-body')) === 'Scan QR code Cancel' && (await h.text('#scan .scan-foot')) === 'Use a pairing code', [s.tip, await h.text('#scan .sub-body')])
    ok('no page errors', b.logs.length === 0, b.logs)
  } finally { await b.close() }
}

// —— 亮背景下的样子(只截图) ——
{
  const b = await launch(9405, [...FAKE, '--use-fake-ui-for-media-stream', '--use-file-for-fake-video-capture=' + cam('cam_bright')])
  const h = mk(b)
  try {
    await b.open('lang=zh&empty', 900)
    await b.tap('#pc-empty-add'); await sleep(400)
    await b.tap('#opt-qr')
    const s = await h.until((x) => x.tip !== '', 6000)
    ok('bright scene, smaller code: still read', s.tip === '这不是配对二维码', s)
    ok('picture keeps the camera proportions (not cropped to a square)', s.video === '720x1280', s.video)
    await sleep(500)
    await b.shot('scan_08_bright')
  } finally { await b.close() }
}

// —— 三:没有相机权限 / 相机打不开 / 没有相机接口 ——
{
  const b = await launch(9404, [...FAKE, '--use-file-for-fake-video-capture=' + cam('cam_pair')])
  const h = mk(b)
  const perm = (setting) => b.send('Browser.setPermission', { permission: { name: 'camera' }, setting, origin: ORIGIN })
  try {
    await perm('denied')
    await b.open('lang=zh&empty', 900)
    await b.js(SPY)
    await b.tap('#pc-empty-add'); await sleep(400)
    await b.tap('#opt-qr')
    let s = await h.until((x) => x.scan === 'noperm')
    ok('no permission: says so', s.scan === 'noperm' && s.data === 'noperm' && (await h.text('#scan .scan-none')) === '没有相机权限 去开启' && (await h.hidden('#scan-frame')) && (await h.hidden('#scan-video')), [s, await h.text('#scan .scan-none')])
    await sleep(400)
    await b.shot('scan_05_noperm')
    // 被弹层盖一下再回来:不重新去要权限
    await b.tap('#scan-code'); await h.until((x) => x.layers === 'add,scan,sheet-paste')
    await b.js('back()'); await h.until((x) => x.layers === 'add,scan')
    await sleep(300)
    s = await h.st()
    ok('covered and uncovered: still says no permission, did not ask again', s.scan === 'noperm' && s.asked === 1, s)
    // 去开启:系统还肯再弹授权框(刚拒过一回)→ 再要一次相机,不往系统设置跳
    await b.tap('#scan-grant'); await sleep(500)
    s = await h.st()
    ok('turn on while the system would still ask: asks again, no jump to settings', s.scan === 'noperm' && s.asked === 2 && (await b.js(`window.__mock.settings.join()`)) === '', [s, await b.js(`window.__mock.settings.join()`)])
    // 系统不肯再弹了(拒过两回)→ 不白要一次,直接带去系统设置
    await b.js(`window.__mock.camera.canAsk = false`)
    await b.tap('#scan-grant'); await sleep(400)
    s = await h.st()
    ok('turn on when the system will not ask any more: straight to its settings, no pointless request', s.scan === 'noperm' && s.asked === 2 && (await b.js(`window.__mock.settings.join()`)) === 'app', [s, await b.js(`window.__mock.settings.join()`)])
    // 刚打开设置不到一秒就来的一次「可见」不算「从设置回来」
    await b.js(`document.dispatchEvent(new Event('visibilitychange'))`); await sleep(300)
    s = await h.st()
    ok('a stray "visible" right after opening settings is not taken for the return', s.scan === 'noperm' && s.asked === 2, s)
    // 在设置里给了权限,回到 App
    await sleep(700)
    await perm('granted')
    await b.js(`window.__mock.camera.granted = true; document.dispatchEvent(new Event('visibilitychange'))`)
    s = await h.until((x) => x.scan === 'on' || x.layers.endsWith('sheet-confirm'))
    ok('back from settings with permission: camera opens by itself', (s.scan === 'on' || s.layers.endsWith('sheet-confirm')) && s.asked === 3, s)
    // 离开再进来:从头来(没权限时这一下会再问一次)
    await b.js(`history.go(-layers.length)`); await h.until((x) => x.layers === '')
    await perm('denied')
    await b.tap('#pc-empty-add'); await sleep(400)
    await b.tap('#opt-qr')
    s = await h.until((x) => x.scan === 'noperm')
    ok('reopening the page asks again', s.scan === 'noperm' && s.asked === 4, s)
    await b.js('back()'); await h.until((x) => x.layers === 'add')
    ok('closing the page forgets the refusal', (await h.st()).scan === 'off')

    // 安卓以外的平台问不到「系统还肯不肯弹」:去开启只是再要一次,不去找设置页
    await b.open('lang=zh&empty&nocamperm', 900)
    await b.js(SPY)
    await b.tap('#pc-empty-add'); await sleep(400)
    await b.tap('#opt-qr')
    await h.until((x) => x.scan === 'noperm')
    await b.tap('#scan-grant'); await sleep(500)
    s = await h.st()
    ok('off Android: turn on just asks again', s.scan === 'noperm' && s.asked === 2 && (await b.js(`window.__mock.settings.join()`)) === '', [s, await b.js(`window.__mock.settings.join()`)])
    await b.js('back()'); await h.until((x) => x.layers === 'add')

    // 相机打不开(没有相机、被占着)
    await b.js(`navigator.mediaDevices.getUserMedia = function () { return Promise.reject(new DOMException('Requested device not found', 'NotFoundError')) }`)
    await b.tap('#opt-qr')
    s = await h.until((x) => x.scan === 'nocam')
    ok('camera cannot be opened: says so, nothing to turn on', s.scan === 'nocam' && (await h.text('#scan-none-title')) === '相机打不开' && !(await h.hidden('#scan-none-title')) && (await h.hidden('#scan-grant')) && !(await h.hidden('#scan-code')), [s, await h.text('#scan-none-title'), await h.hidden('#scan-grant')])
    await sleep(400)
    await b.shot('scan_06_nocam')
    ok('no page errors', b.logs.length === 0, b.logs)

    // 根本没有相机接口:不摆「二维码」这条路
    await b.open('lang=zh&empty&nomedia', 900)
    await b.tap('#pc-empty-add'); await sleep(400)
    ok('no camera API: only the pairing code card', (await h.hidden('#opt-qr')) && !(await h.hidden('#opt-code')), [await h.hidden('#opt-qr'), await h.hidden('#opt-code')])
    await b.shot('scan_07_nomedia')
  } finally { await b.close() }
}
// —— 四:系统的相机授权框弹出来时,页面会变成「不可见」(安卓上实测如此) ——
// 相机的申请用一个可以手动放行 / 拒绝的假接口顶上;「不可见」靠改写 visibilityState 再发一次事件
{
  const b = await launch(9406, [...FAKE, '--use-fake-ui-for-media-stream', '--use-file-for-fake-video-capture=' + cam('cam_bright')])
  const h = mk(b)
  const GATE = `(function () { var real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); window.__asked = 0; window.__tracks = []
    navigator.mediaDevices.getUserMedia = function (c) { window.__asked++; return new Promise(function (resolve, reject) {
      window.__allow = function () { real(c).then(function (s) { s.getTracks().forEach(function (t) { window.__tracks.push(t) }); resolve(s) }) }
      window.__deny = function () { reject(new DOMException('Permission denied', 'NotAllowedError')) } }) }
    var vis = 'visible'
    Object.defineProperty(document, 'visibilityState', { get: function () { return vis } })
    window.__vis = function (v) { vis = v; document.dispatchEvent(new Event('visibilitychange')) } })()`
  const fresh = async () => { await b.open('lang=zh&empty', 900); await b.js(GATE); await b.tap('#pc-empty-add'); await sleep(400); await b.tap('#opt-qr'); return h.until((x) => x.scan === 'starting') }
  try {
    // 授权框弹出(不可见)→ 点了允许(可见)→ 相机到手
    let s = await fresh()
    await b.js(`__vis('hidden')`); await sleep(200)
    s = await h.st()
    ok('permission dialog up: the pending request is left alone', s.scan === 'starting' && s.asked === 1, s)
    await b.js(`__vis('visible')`); await sleep(200)
    ok('dialog gone, still the same request', (await h.st()).asked === 1)
    await b.js(`__allow()`)
    s = await h.until((x) => x.scan === 'on')
    ok('allowed: camera on, asked once', s.scan === 'on' && s.asked === 1 && s.live === 1, s)

    // 授权框弹出 → 点了不允许 → 回到页面:说没有权限,不再去要一次
    s = await fresh()
    await b.js(`__vis('hidden')`); await sleep(150)
    await b.js(`setTimeout(__deny, 900)`)   // 人看了一会儿才点的
    await sleep(1100)
    await b.js(`__vis('visible')`); await sleep(400)
    s = await h.st()
    ok('refused in the dialog: says no permission, does not ask a second time', s.scan === 'noperm' && s.asked === 1, s)
    // 这回是看了才拒的,系统还肯再弹:点「去开启」只是再问一次,不往系统设置跳
    await b.tap('#scan-grant'); await sleep(300)
    await b.js(`setTimeout(__deny, 900)`); await sleep(1300)
    s = await h.st()
    ok('turn on after a considered refusal: asks again, no jump to settings', s.scan === 'noperm' && s.asked === 2 && (await b.js(`window.__mock.settings.join()`)) === '', [s, await b.js(`window.__mock.settings.join()`)])

    // 等相机的时候人切到别的应用去了,相机这时才到手:不留着,回来再开
    s = await fresh()
    await b.js(`__vis('hidden')`); await sleep(150)
    await b.js(`__allow()`); await sleep(900)
    s = await h.st()
    ok('camera arrives while the app is in the background: released at once', s.scan === 'off' && s.live === 0 && !s.stream && s.asked === 1, s)
    await b.js(`__vis('visible')`); await sleep(200)
    await b.js(`__allow()`)
    s = await h.until((x) => x.scan === 'on')
    ok('back in front: camera opens', s.scan === 'on' && s.asked === 2 && s.live === 1, s)
    // 开着的时候退到后台:关;回来:开
    await b.js(`__vis('hidden')`); await sleep(200)
    s = await h.st()
    ok('to the background with the camera on: camera off', s.scan === 'off' && s.live === 0, s)
    await b.js(`__vis('visible')`); await sleep(200)
    await b.js(`__allow()`)
    s = await h.until((x) => x.scan === 'on')
    ok('and on again in front', s.scan === 'on' && s.asked === 3, s)
    ok('no page errors', b.logs.length === 0, b.logs)
  } finally { await b.close() }
}
process.exitCode = ok.done() ? 1 : 0
