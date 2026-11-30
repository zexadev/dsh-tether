// 连接这一层的端到端核对:配对、连、顶替、断开。node scripts/app-test/e2e-conn.mjs
// 甲 = 一直在线的那台;丁 = 配过、之后关掉的那台(连它要等 30 秒才报连不上);鬼 = 从没上过线的(立刻报连不上)
import { wipe, startHost, startApp, ghostId, checker, sleep, APPDATA } from './e2e-lib.mjs'
import { writeFileSync } from 'node:fs'

const ok = checker()
wipe()
const hostA = await startHost('hostA')
const hostD = await startHost('hostD')
const app = await startApp()
const extra = []
const kinds = (list) => list.filter((e) => e.name === 'remote:state').map((e) => e.p.status + (e.p.code ? ':' + e.p.code : '') + (e.p.pairing ? '(pairing)' : ''))
const proxyOk = async (url) => { try { return (await fetch(url, { signal: AbortSignal.timeout(4000) })).status } catch (e) { return 'ERR ' + (e.cause?.code || e.name) } }
const state = (status, code) => (e) => e.name === 'remote:state' && e.p.status === status && (code === undefined || e.p.code === code)
const SLOW = 31000   // 连丁多久才失败(实测 30 秒出头)
try {
  // 主机刚起来那几秒别人还查不到它的地址;界面自己开机也要摸一遍
  await sleep(4000)

  console.log('1 配对(码对)')
  let m = await app.mark()
  let r = await app.invoke('pair', { peer: hostA.id, code: hostA.code, name: 'e2e 手机', label: '甲' })
  ok('pair accepted', r.err === undefined, r)
  const readyA = await app.waitEvent((e) => e.name === 'remote:proxy-ready', 30000, m)
  await app.waitEvent(state('connected'), 30000, m)
  ok('pairing events are tagged', kinds(await app.events(m)).join() === 'connecting(pairing),connected(pairing)', kinds(await app.events(m)))
  ok('host saw the pairing', hostA.events.some((e) => e.type === 'pairing-done' && e.name === 'e2e 手机'))
  let book = app.book()
  ok('host recorded on the phone', book.hosts.length === 1 && book.hosts[0].id === hostA.id && book.hosts[0].label === '甲' && book.current === hostA.id, book)
  ok('last used is now', Math.abs(book.hosts[0].lastUsed - Date.now() / 1000) < 20, book.hosts[0])
  const urlA = readyA.p.url
  ok('proxy serves the page', (await proxyOk(urlA + 'fake-dsh.html')) === 200, urlA)

  console.log('2 再配丁:换到丁,甲那条撤掉;然后丁关机 → closed')
  m = await app.mark()
  let at = hostA.events.length
  await app.invoke('pair', { peer: hostD.id, code: hostD.code, name: 'e2e 手机', label: '丁' })
  const readyD = await app.waitEvent((e) => e.name === 'remote:proxy-ready', 30000, m)
  await app.waitEvent(state('connected'), 30000, m)
  await hostA.waitFor('peer-disconnected', 8000, at)
  ok('pairing with D takes over: A dropped', true)
  ok('no closed event for the replaced one', !kinds(await app.events(m)).includes('disconnected:closed'), kinds(await app.events(m)))
  ok('current is D', app.book().current === hostD.id && app.book().hosts.length === 2, app.book())
  ok('different host, different port', readyD.p.url !== urlA, [urlA, readyD.p.url])
  m = await app.mark()
  await hostD.stop()
  const lost = await app.waitEvent(state('disconnected'), 60000, m)
  ok('lost reports code closed', lost.p.code === 'closed', lost.p)
  ok('proxy port released', String(await proxyOk(readyD.p.url + 'fake-dsh.html')).startsWith('ERR'))

  console.log('3 连一台从没上过线的 → unreachable')
  const ghost = ghostId('ghost')
  book = app.book(); book.hosts.push({ id: ghost, label: '鬼' }); writeFileSync(APPDATA + 'hosts.json', JSON.stringify(book))
  m = await app.mark()
  r = await app.invoke('connect', { id: ghost })
  ok('connect accepted', r.err === undefined, r)
  const dead = await app.waitEvent(state('disconnected'), 60000, m)
  ok('unreachable reports its code', dead.p.code === 'unreachable', dead.p)
  ok('never-reached host has no last-used time', app.book().hosts.find((h) => h.id === ghost).lastUsed === 0, app.book())
  r = await app.invoke('list_hosts')
  ok('book without the field still loads', r.ok.hosts.length === 3 && r.ok.hosts.find((h) => h.id === ghost).lastUsed === 0 && r.ok.hosts.find((h) => h.id === hostA.id).lastUsed > 0, r)

  console.log('4 连丁(关着),马上改连甲 → 只认后一次')
  m = await app.mark()
  await app.invoke('connect', { id: hostD.id })
  await sleep(400)
  await app.invoke('connect', { id: hostA.id })
  await app.waitEvent(state('connected'), 30000, m)
  await sleep(SLOW + 3000)   // 等够丁那次失败回来的时间
  ok('stale attempt reports nothing', kinds(await app.events(m)).join() === 'connecting,connecting,connected', kinds(await app.events(m)))
  ok('current is the later one', app.book().current === hostA.id)
  ok('only the one that connected is touched', Math.abs(app.book().hosts.find((h) => h.id === hostA.id).lastUsed - Date.now() / 1000) < 60 && app.book().hosts.find((h) => h.id === ghost).lastUsed === 0)
  ok('proxy works after the switch', (await proxyOk(urlA + 'fake-dsh.html')) === 200)

  console.log('5 连着甲的时候改连丁 → 甲那条马上撤')
  m = await app.mark()
  at = hostA.events.length
  await app.invoke('connect', { id: hostD.id })
  await hostA.waitFor('peer-disconnected', 8000, at)
  ok('old connection dropped at once', true)
  ok('old proxy port released', String(await proxyOk(urlA + 'fake-dsh.html')).startsWith('ERR'))

  if (await app.invoke('disconnect').then((x) => x.err === undefined)) {
    console.log('6 断开:还在连丁的时候取消')
    await app.waitEvent(state('disconnected', 'user'), 5000, m)
    await sleep(SLOW + 3000)
    ok('cancel while connecting: only the user disconnect is reported', kinds(await app.events(m)).join() === 'connecting,disconnected:user', kinds(await app.events(m)))

    console.log('7 断开:连着的时候')
    m = await app.mark()
    await app.invoke('connect', { id: hostA.id })
    await app.waitEvent(state('connected'), 30000, m)
    at = hostA.events.length
    m = await app.mark()
    await app.invoke('disconnect')
    await hostA.waitFor('peer-disconnected', 8000, at)
    await sleep(1500)
    ok('disconnect while connected: one event, code user', kinds(await app.events(m)).join() === 'disconnected:user', kinds(await app.events(m)))
    ok('proxy port released after disconnect', String(await proxyOk(urlA + 'fake-dsh.html')).startsWith('ERR'))
    m = await app.mark()
    await app.invoke('disconnect')
    await sleep(500)
    ok('disconnect when already off is harmless', kinds(await app.events(m)).join() === 'disconnected:user', kinds(await app.events(m)))
  } else {
    console.log('6-7 跳过:这一版还没有 disconnect 命令')
    await sleep(SLOW + 3000)   // 让第 5 步那次连丁自己失败掉
  }

  console.log('8 连着甲的时候去配乙')
  m = await app.mark()
  await app.invoke('connect', { id: hostA.id })
  await app.waitEvent(state('connected'), 30000, m)
  const hostB = await startHost('hostB'); extra.push(hostB)
  const hostC = await startHost('hostC'); extra.push(hostC)
  await sleep(4000)
  m = await app.mark()
  await app.invoke('pair', { peer: hostB.id, code: hostB.code === '000000' ? '111111' : '000000', name: 'e2e 手机', label: '乙' })
  const bad = await app.waitEvent(state('disconnected'), 30000, m)
  ok('wrong code reports bad-code', bad.p.code === 'bad-code', bad.p)
  console.log('   events:', kinds(await app.events(m)).join())
  ok('host A still connected after the failed pairing', (await proxyOk(urlA + 'fake-dsh.html')) === 200)
  ok('book untouched by the failed pairing', app.book().hosts.every((h) => h.id !== hostB.id) && app.book().current === hostA.id)
  m = await app.mark()
  at = hostA.events.length
  await app.invoke('pair', { peer: hostB.id, code: hostB.code, name: 'e2e 手机', label: '乙' })
  const readyB = await app.waitEvent((e) => e.name === 'remote:proxy-ready', 30000, m)
  await app.waitEvent(state('connected'), 30000, m)
  await hostA.waitFor('peer-disconnected', 8000, at)
  ok('pairing with B takes over: A dropped', true)
  ok('current is B', app.book().current === hostB.id && app.book().hosts.some((h) => h.id === hostB.id && h.label === '乙'), app.book())
  ok('B proxy works', (await proxyOk(readyB.p.url + 'fake-dsh.html')) === 200)
  console.log('   events:', kinds(await app.events(m)).join())

  console.log('9 三次错码 → 窗口关闭;乙那条不受影响')
  const codes = []
  for (let i = 0; i < 4; i++) {
    m = await app.mark()
    await app.invoke('pair', { peer: hostC.id, code: hostC.code === '000000' ? '111111' : '000000', name: 'e2e 手机', label: '丙' })
    codes.push((await app.waitEvent(state('disconnected'), 30000, m)).p.code)
  }
  ok('three wrong codes close the window', codes.slice(0, 3).join() === 'bad-code,bad-code,bad-code' && ['no-window', 'too-many-attempts'].includes(codes[3]), codes)
  ok('B still the current connection', (await proxyOk(readyB.p.url + 'fake-dsh.html')) === 200)

  console.log('10 删电脑:删别的不碰连接,删正连着的那台连接跟着断')
  m = await app.mark()
  r = await app.invoke('forget_host', { id: hostA.id })
  await sleep(1200)
  ok('forgetting another host keeps the connection', r.ok.hosts.every((h) => h.id !== hostA.id) && r.ok.current === hostB.id && kinds(await app.events(m)).length === 0 && (await proxyOk(readyB.p.url + 'fake-dsh.html')) === 200, [r, kinds(await app.events(m))])
  m = await app.mark()
  at = hostB.events.length
  r = await app.invoke('forget_host', { id: hostB.id })
  await hostB.waitFor('peer-disconnected', 8000, at)
  await sleep(1200)
  ok('forgetting the connected host drops it', kinds(await app.events(m)).join() === 'disconnected:user' && String(await proxyOk(readyB.p.url + 'fake-dsh.html')).startsWith('ERR'), kinds(await app.events(m)))
  ok('current moves to the first one left', r.ok.hosts.length === 2 && r.ok.current === hostD.id && app.book().current === hostD.id, r)
  // 正在连(还没连上)的那台被删:那次连接作废
  m = await app.mark()
  await app.invoke('connect', { id: hostD.id })
  await sleep(400)
  r = await app.invoke('forget_host', { id: hostD.id })
  await sleep(SLOW + 3000)
  ok('forgetting the one being connected cancels the attempt', kinds(await app.events(m)).join() === 'connecting,disconnected:user' && r.ok.hosts.length === 1, [kinds(await app.events(m)), r])
  ok('no page errors', app.pageErrors.length === 0, app.pageErrors)
} catch (e) {
  console.log('ABORT', e.message)
  console.log('app log:', app.log.slice(-8).join('\n'))
  ok('ran to the end', false)
} finally {
  await app.stop()
  for (const h of [hostA, hostD, ...extra]) await h.stop()
  wipe()
  process.exitCode = ok.done() ? 1 : 0
}
