// 安卓模拟器上的 App:起停、接上它那个 WebView 的调试口、截屏、按返回键、点屏幕。
// 模拟器是放在仓库里的那台(AVD 在 tmp_avd/,端口 5570,见 emu-boot.mjs),包是 debug 的 cc.zexa.dshtether.dev(见 emu-build.sh)。
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
export const E = process.env.ANDROID_SERIAL_TEST || 'emulator-5570', PKG = 'cc.zexa.dshtether.dev'
import { ROOT, OUT as BASE } from './paths.mjs'
export const OUT = BASE + 'emu/'
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const adb = (...args) => execFileSync('adb', ['-s', E, ...args], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] })
export const sh = (cmd) => adb('shell', cmd)
export function stopApp() { sh('am force-stop ' + PKG) }
/** 清掉 App 的数据(主机簿、偏好、权限都回到刚装上的样子) */
export function clearApp({ notify = true } = {}) {
  sh('pm clear ' + PKG)
  // 通知权限先给上:不然一开机系统的授权框就盖在最上面(要看那张框本身时传 notify: false)
  if (notify) sh(`pm grant ${PKG} android.permission.POST_NOTIFICATIONS`)
}
export function startApp() { sh(`am start -n ${PKG}/cc.zexa.dshtether.MainActivity`) }
export const back = () => sh('input keyevent 4')
export function screen(name) {
  mkdirSync(OUT, { recursive: true })
  writeFileSync(OUT + name + '.png', execFileSync('adb', ['-s', E, 'exec-out', 'screencap', '-p'], { maxBuffer: 64 << 20, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }))
}
/** 现在最前面的是哪个窗口 / 活动 */
export const focus = () => (sh('dumpsys window | grep -E "mCurrentFocus"').trim().match(/\{[^}]*\s(\S+)\}/) || [])[1] || ''

export async function attach(port = 9555) {
  let pid = ''
  for (let i = 0; i < 50 && !pid; i++) { try { pid = sh('pidof ' + PKG).trim() } catch {} if (!pid) await sleep(200) }
  if (!pid) throw new Error('app not running')
  let url = null
  for (let i = 0; i < 100 && !url; i++) {
    try {
      adb('forward', 'tcp:' + port, 'localabstract:webview_devtools_remote_' + pid)
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json()
      url = list.find((x) => x.type === 'page' && /tauri\.localhost/.test(x.url))?.webSocketDebuggerUrl
    } catch {}
    if (!url) await sleep(200)
  }
  if (!url) throw new Error('webview page not found')
  const ws = new WebSocket(url)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let seq = 0
  const waiting = new Map(), errors = [], contexts = []
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && waiting.has(m.id)) { const { res, rej } = waiting.get(m.id); waiting.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result) }
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text)
    // 页面里每个框架(含跨源的 iframe)各有自己的执行环境,记下来好进去看
    else if (m.method === 'Runtime.executionContextCreated') contexts.push(m.params.context)
    else if (m.method === 'Runtime.executionContextDestroyed') { const i = contexts.findIndex((c) => c.id === m.params.executionContextId); if (i >= 0) contexts.splice(i, 1) }
    else if (m.method === 'Runtime.executionContextsCleared') contexts.length = 0
  }
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })) })
  await send('Runtime.enable')
  const js = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }
  for (let i = 0; i < 100 && !(await js(`!!(window.__TAURI__ && typeof layers !== 'undefined' && !document.getElementById('root').classList.contains('booting'))`).catch(() => false)); i++) await sleep(100)
  const dpr = await js('devicePixelRatio')
  const app = { pid, send, js, errors, dpr, contexts }
  /** 在某个框架的执行环境里求值(origin 开头对得上的最后一个,比如会话页里 dsh 界面那个 iframe) */
  app.jsIn = async (originPrefix, expression, userGesture = false) => {
    const ctx = [...contexts].reverse().find((c) => c.origin.startsWith(originPrefix) && c.auxData && c.auxData.isDefault)
    if (!ctx) throw new Error('no frame with origin ' + originPrefix + '; have ' + contexts.map((c) => c.origin).join(', '))
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, contextId: ctx.id, userGesture })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }
  /** 真的点一下屏幕(系统的触摸事件,带用户激活),点在某个元素的正中 */
  app.tap = async (sel) => {
    let p = null
    for (let i = 0; i < 40; i++) {
      const r = await js(`(function () { var el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; var r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, at = document.elementFromPoint(x, y); return [x, y, !!at && (at === el || el.contains(at) || at.contains(el))] })()`)
      if (!r) throw new Error('no element ' + sel)
      const still = p && Math.abs(p[0] - r[0]) < .5 && Math.abs(p[1] - r[1]) < .5
      p = r
      if (still && r[2]) break
      await sleep(60)
    }
    sh(`input tap ${Math.round(p[0] * dpr)} ${Math.round(p[1] * dpr)}`)
  }
  app.text = (sel) => js(`(function () { var el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; var w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), out = [], n; while ((n = w.nextNode())) { var s = n.data.replace(/\\s+/g, ' ').trim(); if (s) out.push(s) } return out.join(' ') })()`)
  app.close = () => { try { ws.close() } catch {} }
  return app
}
const APK = ROOT + 'app/src-tauri/gen/android/app/build/outputs/apk/x86_64/debug/app-x86_64-debug.apk'
export function install() {
  const out = execFileSync('adb', ['-s', E, 'install', '-r', '-t', APK], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 240000, stdio: ['ignore', 'pipe', 'pipe'] })
  sh('sync')   // 模拟器要是随后崩了,没落盘的安装会丢,下次开机还是旧包
  return out.trim().split(/\s+/).pop()
}
/**
 * 起 App 并接上;包里的界面要是和本地 app/ui 不一样(没装过、装的是旧的、上次装完模拟器就崩了),重装了再来。
 * fresh 为 true 时先清掉 App 的数据。
 */
export async function launch({ fresh = true, notify = true } = {}) {
  const FILES = ['main.js', 'style.css', 'index.html', 'i18n.js']
  const norm = (t) => t.replace(/\r\n/g, '\n')
  const local = FILES.map((f) => norm(readFileSync(ROOT + 'app/ui/' + f, 'utf8')))
  for (let round = 0; round < 2; round++) {
    let has = false
    try { has = sh('pm list packages ' + PKG).includes(PKG) } catch {}
    // 装上去的是不是本地现在这个包:装的时候在设备上留一个指纹(包的大小 + 修改时间),对不上就重装。
    // 只比界面文件不够——原生代码改了界面文件不变
    const st = statSync(APK), stamp = st.size + '-' + Math.round(st.mtimeMs)
    let onDevice = ''
    try { onDevice = sh('cat /data/local/tmp/dsh_apk_stamp 2>/dev/null').trim() } catch {}
    if (!has || onDevice !== stamp) { console.log('install:', install()); sh(`echo ${stamp} > /data/local/tmp/dsh_apk_stamp; sync`) }
    stopApp()
    if (fresh) clearApp({ notify })
    startApp()
    const app = await attach()
    const served = JSON.parse(await app.js(`Promise.all(${JSON.stringify(FILES)}.map(function (f) { return fetch(f).then(function (r) { return r.text() }) })).then(JSON.stringify)`)).map(norm)
    if (served.every((t, i) => t === local[i])) return app
    app.close()
    if (round === 1) throw new Error('the installed build still does not carry the current app/ui (rebuild the APK?)')
    console.log('installed build is stale; install:', install())
    sh(`echo ${stamp} > /data/local/tmp/dsh_apk_stamp; sync`)
  }
}
export function checker() {
  let pass = 0, fail = 0
  const ok = (name, cond, extra) => { if (cond) { pass++; console.log('  ok  ', name) } else { fail++; console.log('  FAIL', name, extra === undefined ? '' : JSON.stringify(extra)) } }
  ok.done = () => { console.log(`pass ${pass}  fail ${fail}`); return fail }
  return ok
}
