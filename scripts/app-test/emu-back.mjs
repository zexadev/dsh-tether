// 安卓(模拟器)上的返回键。node scripts/app-test/emu-back.mjs
//   没经过触摸打开的层、点屏幕打开的层、冷启动直接进的会话、dsh 界面在 iframe 里自己压的历史、最底层按返回
import { ensureEmulator } from './emu-boot.mjs'
import { startHost, wipe, WORK } from './e2e-lib.mjs'
import { PKG, OUT, sh, launch, attach, startApp, stopApp, screen, back, focus, sleep, checker } from './emu-lib.mjs'
import { mkdirSync } from 'node:fs'
await ensureEmulator()
const ok = checker()
wipe(); mkdirSync(WORK, { recursive: true }); mkdirSync(OUT, { recursive: true })
const host = await startHost('hostA')
const inApp = () => /dshtether/.test(focus())
let app = null
const st = () => app.js(`JSON.stringify({ layers: layers.join(), link: link.status, len: history.length, n: history.state && history.state.n, vis: document.visibilityState })`).then(JSON.parse)
const until = async (pred, ms = 15000) => { const end = Date.now() + ms; let s; while (Date.now() < end) { s = await st(); if (pred(s)) return s; await sleep(200) } return s }
try {
  app = await launch()
  ok('page took over the back key', (await app.js(`typeof window.__TAURI__.app.onBackButtonPress`)) === 'function')

  console.log('一、脚本打开的层(没有任何触摸)')
  await app.js(`openLayer('add')`); await sleep(800)
  let s = await st()
  ok('layer open', s.layers === 'add' && s.n === 1, s)
  back(); await sleep(900)
  s = await st()
  ok('back key closes it and the app stays in front', s.layers === '' && s.vis === 'visible' && inApp(), [s, focus()])

  console.log('二、点屏幕打开的层,一次关一层')
  await app.tap('#pc-empty-add'); await sleep(800)
  await app.tap('#opt-code'); await sleep(800)
  s = await st()
  ok('two layers', s.layers === 'add,sheet-paste', s)
  back(); await sleep(800)
  ok('first press closes the sheet', (await st()).layers === 'add' && inApp())
  back(); await sleep(800)
  ok('second press closes the page', (await st()).layers === '' && inApp())

  console.log('三、最底层按返回:退到后台,不销毁')
  await app.js(`window.__mark = 'same page'`)
  const pid = sh('pidof ' + PKG).trim()
  back(); await sleep(1500)
  s = await st()
  ok('app left to the background', !inApp() && s.vis === 'hidden' && s.layers === '', [focus(), s])
  ok('process still there', sh('pidof ' + PKG).trim() === pid)
  startApp(); await sleep(1500)
  ok('coming back: the same page, nothing reloaded', inApp() && (await app.js(`window.__mark`)) === 'same page' && (await st()).vis === 'visible', [focus()])

  console.log('四、冷启动直接进会话(整个过程没有触摸),按返回')
  // 先配上一台:直接发命令(配对的界面流程在别处验过)
  await sleep(2500)
  await app.js(`window.__TAURI__.core.invoke('pair', { peer: ${JSON.stringify(host.id)}, code: ${JSON.stringify(host.code)}, name: 'emu', label: '甲' })`)
  s = await until((x) => x.link === 'live', 60000)
  ok('paired with the real host', s.link === 'live', s)
  app.close()
  stopApp(); await sleep(800)
  startApp()
  app = await attach()
  s = await until((x) => x.layers === 'session' && x.link === 'live', 60000)
  ok('cold start went straight into the session', s.layers === 'session' && s.link === 'live' && s.n === 1, s)
  await sleep(1500)
  screen('back_01_session')

  console.log('五、dsh 界面在 iframe 里自己压了一条历史(测试里的 dsh 界面是原型页:外面一层壳,里面一层 App)')
  const frameOrigin = await app.js(`new URL(shown.url).origin`)
  const frames = () => app.contexts.filter((c) => c.origin === frameOrigin && c.auxData && c.auxData.isDefault)
  const evalIn = async (ctx, expression, userGesture = false) => { const r = await app.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, contextId: ctx.id, userGesture }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
  const report = async () => { const out = []; for (const c of frames()) out.push(await evalIn(c, `location.pathname + ' state=' + JSON.stringify(history.state) + ' pops=' + (window.__pops || 0)`)); return out }
  const watch = async () => { for (const c of frames()) await evalIn(c, `window.__pops = 0; window.__w || (window.__w = 1, window.addEventListener('popstate', function () { window.__pops++ }))`) }
  const pushInFrame = async () => { const inner = frames()[frames().length - 1]; await evalIn(inner, `history.pushState({ inFrame: 1 }, '')`, true); await sleep(300) }
  await watch()
  // App 给 dsh 界面(所有 frame)挂的两个标记:版本号,和「我自己有电脑列表那一页」
  const marks = []
  for (const c of frames()) marks.push(await evalIn(c, `JSON.stringify([window.__DSH_TETHER_APP__, window.__DSH_TETHER_NAV__])`))
  ok('every frame of the dsh page carries both markers', marks.length >= 1 && marks.every((x) => /^\["\d+\.\d+\.\d+",true\]$/.test(x)), marks)
  let before = (await st()).len
  await pushInFrame()
  ok('frame pushed an entry onto the shared history', (await st()).len === before + 1, [(await st()).len, before])
  back(); await sleep(1200)
  s = await st()
  let seen = await report()
  ok('back key goes back inside the frame first (it gets the popstate), session stays', s.layers === 'session' && inApp() && seen.some((x) => /pops=1/.test(x)) && seen.every((x) => /state=null/.test(x)), [s, seen])

  back(); await sleep(1000)
  s = await st()
  ok('next press closes the session, app stays in front, connection kept', s.layers === '' && s.link === 'live' && s.vis === 'visible' && inApp(), [s, focus()])
  screen('back_02_tabs')

  // 会话页关过一次再进来(iframe 还是原来那个):iframe 里压的历史照样先退它的。
  // 没有 frame-history.js 那一步登记的话,这里 iframe 收不到 popstate
  await app.tap('#pc-go'); await sleep(900)
  ok('session open again, same frame', (await st()).layers === 'session')
  await watch()
  await pushInFrame()
  back(); await sleep(1200)
  s = await st(); seen = await report()
  ok('reopened session: back key still reaches the entry the frame pushed', s.layers === 'session' && inApp() && seen.some((x) => /pops=1/.test(x)) && seen.every((x) => /state=null/.test(x)), [s, seen])
  back(); await sleep(900)
  ok('next press closes the session', (await st()).layers === '' && inApp())
  // 再来一轮,确认不是只管一次
  await app.tap('#pc-go'); await sleep(900)
  await watch(); await pushInFrame()
  back(); await sleep(1200)
  s = await st(); seen = await report()
  ok('and again on the third visit', s.layers === 'session' && seen.some((x) => /pops=1/.test(x)) && seen.every((x) => /state=null/.test(x)), [s, seen])
  back(); await sleep(900)
  ok('closed', (await st()).layers === '' && inApp())
  ok('no page errors', app.errors.length === 0, app.errors)
} catch (e) {
  console.log('ABORT', e.message)
  try { screen('back_abort') } catch {}
  ok('ran to the end', false)
} finally {
  if (app) app.close()
  await host.stop()
  process.exitCode = ok.done() ? 1 : 0
}
