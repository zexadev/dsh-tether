// 端到端的小工具:真的 sidecar(隔离的数据目录,代理目标指到预览用的静态服务)+ 真的 App(桌面上跑,WebView2 开调试口)。
// App 的数据目录是 %APPDATA%/cc.zexa.dshtether —— 这台电脑上本来没有,测完整个删掉。
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { rmSync, mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

import { ROOT, WORK, PORT } from './paths.mjs'
import { startServer } from './serve.mjs'
export { ROOT, WORK }
export const APPDATA = process.env.APPDATA.replaceAll('\\', '/') + '/cc.zexa.dshtether/'
const LOCALDATA = process.env.LOCALAPPDATA.replaceAll('\\', '/') + '/cc.zexa.dshtether/'
const HOST_EXE = ROOT + 'target/debug/tether-host.exe'
const APP_EXE = ROOT + 'target/debug/dsh-tether-app.exe'
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 上一次没收干净的测试进程(只认命令行里带 tmp_e2e 的 sidecar 和 WebView,以及 App 本身;用户自己那个 dsh 带的 sidecar 不碰) */
export function killStray() {
  spawnSync('powershell', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'tether-host.exe' -and $_.CommandLine -like '*tmp_e2e*') -or ($_.Name -eq 'dsh-tether-app.exe') -or ($_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -like '*tmp_e2e*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"])
}
export function wipe() {
  killStray()
  for (const dir of [WORK, APPDATA, LOCALDATA]) { try { rmSync(dir, { recursive: true, force: true }) } catch {} }
}

/** 一个没在跑的主机的 ID(密钥是真的,只是没人监听):连它就是「连不上」 */
export function ghostId(name = 'ghost') {
  const dir = WORK + name
  mkdirSync(dir, { recursive: true })
  const r = spawnSync(HOST_EXE, ['id', '--data-dir', dir], { encoding: 'utf8' })
  return r.stdout.trim().split(/\s+/).pop()
}

/** 起一个 sidecar。proxyTarget 默认指到测试用的静态服务(serve.mjs) */
export async function startHost(name = 'host', { pair = true, proxyTarget = '127.0.0.1:' + PORT } = {}) {
  await startServer()   // sidecar 的代理目标:手机上会话页里看到的就是它给的那一页
  const dir = WORK + name
  mkdirSync(dir, { recursive: true })
  const args = ['host', '--data-dir', dir, '--lang', 'zh', '--proxy-target', proxyTarget]
  if (pair) args.push('--pair')
  const proc = spawn(HOST_EXE, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  const events = [], log = []
  const host = { name, id: null, code: null, events, log, proc }
  createInterface({ input: proc.stdout }).on('line', (line) => {
    let msg; try { msg = JSON.parse(line) } catch { log.push('OUT ' + line); return }
    events.push(msg)
    if (msg.type === 'ready') host.id = msg.endpoint_id
    if (msg.type === 'pairing') host.code = msg.code
  })
  createInterface({ input: proc.stderr }).on('line', (line) => log.push(line))
  host.send = (msg) => proc.stdin.write(JSON.stringify(msg) + '\n')
  host.waitFor = async (type, ms = 15000, from = 0) => {
    const until = Date.now() + ms
    while (Date.now() < until) {
      const hit = events.slice(from).find((e) => e.type === type)
      if (hit) return hit
      await sleep(50)
    }
    throw new Error(`host ${name}: no "${type}" within ${ms}ms; got ${events.map((e) => e.type).join(',')} | ${log.slice(-3).join(' | ')}`)
  }
  /** 开一个新的配对窗口,返回新码 */
  host.newCode = async () => { const from = events.length; host.send({ type: 'pairing-begin' }); return (await host.waitFor('pairing', 8000, from)).code }
  host.stop = async () => { try { proc.kill() } catch {} await sleep(200) }
  await host.waitFor('ready', 30000)
  if (pair) await host.waitFor('pairing', 8000)
  return host
}

/** 起 App(桌面),接上它那个 WebView 的调试口 */
export async function startApp(port = 9344, browserArgs = '') {
  mkdirSync(WORK + 'webview', { recursive: true })
  const proc = spawn(APP_EXE, [], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port + (browserArgs ? ' ' + browserArgs : ''), WEBVIEW2_USER_DATA_FOLDER: (WORK + 'webview').replaceAll('/', '\\') },
  })
  const log = []
  createInterface({ input: proc.stdout }).on('line', (l) => log.push(l))
  createInterface({ input: proc.stderr }).on('line', (l) => log.push(l))
  let url = null
  for (let i = 0; i < 300 && !url; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const page = list.find((x) => x.type === 'page' && /tauri\.localhost/.test(x.url))
      if (page) url = page.webSocketDebuggerUrl
    } catch {}
    if (!url) await sleep(100)
  }
  if (!url) { proc.kill(); throw new Error('app webview not found: ' + log.slice(-5).join(' | ')) }
  const ws = new WebSocket(url)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let seq = 0
  const waiting = new Map(), pageErrors = []
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && waiting.has(msg.id)) { const { res, rej } = waiting.get(msg.id); waiting.delete(msg.id); msg.error ? rej(new Error(msg.error.message)) : res(msg.result) }
    else if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text)
  }
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })) })
  await send('Runtime.enable')
  await send('Page.enable')
  const js = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }
  // 页面可能还在加载:等到 Tauri 的全局对象挂上
  for (let i = 0; i < 100 && !(await js(`!!(window.__TAURI__ && window.__TAURI__.event && window.__TAURI__.core)`)); i++) await sleep(100)
  // 把后端发的事件都记下来
  await js(`(function () { if (window.__ev) return; window.__ev = [];
    ['remote:state', 'remote:proxy-ready', 'remote:path', 'local:state'].forEach(function (name) {
      window.__TAURI__.event.listen(name, function (e) { window.__ev.push({ name: name, at: Date.now(), p: e.payload }) }) }) })()`)
  const app = { proc, log, pageErrors, send, js }
  app.invoke = (cmd, args = {}) => js(`window.__TAURI__.core.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)}).then(function (v) { return { ok: v === undefined ? null : v } }, function (e) { return { err: String(e) } })`)
  app.events = (from = 0) => js(`JSON.stringify(window.__ev.slice(${from}))`).then(JSON.parse)
  app.mark = () => js('window.__ev.length')
  /** 等到 from 之后出现一条满足条件的事件 */
  app.waitEvent = async (pred, ms = 20000, from = 0) => {
    const until = Date.now() + ms
    while (Date.now() < until) {
      const hit = (await app.events(from)).find(pred)
      if (hit) return hit
      await sleep(100)
    }
    throw new Error('no matching event within ' + ms + 'ms; got ' + JSON.stringify(await app.events(from)))
  }
  app.shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }); mkdirSync(WORK + 'shots', { recursive: true }); writeFileSync(WORK + 'shots/' + name + '.png', Buffer.from(r.data, 'base64')) }
  app.book = () => (existsSync(APPDATA + 'hosts.json') ? JSON.parse(readFileSync(APPDATA + 'hosts.json', 'utf8')) : null)
  app.stop = async () => { try { ws.close() } catch {} try { proc.kill() } catch {} await sleep(400) }
  return app
}

export function checker() {
  let pass = 0, fail = 0
  const ok = (name, cond, extra) => { if (cond) { pass++; console.log('  ok  ', name) } else { fail++; console.log('  FAIL', name, extra === undefined ? '' : JSON.stringify(extra)) } }
  ok.done = () => { console.log(`pass ${pass}  fail ${fail}`); return fail }
  return ok
}
