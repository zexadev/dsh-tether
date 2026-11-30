// 扫码配对对着真后端:真的 sidecar 给出主机 ID 和配对码 → 电脑端那份编码器编成二维码 → 画成一帧放进
// 桌面 App(WebView2)的假摄像头 → App 里扫到、配对、进会话。node scripts/app-test/e2e-scan.mjs
import { wipe, startHost, startApp, checker, sleep, WORK } from './e2e-lib.mjs'
import { loadEncoder, draw, writeY4M } from './qr-lib.mjs'
import { mkdirSync } from 'node:fs'
import { OUT } from './paths.mjs'
const ok = checker()
wipe()
mkdirSync(WORK, { recursive: true })
const qrMatrix = loadEncoder(process.env.QR_SRC || undefined)
const host = await startHost('hostA')
const line = host.id + '#' + host.code
const file = (WORK + 'cam.y4m').replaceAll('/', '\\')
writeY4M(WORK + 'cam.y4m', draw(qrMatrix(line), { size: 340, cy: 590, rotate: 4 }))
const app = await startApp(9344, `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream --use-file-for-fake-video-capture="${file}"`)
const st = () => app.js(`JSON.stringify({ layers: layers.join(), link: link.status, scan: scan.state, via: pairVia, hosts: book.hosts.map(function (h) { return h.label }).join(), jsqr: typeof window.jsQR, video: document.getElementById('scan-video').videoWidth + 'x' + document.getElementById('scan-video').videoHeight })`).then(JSON.parse)
const until = async (pred, ms = 15000) => { const end = Date.now() + ms; let s; while (Date.now() < end) { s = await st(); if (pred(s)) return s; await sleep(150) } return s }
const text = (sel) => app.js(`(function () { var el = document.querySelector(${JSON.stringify(sel)}); return el ? el.textContent.replace(/\\s+/g, '') : null })()`)
try {
  await sleep(4000)   // 主机刚起来的头几秒别人查不到它
  let s = await st()
  ok('fresh app, scanning available', s.layers === '' && s.hosts === '' && (await app.js('canScan')) === true && !(await app.js(`document.getElementById('opt-qr').classList.contains('hidden')`)), s)
  await app.js(`document.getElementById('pc-empty-add').click()`); await sleep(600)
  await app.js(`document.getElementById('opt-qr').click()`)
  s = await until((x) => x.scan === 'on' || x.layers.endsWith('sheet-confirm'))
  ok('camera opens inside the app, recogniser loaded from the bundled assets', (s.scan === 'on' || s.layers.endsWith('sheet-confirm')) && s.jsqr === 'function', s)
  await app.shot('scan_01')
  s = await until((x) => x.layers === 'add,scan,sheet-confirm')
  ok('the host\'s real pairing line read off the camera', s.layers === 'add,scan,sheet-confirm' && s.via === 'scan' && (await text('#found-id')) === host.id.slice(0, 8) + '…' + host.id.slice(-4) && (await text('#found-code')) === host.code, [s, await text('#found-id'), await text('#found-code')])
  await app.js(`document.getElementById('pair-label').value = '扫来的'`)
  await app.js(`document.getElementById('pair-go').click()`)
  s = await until((x) => x.layers === 'session' && x.link === 'live', 30000)
  ok('paired and in the session', s.layers === 'session' && s.link === 'live' && s.hosts === '扫来的' && s.scan === 'off', s)
  ok('host side saw the pairing', host.events.some((e) => e.type === 'pairing-done') && host.events.some((e) => e.type === 'proxy-opened'))
  await sleep(1000)
  await app.shot('scan_02_session')

  // 同一个码用过就作废了:断开、删掉,再去扫还对着镜头的那张
  await app.js(`history.back()`); await sleep(500)
  await app.js(`document.getElementById('pc-more').click()`); await sleep(400)
  await app.js(`document.querySelector('#menu-rows [data-act="delete"]').click()`); await sleep(400)
  await app.js(`document.getElementById('delete-go').click()`); await sleep(1200)
  s = await st()
  ok('deleted, back to no computers', s.hosts === '' && s.layers === '' && s.link === 'off', s)
  await app.js(`document.getElementById('pc-empty-add').click()`); await sleep(600)
  await app.js(`document.getElementById('opt-qr').click()`)
  s = await until((x) => x.layers === 'add,scan,sheet-confirm')
  await app.js(`document.getElementById('pair-go').click()`)
  await sleep(6000)
  const err = await app.js(`document.getElementById('pair-error').textContent`), btn = await app.js(`document.getElementById('pair-go').textContent`)
  ok('a used code is refused by the real host, the app offers to scan again', btn === '重新扫码' && /失效|不正确|拒绝/.test(err), [err, btn])
  await app.js(`document.getElementById('pair-go').click()`)
  s = await until((x) => x.layers === 'add,scan' && x.scan === 'on')
  await sleep(1500)
  const tip = await app.js(`document.getElementById('scan-tip').classList.contains('on') ? document.getElementById('scan-tip').textContent : ''`)
  s = await st()
  ok('still looking at the dead code: told so, not offered again', tip === '这个码已经不能用了' && s.layers === 'add,scan', [tip, s])
  await app.shot('scan_03_dead')
  ok('no page errors', app.pageErrors.length === 0, app.pageErrors)
} catch (e) {
  console.log('ABORT', e.message)
  console.log('page errors:', app.pageErrors.join(' | '))
  ok('ran to the end', false)
} finally {
  await app.stop()
  await host.stop()
  try { const { cpSync, rmSync } = await import('node:fs'); rmSync(OUT + 'e2e_scan', { recursive: true, force: true }); cpSync(WORK + 'shots', OUT + 'e2e_scan', { recursive: true }) } catch {}
  wipe()
  process.exitCode = ok.done() ? 1 : 0
}
