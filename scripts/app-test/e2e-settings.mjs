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
// 并行验多个版本时不能猜端口,否则会连到另一个版本的页面。每个新 profile 只读自己那份端口文件。
const prof = fs0.mkdtempSync(ROOT + 'tmp_e2e/chrome_' + tag + '_')
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + prof, '--no-first-run', '--disable-extensions', '--window-size=1280,800', '--lang=zh-CN', 'about:blank'], { stdio: 'ignore' })
let res = 1
try {
  let wsUrl = null
  const portFile = prof + '/DevToolsActivePort'
  for (let i = 0; i < 100 && !wsUrl; i++) {
    if (chrome.exitCode !== null) throw new Error('Chrome exited before opening the test page')
    const port = existsSync(portFile) && Number(readFileSync(portFile, 'utf8').split('\n')[0])
    if (port) {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      wsUrl = pages.find((x) => x.type === 'page')?.webSocketDebuggerUrl
    }
    if (!wsUrl) await sleep(100)
  }
  if (!wsUrl) throw new Error('Chrome did not expose the test page')
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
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
  const boot = await js(`({
    ready: !!window.__DSH_TETHER_SECTION_READY__, mount: typeof window.__DSH_TETHER_MOUNT__,
    sidebarBtn: !!document.querySelector('[data-dsh-tether="hosts-trigger"]'),
    tip: !!document.querySelector('[data-dsh-tether="moved-tip"]'),
    settingsBtn: !!document.querySelector('[data-slot="settings.trigger"]'), lang: document.documentElement.lang
  })`)
  console.log('boot', boot)
  if (process.env.PROBE) { console.log('probe', await js(fs0.readFileSync(process.env.PROBE, 'utf8'))); if (wantShot) await shot('probe'); throw new Error('probe done') }
  if (wantShot) await shot('tip')
  if (boot.mount !== 'function' || boot.sidebarBtn || boot.ready === asApp) throw new Error('unexpected tether settings integration')
  // 点「带我去」
  const hadGo = await js(`(function(){var b=[].slice.call(document.querySelectorAll('[data-dsh-tether="moved-tip"] button'));if(b.length<2)return false;b[0].click();return true})()`)
  // 加载失败页也有图标。只认有效配对码对应的二维码,日志里不输出配对串。
  const afterGo = () => js(`({
    page: !!document.querySelector('[data-dsh-tether="settings-page"]'),
    qr: !!document.querySelector('[data-dsh-tether="settings-page"] [role="img"][aria-label="配对二维码"] svg, [data-dsh-tether="settings-page"] [role="img"][aria-label="Pairing QR code"] svg'),
    tip: !!document.querySelector('[data-dsh-tether="moved-tip"]'),
    seen: localStorage.getItem('dsh-tether:entry-moved')
  })`)
  let result = await afterGo()
  for (let i = 0; i < 70 && hadGo && (!result.qr || result.tip); i++) {
    await sleep(100)
    result = await afterGo()
  }
  console.log('after go', hadGo, result)
  if (wantShot) await shot('page')
  if (asApp) {
    if (hadGo || result.page || result.tip) throw new Error('unexpected phone pairing UI in app')
  } else if (!hadGo || !result.qr || result.tip || result.seen !== '1') {
    throw new Error('could not open Phone remote from the tip')
  }
  if (keepTip) await js(`localStorage.removeItem('dsh-tether:entry-moved')`)
  // 0.4.0 把「选择工作区目录」改叫「选择文件夹」。两处入口都要打开一份应用内目录浏览。
  async function checkPicker(edit) {
    await send('Page.navigate', { url: new URL(url).origin + '/' })
    const result = await js(`(async function () {
      const all = (s) => Array.from(document.querySelectorAll(s))
      const dialogs = () => all('[role="dialog"]').filter(d => /选择工作区目录|选择文件夹/.test(d.querySelector('h2')?.textContent))
      const waitFor = async (find, name) => {
        for (let i = 0; i < 100; i++) {
          const node = find()
          if (node) return node
          await new Promise(r => setTimeout(r, 100))
        }
        throw new Error('missing ' + name)
      }
      if (${edit}) {
        const menu = await waitFor(() => document.querySelector('button[aria-label^="工作区“"][aria-label$="”的操作"]'), 'workspace actions')
        menu.click()
        const edit = await waitFor(() => all('[role="menuitem"]').find(e => e.textContent.includes('编辑工作区')), 'edit workspace')
        edit.click()
        const add = await waitFor(() => all('[role="dialog"] button').find(e => e.textContent.trim() === '添加文件夹'), 'add folder')
        add.click()
      } else {
        const menu = await waitFor(() => document.querySelector('button[aria-label="选择工作区"]'), 'workspace picker')
        menu.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
        menu.click()
        // 还没有工作区时,有些版本省掉只有「添加工作区」一项的菜单,直接弹出目录浏览。
        const add = await waitFor(() => dialogs()[0] || all('[role="menuitem"],[role="option"]').find(e => e.textContent.includes('添加工作区')), 'add workspace')
        if (!add.matches('[role="dialog"]')) {
          add.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
          add.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
          add.click()
        }
      }
      // 后端不可用时仍有路径编辑框。等目录请求返回、能看到当前路径才算加载成功。
      await waitFor(() => dialogs().some(d => d.querySelector('[role="navigation"] button') && !d.querySelector('[role="alert"]')), 'folder listing')
      return { filledByTether: window.__DSH_TETHER_DIRECTORY_FLOWS__ === true, browseDialogs: dialogs().length }
    })()`)
    console.log(edit ? 'add folder' : 'add workspace', result)
    if (wantShot) await shot(edit ? 'folder' : 'workspace')
    if (result.browseDialogs !== 1) throw new Error('expected exactly one folder browser')
  }
  await checkPicker(false)
  // 独立于被测插件判断是否应该有入口,否则漏掉插槽时会跟着跳过检查。
  const [major, minor] = ver.split('.').map(Number)
  if (major > 0 || minor >= 4) await checkPicker(true)
  console.log('errors', errs.slice(0, 3).join(' || '))
  res = 0
} finally {
  try { chrome.kill() } catch {}
  killWeb()
  await sleep(800)
  try { rmSync(prof, { recursive: true, force: true }) } catch {}
}
process.exit(res)
