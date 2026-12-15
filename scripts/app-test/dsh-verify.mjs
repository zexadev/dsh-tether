// 在真的 dsh web 上逐条核对插件和 dsh 的接触面(升 dsh 版本时用)。在仓库根目录跑:
//   node scripts/app-test/dsh-verify.mjs <dsh 版本>
// 核的是:插件装得上、sidecar 就绪、浏览器认证、index 注入、三条路由、跨站栅栏、目录选择器 patch、
// 经 phone-sim 代理访问。界面上的入口另由 e2e-settings.mjs 核。
// 和 e2e-settings.mjs 一样,先在 index.js 起 sidecar 的参数里临时加一行 --data-dir(读 TETHER_TEST_DATA_DIR),测完撤掉;
// sidecar 用 target/release/tether-host.exe,先 cargo build --release -p tether-host。
import { spawn, execFileSync } from 'node:child_process'
import { openSync, readFileSync, mkdirSync, existsSync } from 'node:fs'
import http from 'node:http'

const ver = process.argv[2]
if (!ver) { console.error('usage: dsh-verify.mjs <dsh version>'); process.exit(2) }
const ROOT = process.cwd().replaceAll('\\', '/') + '/'
const tag = ver.replace(/[^0-9a-z]/g, '_')
const home = ROOT + 'tmp_e2e/dsh_' + tag, data = ROOT + 'tmp_e2e/host_' + tag, log = ROOT + 'tmp_e2e/web_' + tag + '.log'
const phoneData = ROOT + 'tmp_e2e/phone_' + tag, phoneLog = ROOT + 'tmp_e2e/phone_' + tag + '.log'
mkdirSync(ROOT + 'tmp_e2e', { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const env = { ...process.env, DSH_HOME: home.replaceAll('/', '\\'), TETHER_TEST_DATA_DIR: data.replaceAll('/', '\\') }
let pass = 0, fail = 0
const ok = (name, cond, detail) => { cond ? pass++ : fail++; console.log((cond ? '  ok   ' : '  FAIL ') + name + (cond || detail === undefined ? '' : '  ' + JSON.stringify(detail))) }

// node 的 fetch 不让改 Host,栅栏那几条要伪造它,所以统一走 http.request
const req = (url, headers = {}) => new Promise((resolve, reject) => {
  const u = new URL(url)
  const r = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET', headers }, (res) => {
    const chunks = []
    res.on('data', (c) => chunks.push(c))
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
  })
  r.on('error', reject)
  r.setTimeout(15000, () => r.destroy(new Error('timeout')))
  r.end()
})

if (!existsSync(home + '/profiles/web')) {
  const out = execFileSync('cmd', ['/c', 'npx', '-y', '@deepseek-ai/dsh@' + ver, 'plugin', '--profile', 'web', 'add', ROOT.slice(0, -1)], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000 })
  ok('plugin installs without a version waiver', !/allow-version|accept-risk/.test(out), out.slice(-300))
}
const fd = openSync(log, 'w')
const web = spawn('cmd', ['/c', 'npx', '-y', '@deepseek-ai/dsh@' + ver, 'web', '--no-open', '--port', '0'], { env, stdio: ['ignore', fd, fd], windowsHide: true })
const kill = (p) => { try { execFileSync('taskkill', ['/F', '/T', '/PID', String(p.pid)], { stdio: 'ignore' }) } catch {} }
let phone = null
try {
  let url = null
  for (let i = 0; i < 120 && !url; i++) { await sleep(500); const m = readFileSync(log, 'utf8').match(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\/\S*/); if (m) url = m[0] }
  if (!url) throw new Error('dsh web printed no url:\n' + readFileSync(log, 'utf8').slice(-1500))
  const base = new URL(url).origin
  let text = ''
  for (let i = 0; i < 40; i++) { text = readFileSync(log, 'utf8'); if (/设备 ID|device ID/i.test(text)) break; await sleep(500) }
  ok('sidecar ready line', /\[tether\].*(就绪|ready)/i.test(text), text.split('\n').filter((l) => l.includes('[tether]')).slice(0, 6))
  for (let i = 0; i < 20 && !/\[host\].*cookie/i.test(text); i++) { await sleep(500); text = readFileSync(log, 'utf8') }
  ok('browser auth cookie loaded', /\[host\].*cookie/i.test(text))

  const bare = await req(base + '/')
  ok('no cookie → 401', bare.status === 401, bare.status)
  const exchange = await req(url)
  const cookie = (exchange.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ')
  ok('token exchange → 303 + cookie', exchange.status === 303 && cookie.length > 0, { status: exchange.status, cookie: cookie.length })
  const H = { cookie, 'sec-fetch-site': 'same-origin' }
  const index = await req(base + '/', H)
  const html = index.body.toString('utf8')
  const marks = html.split('dsh-tether').length - 1
  ok('index served and injected', index.status === 200 && marks > 0, { status: index.status, marks })
  console.log('       index bytes', index.body.length, 'marks', marks)

  const pairing = await req(base + '/dsh-tether/pairing', H)
  ok('route pairing 200', pairing.status === 200, pairing.status)
  ok('route devices 200', (await req(base + '/dsh-tether/devices', H)).status === 200)
  ok('route config-document 200', (await req(base + '/dsh-tether/config-document', H)).status === 200)
  ok('made-up route 404', (await req(base + '/dsh-tether/nope', H)).status === 404)

  ok('fence: cross-site → 403', (await req(base + '/dsh-tether/pairing', { cookie, 'sec-fetch-site': 'cross-site' })).status === 403)
  ok('fence: forged Host → 403', (await req(base + '/dsh-tether/pairing', { ...H, host: 'evil.example' })).status === 403)
  ok('fence: foreign Origin → 403', (await req(base + '/dsh-tether/pairing', { ...H, origin: 'https://evil.example' })).status === 403)

  const pickers = [...new Set(html.match(/directory-picker[a-z-]*/g) || [])]
  // 0.2.3-alpha.4 起两种选择界面(-browse、-native)在每个页面里都登记,用哪个由谁填目录流决定;那一步在 e2e-settings.mjs 里点开看。
  // 这里只看:应用内浏览在,被停掉的 -auto 不在
  ok('directory picker: -browse present, -auto absent', pickers.some((p) => p.startsWith('directory-picker-browse')) && !pickers.some((p) => p.startsWith('directory-picker-auto')), pickers)

  // 经 phone-sim 的代理访问:手机上看到的就是这一路
  let info = {}
  try { info = JSON.parse(pairing.body.toString('utf8')) } catch {}
  const [peer, code] = String(info.pairingString || '').split('#')
  if (!peer || !code) { ok('pairing route gives id and code', false, Object.keys(info)) } else {
    // 主机刚起来那几秒,别人还查不到它的地址;phone-sim 那时连会直接退出,所以等一下,退出了就再起
    await sleep(4000)
    const pport = 17400 + Math.floor(Math.random() * 400)
    let viaProxy = null
    for (let round = 0; round < 3 && !viaProxy; round++) {
      const pfd = openSync(phoneLog, 'w')
      let exited = false
      phone = spawn(ROOT + 'target/release/tether-host.exe', ['phone-sim', '--proxy-listen', '127.0.0.1:' + pport, '--peer', peer, '--code', code, '--data-dir', (phoneData + '_' + Date.now()).replaceAll('/', '\\'), '--name', 'verify'], { stdio: ['ignore', pfd, pfd], windowsHide: true })
      phone.on('exit', () => { exited = true })
      for (let i = 0; i < 45 && !viaProxy && !exited; i++) { await sleep(1000); try { const r = await req(`http://127.0.0.1:${pport}/`); if (r.status === 200) viaProxy = r } catch {} }
      if (!viaProxy) { kill(phone); await sleep(3000) }
    }
    ok('proxy serves index', viaProxy !== null, readFileSync(phoneLog, 'utf8').slice(-400))
    if (viaProxy) {
      ok('proxy index equals direct', viaProxy.body.equals(index.body), { proxy: viaProxy.body.length, direct: index.body.length })
      // 对照用首页:dsh 的认证闸在 0.2.2 及更早不管插件自己的路由(那些靠插件的信任判据),拿 /dsh-tether/* 对照会在老版本上误报
      ok('same path: direct without cookie 401, via proxy 200', bare.status === 401 && viaProxy.status === 200, { direct: bare.status, proxy: viaProxy.status })
      const nav = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' }
      const pn = await req(`http://127.0.0.1:${pport}/`, nav)
      const dn = await req(base + '/', { cookie, ...nav })
      // 源栅栏是 dsh 0.2.3-alpha 才有的(#29):有它的版本直连 403、经代理要 200;没有它的版本两边都是 200
      ok('cross-site navigate passes via proxy' + (dn.status === 403 ? ' (direct is fenced: 403)' : ' (this dsh has no origin fence)'), pn.status === 200 && (dn.status === 403 || dn.status === 200), { proxy: pn.status, direct: dn.status })
    }
  }
} catch (e) {
  fail++
  console.log('  FAIL ' + (e && e.message ? e.message : e))
} finally {
  if (phone) kill(phone)
  kill(web)
}
console.log(`pass ${pass}  fail ${fail}`)
process.exit(fail === 0 ? 0 : 1)
