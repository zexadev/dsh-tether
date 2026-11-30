// 安卓模拟器(WebView 109)上的新界面介绍:把 App 摆成「从旧版升上来」的样子(主机簿里有电脑、没放过介绍),
// 重开,真的点屏幕一步步走完。node scripts/app-test/emu-intro.mjs   (App 里要已经配过一台电脑:先跑过 emu-back.mjs)
import { ensureEmulator } from './emu-boot.mjs'
import { launch, attach, startApp, stopApp, screen, back, focus, sleep, checker } from './emu-lib.mjs'
await ensureEmulator()
const ok = checker()
let app = await launch({ fresh: false })
const st = () => app.js(`JSON.stringify({ shown: !document.getElementById('intro').classList.contains('hidden'), step: document.getElementById('intro').dataset.step, landed: document.getElementById('intro').classList.contains('landed'),
  key: localStorage.getItem('dsh-tether:intro-tabs'), layers: layers.join(), link: link.status, tab: tabIds[tab], hosts: book.hosts.length, tabs: tabIds.length,
  minis: document.querySelectorAll('#intro-minis .mini').length, title: document.getElementById('intro-title').textContent, next: document.getElementById('intro-next').textContent })`).then(JSON.parse)
const until = async (pred, ms = 8000) => { const end = Date.now() + ms; let s; while (Date.now() < end) { s = await st(); if (pred(s)) return s; await sleep(80) } return s }
try {
  await sleep(1000)
  let s = await st()
  if (!s.hosts) {
    // App 里还没配过电脑:起一台真的 sidecar 配上(配对的界面流程在别的组里验,这里直接发命令),配完它就可以关了
    const { startHost, wipe } = await import('./e2e-lib.mjs')
    wipe()
    const host = await startHost('hostA')
    await sleep(4000)
    await app.js(`window.__TAURI__.core.invoke('pair', { peer: ${JSON.stringify(host.id)}, code: ${JSON.stringify(host.code)}, name: 'emu', label: '甲' }).catch(function () {})`)
    for (let i = 0; i < 300; i++) { s = await st(); if (s.hosts) break; await sleep(200) }
    await host.stop()
    if (!s.hosts) throw new Error('could not pair a host for the test')
    await app.js(`window.__TAURI__.core.invoke('disconnect').catch(function () {}); if (layers.length) history.go(-layers.length)`)
    await sleep(800)
    s = await st()
  }
  ok('before: tour already marked as seen on this install', s.key === 'done' && !s.shown, s)
  // 摆成没放过的样子,杀掉 App 重开。WebView 的本机存储是过几秒才落盘的,刚改完就杀,改动会丢(试过),所以等一会儿。
  // 不用「刷新页面」代替重开:WebView 109 上刷新之后顶部安全区变成 0,页面顶到状态栏底下去了,截出来的图不是真实的样子
  await app.js(`localStorage.removeItem('dsh-tether:intro-tabs')`)
  await sleep(9000)
  app.close()
  stopApp(); await sleep(800)
  startApp()
  app = await attach()
  s = await st()
  ok('upgrader opens the new version: the tour starts, nothing connects', s.shown && s.layers === '' && s.link === 'off' && s.key === null, s)
  screen('intro_01_start')
  s = await until((x) => x.step === 'out'); await sleep(600); screen('intro_02_out')
  s = await until((x) => x.step === 'split'); await sleep(500); screen('intro_03_split')
  s = await until((x) => x.step === 'pages'); await sleep(1000); screen('intro_04_pages')
  ok('demo ran through to the small screens', s.step === 'pages' && s.minis === s.tabs, s)
  const ids = JSON.parse(await app.js('JSON.stringify(tabIds)'))
  for (let k = 0; k < ids.length; k++) {
    await app.tap('#intro-next')
    s = await until((x) => x.step === ids[k] && x.landed && x.tab === ids[k], 5000)
    await sleep(700)
    screen('intro_05_step' + (k + 1))
    ok('step ' + (k + 1) + ': ' + ids[k], s.step === ids[k] && s.landed && s.tab === ids[k] && s.shown, s)
  }
  ok('last step offers to get started', s.next === 'Get started', s.next)
  await app.tap('#intro-next'); await sleep(700)
  s = await st()
  ok('finished: gone, remembered, on the first tab, still not connected by itself', !s.shown && s.key === 'done' && s.tab === 'tab-1' && s.layers === '', s)
  screen('intro_06_after')
  ok('no page errors', app.errors.length === 0, app.errors)
} catch (e) {
  console.log('ABORT', e.message)
  try { screen('intro_abort') } catch {}
  ok('ran to the end', false)
} finally {
  if (app) app.close()
  process.exitCode = ok.done() ? 1 : 0
}
