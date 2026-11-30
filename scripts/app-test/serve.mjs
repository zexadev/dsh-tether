// 测试用的静态服务,只在本机回环上听。给出三样东西:
//   /app/ui/…        App 的界面(界面测试直接开这里的 index.html,后端用 mock.js 顶上)
//   / 和 /fake-dsh.html  一张假的 dsh 页面:界面测试里会话页装的就是它;真后端那几组里它是 sidecar 的代理目标
//   /out/….html      测试自己生成的页面(tmp_test_out/ 里的)
// 测试脚本会自己把它起起来(startServer),不用单独开;想手动看页面:node scripts/app-test/serve.mjs
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { extname, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROOT, TEST, OUT, PORT, ORIGIN } from './paths.mjs'

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8' }
function locate(path) {
  if (path === '' || path === 'fake-dsh.html') return TEST + 'fake-dsh.html'
  if (/^out\/[\w.-]+\.html$/.test(path)) return OUT + path.slice(4)
  if (path.startsWith('app/ui/') && !path.includes('..')) return ROOT + path
  return null
}
// 最近收到的请求头,按路径记(/__seen 取);/__fence?on=1 之后照 dsh 0.2.3-alpha 的源栅栏办:
// 带 sec-fetch-site: cross-site 的一律 403 forbidden
const seen = {}
let fence = false
function handle(req, res) {
  const url = new URL(req.url, 'http://x')
  if (url.pathname === '/__seen') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(seen)); return }
  if (url.pathname === '/__fence') { fence = url.searchParams.get('on') === '1'; for (const k of Object.keys(seen)) delete seen[k]; res.writeHead(200); res.end(String(fence)); return }
  seen[url.pathname + url.search] = { 'sec-fetch-site': req.headers['sec-fetch-site'], 'sec-fetch-mode': req.headers['sec-fetch-mode'], 'sec-fetch-dest': req.headers['sec-fetch-dest'], origin: req.headers.origin, upgrade: req.headers.upgrade }
  if (fence && req.headers['sec-fetch-site'] === 'cross-site') { res.writeHead(403); res.end('forbidden'); return }
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname).slice(1)).replaceAll('\\', '/').replace(/^\.$/, '')
  try {
    const file = locate(path)
    if (!file) throw new Error('not served')
    const body = readFileSync(file)
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store', 'x-app-test': '1' })
    res.end(body)
  } catch {
    res.writeHead(404, { 'x-app-test': '1' })
    res.end('not found')
  }
}

let started = null
/** 起服务;端口上已经是这个服务(另一个测试、手动开的)就直接用。端口被别的东西占着则报错 */
export function startServer() {
  if (!started) {
    started = new Promise((resolve, reject) => {
      const server = createServer(handle)
      server.on('error', async (e) => {
        if (e.code !== 'EADDRINUSE') { reject(e); return }
        try {
          const r = await fetch(ORIGIN + '/fake-dsh.html')
          if (r.headers.get('x-app-test') === '1') { resolve(null); return }
        } catch {}
        reject(new Error(`port ${PORT} is taken by something else; free it or set APP_TEST_PORT`))
      })
      server.listen(PORT, '127.0.0.1', () => { server.unref(); resolve(server) })
    })
  }
  return started
}

if (process.argv[1] && fileURLToPath(import.meta.url).replaceAll('\\', '/') === process.argv[1].replaceAll('\\', '/')) {
  const server = await startServer()
  if (server) { server.ref(); console.log('serving on ' + ORIGIN) } else console.log('already running on ' + ORIGIN)
}
