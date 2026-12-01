// 界面测试的工具:无头 Chrome 开 app/ui/index.html,后端用 mock.js 顶上(静态服务这里顺手起,见 serve.mjs)
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { ROOT, TEST, OUT, ORIGIN, CHROME } from './paths.mjs'
import { startServer } from './serve.mjs'
export { OUT }
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ANDROID = 'Mozilla/5.0 (Linux; Android 16; 23113RKC6C Build/BP2A.250605.031; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/138.0.0.0 Mobile Safari/537.36'
export async function launch(port = 9401, extra = []) {
  await startServer()
  const dir = ROOT + 'tmp_test_chrome_' + port
  const proc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + dir,
    '--no-first-run', '--hide-scrollbars', '--disable-lcd-text', '--force-device-scale-factor=1', '--lang=zh-CN', ...extra, 'about:blank'], { stdio: 'ignore' })
  let url = null
  for (let i = 0; i < 150 && !url; i++) { try { url = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((x) => x.type === 'page')?.webSocketDebuggerUrl } catch {} if (!url) await sleep(100) }
  const ws = new WebSocket(url); await new Promise((r) => { ws.onopen = r })
  let seq = 0; const waiting = new Map(), logs = []
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && waiting.has(m.id)) { const { res, rej } = waiting.get(m.id); waiting.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result) }
    else if (m.method === 'Runtime.exceptionThrown') logs.push('EXCEPTION ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text))
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') logs.push('console.error ' + m.params.args.map((a) => a.value ?? a.description).join(' '))
  }
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })) })
  await send('Page.enable'); await send('Runtime.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: readFileSync(TEST + 'mock.js', 'utf8') })
  let media = { dark: false, calm: false }
  const applyMedia = () => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: media.dark ? 'dark' : 'light' }, { name: 'prefers-reduced-motion', value: media.calm ? 'reduce' : 'no-preference' }] })
  const b = { logs, send, sleep,
    async size(width, height) { await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true }); await send('Emulation.setTouchEmulationEnabled', { enabled: true }) },
    async dark(on) { media.dark = on; await applyMedia() },
    async calm(on) { media.calm = on; await applyMedia() },
    async ua(android) { await send('Emulation.setUserAgentOverride', { userAgent: android ? ANDROID : ANDROID.replace('Android 16', 'iPhone OS 18').replace('Linux;', 'iPhone;') }) },
    /** 开界面。query 给假后端看(empty / nolocal / lang=en / notify=off…) */
    async open(query = '', wait = 900, { w = 390, h = 844, dark = false, android = true } = {}) {
      await b.dark(dark); await b.size(w, h); await b.ua(android)
      await send('Page.navigate', { url: 'about:blank' }); await sleep(60)
      await send('Page.navigate', { url: ORIGIN + '/app/ui/index.html' + (query ? '?' + query : '') }); await sleep(wait)
    },
    async js(expression) { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value },
    async tap(sel) {
      // 等它停稳、露出来再点:页面还在滑的时候,量到的位置转眼就不对了,或者上面还盖着正在退场的那一页
      let p = null
      for (let i = 0; i < 40; i++) {
        const r = await b.js(`(function () { var el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; var r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, at = document.elementFromPoint(x, y); return [x, y, !!at && (at === el || el.contains(at) || at.contains(el))] })()`)
        if (!r) throw new Error('no element ' + sel)
        const still = p && Math.abs(p[0] - r[0]) < .5 && Math.abs(p[1] - r[1]) < .5
        p = r
        if (still && r[2]) break
        await sleep(50)
      }
      await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: p[0], y: p[1] }] })
      await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    },
    async shot(name) { mkdirSync(OUT, { recursive: true }); const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(OUT + name + '.png', Buffer.from(r.data, 'base64')) },
    async close() { try { await send('Browser.close') } catch {} await sleep(400); try { proc.kill() } catch {} await sleep(300); try { rmSync(dir, { recursive: true, force: true }) } catch {} },
  }
  return b
}
export function checker() {
  let pass = 0, fail = 0
  const ok = (name, cond, extra) => { if (process.env.V) console.log(cond ? '  ok  ' : '  FAIL', name); if (cond) pass++; else { fail++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)) } }
  ok.done = () => { console.log(`pass ${pass}  fail ${fail}`); return fail }
  return ok
}
