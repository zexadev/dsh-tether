// 在真的 dsh web 上看「手机远程」入口(设置里那一页、气泡、带我去)。在仓库根目录跑:
//   node scripts/app-test/e2e-settings.mjs <dsh 版本> [shot]
// 先在 index.js 起 sidecar 的参数里临时加一行 --data-dir(读 TETHER_TEST_DATA_DIR),不然测试实例和本机正在用的 dsh 共用设备身份;
// 做法见 docs/local/dsh-integration.md「隔离 sidecar 身份的办法」,测完撤掉那一行。
import { spawn, execFileSync } from 'node:child_process'
import { openSync, readFileSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import * as fs0 from 'node:fs'
import { CHROME } from './paths.mjs'
const ver = process.argv[2], wantShot = process.argv.includes('shot'), keepTip = process.argv.includes('keeptip')
// app:装成手机 App 里的那个页面(App 的 WebView 会先挂上这个标记),看「添加工作区」在手机上还在不在
const asApp = process.argv.includes('app')
const ROOT = process.cwd().replaceAll('\\', '/') + '/'
const tag = ver.replace(/[^0-9a-z]/g, '_')
const home = ROOT + 'tmp_e2e/dsh_' + tag, data = ROOT + 'tmp_e2e/host_' + tag, log = ROOT + 'tmp_e2e/web_' + tag + '.log'
mkdirSync(ROOT + 'tmp_e2e', { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const env = { ...process.env, DSH_HOME: home.replaceAll('/', '\\'), TETHER_TEST_DATA_DIR: data.replaceAll('/', '\\') }
if (!existsSync(home + '/profiles/web')) {
  const out = execFileSync('cmd', ['/c', 'npx', '-y', '@deepseek-ai/dsh@' + ver, 'plugin', '--profile', 'web', 'add', ROOT.slice(0, -1)], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000 })
  console.log('add:', out.trim().split('\n').slice(-2).join(' | '))
}
const fd = openSync(log, 'w')
const web = spawn('cmd', ['/c', 'npx', '-y', '@deepseek-ai/dsh@' + ver, 'web', '--no-open', '--port', '0'], { env, stdio: ['ignore', fd, fd], windowsHide: true })
let url = null
for (let i = 0; i < 120 && !url; i++) { await sleep(500); const m = readFileSync(log, 'utf8').match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/\S*/); if (m) url = m[0] }
const killWeb = () => { try { execFileSync('taskkill', ['/F', '/T', '/PID', String(web.pid)], { stdio: 'ignore' }) } catch {} }
if (!url) { console.log('no url; log:\n' + readFileSync(log, 'utf8').slice(-1500)); killWeb(); process.exit(1) }
console.log('url ok')
const port = 9600 + Math.floor(Math.random() * 200), prof = ROOT + 'tmp_e2e/chrome_' + tag
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + prof, '--no-first-run', '--disable-extensions', '--window-size=1280,800', '--lang=zh-CN', 'about:blank'], { stdio: 'ignore' })
let res = 1
try {
  let wsUrl = null
  for (let i = 0; i < 100 && !wsUrl; i++) { try { wsUrl = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((x) => x.type === 'page')?.webSocketDebuggerUrl } catch {} if (!wsUrl) await sleep(100) }
  const ws = new WebSocket(wsUrl); await new Promise((r) => { ws.onopen = r })
  let seq = 0; const waiting = new Map(), errs = []
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.rej(new Error(m.error.message)) : w.res(m.result) } else if (m.method === 'Runtime.exceptionThrown') errs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text) }
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })) })
  const js = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value }
  const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(ROOT + 'tmp_e2e/' + name + '_' + tag + '.png', Buffer.from(r.data, 'base64')) }
  await send('Page.enable'); await send('Runtime.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
  if (asApp) await send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__DSH_TETHER_APP__ = "e2e"; window.__DSH_TETHER_NAV__ = true;' })
  await send('Page.navigate', { url })
  // 等侧栏出来,再等过「没挂上就退回侧栏按钮」那段宽限
  for (let i = 0; i < 100 && !(await js(`!!document.querySelector('[data-slot="sidebar.footer.action"]')`)); i++) await sleep(200)
  await sleep(3500)
  for (let n = 0; n < 4; n++) { await js(`(function(){var d=document.querySelector('[role="dialog"][aria-modal="true"]');if(!d)return;var c=[].filter.call(d.querySelectorAll('button'),function(b){return /继续|Continue/.test(b.textContent)})[0]||[].filter.call(d.querySelectorAll('button'),function(b){return !b.textContent.trim()})[0];if(c)c.click()})()`); await sleep(700) }
  const state = () => js(`JSON.stringify({ ready: !!window.__DSH_TETHER_SECTION_READY__, mount: typeof window.__DSH_TETHER_MOUNT__, sidebarBtn: !!document.querySelector('[data-dsh-tether="hosts-trigger"]'), tip: (document.querySelector('[data-dsh-tether="moved-tip"]') || {}).innerText || null, settingsBtn: !!document.querySelector('[data-slot="settings.trigger"]'), lang: document.documentElement.lang })`)
  console.log('boot', await state())
  if (process.env.PROBE) { console.log('probe', await js(fs0.readFileSync(process.env.PROBE, 'utf8'))); if (wantShot) await shot('probe'); throw new Error('probe done') }
  if (wantShot) await shot('tip')
  // 点「带我去」
  const hadGo = await js(`(function(){var b=[].slice.call(document.querySelectorAll('[data-dsh-tether="moved-tip"] button'));if(b.length<2)return false;b[0].click();return true})()`)
  await sleep(1800)
  console.log('after go', hadGo, await js(`JSON.stringify({ dialog: !!document.querySelector('[role="dialog"]'), nav: [].map.call(document.querySelectorAll('[role="dialog"] nav button'), function(b){return b.textContent.trim()+(b.getAttribute('aria-current')?'*':'')}), page: !!document.querySelector('[data-dsh-tether="settings-page"]'), qr: !!document.querySelector('[data-dsh-tether="settings-page"] svg'), text: ((document.querySelector('[data-dsh-tether="settings-page"]')||{}).innerText||'').replace(/\\s+/g,' ').slice(0,160), tip: !!document.querySelector('[data-dsh-tether="moved-tip"]'), seen: localStorage.getItem('dsh-tether:entry-moved') })`))
  if (wantShot) await shot('page')
  if (keepTip) await js(`localStorage.removeItem('dsh-tether:entry-moved')`)
  // 「添加工作区」:菜单里要有这一项,点了要弹出应用内的目录浏览(不是电脑上的系统对话框)。
  // dsh 0.2.3-alpha.4 起这一项靠 lib/client.js 填目录流才有,见 index.js 的 directoryFlowsOrphaned
  await send('Page.navigate', { url: new URL(url).origin + '/' })
  for (let i = 0; i < 100 && !(await js(`!!document.querySelector('button[aria-label="选择工作区"]')`)); i++) await sleep(200)
  await sleep(1500)
  console.log('add workspace', await js(`(async function(){
    var sleep = function(ms){return new Promise(function(r){setTimeout(r,ms)})};
    var q = function(s){return [].slice.call(document.querySelectorAll(s))};
    var b = q('button[aria-label="选择工作区"]')[0]; if (!b) return 'no workspace button';
    b.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true})); b.click(); await sleep(800);
    var items = q('[role="menuitem"],[role="option"]').map(function(e){return (e.textContent||'').trim().slice(0,30)}).filter(Boolean);
    var add = q('[role="menuitem"],[role="option"],button').filter(function(e){return /添加工作区/.test((e.textContent||'').trim()) && e.children.length<4})[0];
    if (add) { add.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true})); add.dispatchEvent(new PointerEvent('pointerup',{bubbles:true})); add.click(); await sleep(3000); }
    var dialogs = q('[role="dialog"]').map(function(d){return (d.innerText||'').replace(/\\s+/g,' ').slice(0,60)});
    return JSON.stringify({ filledByTether: window.__DSH_TETHER_DIRECTORY_FLOWS__ === true, items: items, browseDialogs: dialogs.filter(function(t){return /选择工作区目录/.test(t)}).length, dialogs: dialogs });
  })()`))
  if (wantShot) await shot('workspace')
  console.log('errors', errs.slice(0, 3).join(' || '))
  res = 0
} finally {
  try { chrome.kill() } catch {}
  killWeb()
  await sleep(800)
  try { rmSync(prof, { recursive: true, force: true }) } catch {}
}
process.exit(res)
