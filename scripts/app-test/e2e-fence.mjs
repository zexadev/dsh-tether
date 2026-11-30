// dsh 0.2.3-alpha 起,webserver 对所有路由套源栅栏:带 sec-fetch-site: cross-site 的请求一律 403 "forbidden"。
// 手机上会话页的 iframe 从 App 的源导航到本机代理,浏览器必带这个头;sidecar 得把它处理掉,dsh 界面才装得出来。
// 这里让测试用的静态服务照那道栅栏办,看真 sidecar + 桌面 App 配对后会话页装的是什么、服务那头收到的头是什么。
// node scripts/app-test/e2e-fence.mjs
import { wipe, startHost, startApp, checker, sleep } from './e2e-lib.mjs'
import { ORIGIN, PORT } from './paths.mjs'
const ok = checker()
wipe()
const host = await startHost('hostA')
// sidecar 只在拿到 dsh 的登录凭据之后才读请求头、改写(没有认证的 dsh 是裸转发);真的插件启动时会发这一条
host.send({ type: 'proxy-auth', cookie: 'dsh-auth-test=1', authority: '127.0.0.1:' + PORT })
await fetch(ORIGIN + '/__fence?on=1')
const app = await startApp()
try {
  await sleep(4000)
  await app.js(`window.__TAURI__.core.invoke('pair', { peer: ${JSON.stringify(host.id)}, code: ${JSON.stringify(host.code)}, name: 't', label: '甲' })`)
  let s
  for (let i = 0; i < 150; i++) { s = JSON.parse(await app.js(`JSON.stringify({ link: link.status, shown: shown.kind })`)); if (s.link === 'live') break; await sleep(200) }
  await sleep(1500)
  const seen = await (await fetch(ORIGIN + '/__seen')).json()
  console.log('   first navigation as the server saw it:', JSON.stringify(seen['/']))
  console.log('   inner frame:', JSON.stringify(seen['/fake-dsh.html?inner']))
  ok('the top navigation of the session frame reaches dsh as same-origin', seen['/'] && seen['/']['sec-fetch-site'] === 'same-origin' && seen['/']['sec-fetch-mode'] === 'navigate', seen['/'])
  ok('the page behind the fence actually loaded (its inner frame was requested)', !!seen['/fake-dsh.html?inner'], Object.keys(seen))
  // 不是导航的跨站请求(页面里 fetch 过去)还得被拦:从 App 的页面直接 fetch 代理地址
  const direct = await app.js(`fetch(shown.url + 'fake-dsh.html?probe', { mode: 'no-cors' }).then(function () { return 'sent' }, function (e) { return 'ERR ' + e })`)
  await sleep(500)
  const after = await (await fetch(ORIGIN + '/__seen')).json()
  console.log('   cross-site fetch as the server saw it:', JSON.stringify(after['/fake-dsh.html?probe']), direct)
  ok('a cross-site fetch (not a navigation) still arrives marked cross-site, so dsh still refuses it', after['/fake-dsh.html?probe'] && after['/fake-dsh.html?probe']['sec-fetch-site'] === 'cross-site', after['/fake-dsh.html?probe'])
} catch (e) { console.log('ABORT', e.message); ok('ran to the end', false) } finally {
  await fetch(ORIGIN + '/__fence?on=0').catch(() => {})
  await app.stop(); await host.stop(); wipe()
  process.exitCode = ok.done() ? 1 : 0
}
