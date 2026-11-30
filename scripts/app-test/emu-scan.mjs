// 安卓(模拟器,Android 13 / WebView 109)上的扫码:
//   一、相机权限这条路走真的:系统授权框 → 不允许 → 再问 → 再不允许 → 系统设置 → 给了权限 → 相机画面(模拟器的虚拟场景相机)
//   二、认码和配对:虚拟场景里摆不出一张对着镜头的码,这一段把相机画面换成页面里画的一张码(canvas.captureStream),
//       内容是真 sidecar 给的配对码;后面的认码、配对、进会话全是真的。
// node scripts/app-test/emu-scan.mjs   (模拟器没开会先开;包先用 emu-build.sh 打好)
import { mkdirSync } from 'node:fs'
import { startHost, wipe, WORK } from './e2e-lib.mjs'
import { loadEncoder } from './qr-lib.mjs'
import { PKG, OUT, sh, launch, screen, back, focus, sleep, checker } from './emu-lib.mjs'
import { ensureEmulator } from './emu-boot.mjs'
const ok = checker()
wipe()
mkdirSync(WORK, { recursive: true }); mkdirSync(OUT, { recursive: true })
await ensureEmulator()
const host = await startHost('hostA')
const line = host.id + '#' + host.code
const matrix = loadEncoder(process.env.QR_SRC || undefined)(line)

/** 系统界面里的一颗按钮:按 resource-id 里的关键字找,点它的正中。找不到返回 false */
function tapSystem(...ids) {
  sh('uiautomator dump /sdcard/ui.xml >/dev/null')
  const xml = sh('cat /sdcard/ui.xml')
  for (const id of ids) {
    const m = new RegExp(`resource-id="[^"]*${id}"[^>]*bounds="\\[(\\d+),(\\d+)\\]\\[(\\d+),(\\d+)\\]"`).exec(xml)
    if (m) { sh(`input tap ${(+m[1] + +m[3]) >> 1} ${(+m[2] + +m[4]) >> 1}`); return id }
  }
  return false
}
const waitFocus = async (re, ms = 8000) => { const end = Date.now() + ms; let f; while (Date.now() < end) { f = focus(); if (re.test(f)) return f; await sleep(250) } return f }
let app = null
try {
  app = await launch()
  // 模拟器(不是 App)在画「添加电脑」页时会整个退出,原因还没查清;先把那页上最重的两样东西藏起来再过
  await app.js(`(function () { var s = document.createElement('style'); s.textContent = '.pair-hero, .opt-art { display: none !important }'; document.head.append(s) })()`)
  // 数一数页面去要了几次相机
  await app.js(`(function () { var real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); window.__asked = 0; window.__real = real
    navigator.mediaDevices.getUserMedia = function (c) { window.__asked++; return (window.__fake || real)(c) } })()`)
  const st = () => app.js(`JSON.stringify({ layers: layers.join(), link: link.status, scan: scan.state, via: pairVia, asked: window.__asked, hosts: book.hosts.map(function (h) { return h.label }).join(), video: document.getElementById('scan-video').videoWidth + 'x' + document.getElementById('scan-video').videoHeight, vis: document.visibilityState })`).then(JSON.parse)
  const until = async (pred, ms = 15000) => { const end = Date.now() + ms; let s; while (Date.now() < end) { s = await st(); if (pred(s)) return s; await sleep(200) } return s }
  let s = await st()
  ok('fresh app on Android', s.layers === '' && s.hosts === '', s)

  console.log('一、相机权限')
  await app.tap('#pc-empty-add'); await sleep(900)
  await app.tap('#opt-qr')
  let f = await waitFocus(/GrantPermissionsActivity/)
  ok('the system asks for the camera', /GrantPermissionsActivity/.test(f), f)
  s = await st()
  ok('while the dialog is up the page is hidden and keeps its one pending request', s.vis === 'hidden' && s.scan === 'starting' && s.asked === 1, s)
  screen('scan_01_ask')
  ok('refuse', !!tapSystem('permission_deny_button', 'permission_deny_and_dont_ask_again_button'))
  f = await waitFocus(/MainActivity/)
  s = await until((x) => x.scan === 'noperm', 6000)
  await sleep(800)
  s = await st()
  ok('refused: says no camera access, and the dialog does not come back by itself', s.scan === 'noperm' && s.asked === 1 && /MainActivity/.test(focus()), [s, focus()])
  screen('scan_02_noperm')
  ok('text on the page', (await app.text('#scan .scan-none')) === 'No camera access Turn on', await app.text('#scan .scan-none'))

  await app.tap('#scan-grant')
  f = await waitFocus(/GrantPermissionsActivity/, 5000)
  ok('turn on: the system still asks (second and last time)', /GrantPermissionsActivity/.test(f), f)
  ok('refuse again', !!tapSystem('permission_deny_and_dont_ask_again_button', 'permission_deny_button'))
  await waitFocus(/MainActivity/)
  s = await until((x) => x.scan === 'noperm' && x.asked === 2, 6000)
  ok('still no access', s.scan === 'noperm' && s.asked === 2, s)

  await app.tap('#scan-grant')
  f = await waitFocus(/settings/i, 8000)
  s = await st()
  ok('turn on once more: the system will not ask any more, so its settings page for the app opens', /settings/i.test(f), f)
  ok('and the camera was not asked for a pointless third time', s.asked === 2, s)
  screen('scan_03_settings')
  sh(`pm grant ${PKG} android.permission.CAMERA`)   // 人在设置里把相机权限打开
  back()
  await waitFocus(/MainActivity/)
  s = await until((x) => x.scan === 'on', 15000)
  ok('back from settings with access granted: the camera opens by itself', s.scan === 'on' && s.video !== '0x0', s)
  await sleep(1200)
  screen('scan_04_camera')
  const px = JSON.parse(await app.js(`(function () { var c = scanCanvas, d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data, min = 255, max = 0
    for (var i = 0; i < d.length; i += 4) { var y = (d[i] + d[i + 1] + d[i + 2]) / 3; if (y < min) min = y; if (y > max) max = y }
    return JSON.stringify({ min: Math.round(min), max: Math.round(max), turn: scan.turn }) })()`))
  ok('real camera pixels reach the recogniser (not a black frame)', px.max - px.min > 60 && px.turn > 3, px)
  back(); await sleep(700)
  s = await st()
  ok('back key closes the scan page, camera off', s.layers === 'add' && s.scan === 'off', s)

  console.log('二、认码、配对(相机画面换成页面里画的那张码)')
  await app.js(`(function () {
    var M = ${JSON.stringify(matrix.map((row) => row.join('')))}, n = M.length, c = document.createElement('canvas')
    c.width = 720; c.height = 1280
    var g = c.getContext('2d'), cell = 8, size = (n + 8) * cell, x0 = (720 - size) / 2, y0 = 560 - size / 2, k = 0
    function paint() {
      g.fillStyle = '#6a6f78'; g.fillRect(0, 0, 720, 1280)
      g.fillStyle = '#fff'; g.fillRect(x0, y0, size, size)
      g.fillStyle = '#111'
      for (var y = 0; y < n; y++) for (var x = 0; x < n; x++) if (M[y][x] === '1') g.fillRect(x0 + (x + 4) * cell, y0 + (y + 4) * cell, cell, cell)
      g.fillStyle = k++ % 2 ? '#6a6f78' : '#6b7079'; g.fillRect(0, 0, 2, 2)   // 每帧动一个角,画面才一直有新帧
    }
    paint(); setInterval(paint, 100)
    window.__fake = function () { return Promise.resolve(c.captureStream(10)) }
  })()`)
  await app.tap('#opt-qr')
  s = await until((x) => x.layers === 'add,scan,sheet-confirm', 20000)
  ok('pairing code recognised inside the Android WebView', s.layers === 'add,scan,sheet-confirm' && s.via === 'scan' && (await app.text('#found-code')).replace(/ /g, '') === host.code, [s, await app.text('#found-code')])
  await sleep(500)
  screen('scan_05_confirm')
  await app.tap('#pair-go')
  s = await until((x) => x.layers === 'session' && x.link === 'live', 60000)
  ok('paired with the real host from the Android app, session live', s.layers === 'session' && s.link === 'live' && s.scan === 'off', s)
  ok('host side saw it', host.events.some((e) => e.type === 'pairing-done') && host.events.some((e) => e.type === 'proxy-opened'), host.events.map((e) => e.type).join())
  await sleep(2500)
  screen('scan_06_session')
  ok('no page errors', app.errors.length === 0, app.errors)
} catch (e) {
  console.log('ABORT', e.message)
  try { screen('scan_abort') } catch {}
  ok('ran to the end', false)
} finally {
  if (app) app.close()
  await host.stop()
  process.exitCode = ok.done() ? 1 : 0
}
