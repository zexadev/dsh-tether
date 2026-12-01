// 新界面介绍的行为核对(假后端 + 无头 Chrome)。node scripts/app-test/ui-intro.mjs
import { launch, checker, sleep } from './lib.mjs'
const b = await launch(9408)
const ok = checker()
const text = (sel) => b.js(`(function () { var el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; var w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), out = [], n; while ((n = w.nextNode())) { var s = n.data.replace(/\\s+/g, ' ').trim(); if (s) out.push(s) } return out.join(' ') })()`)
const st = () => b.js(`JSON.stringify({ shown: !document.getElementById('intro').classList.contains('hidden'), step: document.getElementById('intro').dataset.step, landed: document.getElementById('intro').classList.contains('landed'),
  key: localStorage.getItem('dsh-tether:intro-tabs'), layers: layers.join(), link: link.status, tab: tabIds[tab], connects: window.__mock.calls.filter(function (c) { return c === 'connect' || c === 'local_start' }).length,
  minis: document.querySelectorAll('#intro-minis .mini').length, rings: document.querySelectorAll('#intro-rings .intro-ring').length,
  title: document.getElementById('intro-title').textContent, body: document.getElementById('intro-body').textContent, next: document.getElementById('intro-next').textContent,
  skip: !document.getElementById('intro-skip').classList.contains('hidden'), dots: [].map.call(document.querySelectorAll('#intro-dots i'), function (i) { return i.classList.contains('on') ? 1 : 0 }).join('') })`).then(JSON.parse)
const until = async (pred, ms = 6000) => { const end = Date.now() + ms; let s; while (Date.now() < end) { s = await st(); if (pred(s)) return s; await sleep(60) } return s }
/** 把本机存的东西摆成某个样子再开页面(存的东西跟着源走,先随便开一页才写得进去) */
const start = async (store, query, opt) => { await b.open('lang=zh', 300); await b.js(`localStorage.clear(); ${Object.entries(store).map(([k, v]) => `localStorage.setItem(${JSON.stringify(k)}, ${JSON.stringify(v)})`).join('; ')}`); await b.open('intro&' + query, 500, opt) }
try {
  // —— 新装的:不放,当场记下 ——
  await start({}, 'lang=zh&empty')
  let s = await st()
  ok('fresh install: no tour, remembered at once', !s.shown && s.key === 'done' && s.layers === '', s)

  // —— 从旧版升上来、连过电脑的:放 ——
  await start({ 'dsh-tether:lastMode': 'remote' }, 'lang=zh')
  s = await st()
  ok('upgrader: the tour is on, starting from the old home page', s.shown && s.step === 'old' && s.key === null, s)
  ok('nothing connects by itself during the tour', s.layers === '' && s.link === 'off' && s.connects === 0 && s.tab === 'tab-1', s)
  ok('old home page lists the same computers, last used marked', (await text('#old-list')) === '家里的电脑 上次使用 1d5e2e97…625a 改名 删除 公司电脑 7b3c09af…e1d2 改名 删除 c4a81f06…93be c4a81f06…93be 改名 删除' && (await text('#old-count')) === '3' && (await text('#old-version')) === 'DSH Tether v0.1.35', [await text('#old-list'), await text('#old-count'), await text('#old-version')])
  await b.shot('intro_01_old')
  s = await until((x) => x.step === 'out'); await sleep(700); await b.shot('intro_02_out')
  ok('shrinks to a page, the card appears', s.step === 'out' && s.title === '界面换新了' && s.body === '原来的一长页，现在分成三页。' && s.next === '下一步' && s.skip && s.dots === '1000', s)
  s = await until((x) => x.step === 'split'); await sleep(600); await b.shot('intro_03_split')
  s = await until((x) => x.step === 'pages'); await sleep(900); await b.shot('intro_04_pages')
  ok('three small screens, one per tab', s.step === 'pages' && s.minis === 3 && (await text('#intro-minis .mini-label:nth-of-type(4)')) === '电脑' && (await text('#intro-minis')).endsWith('电脑 本机 设置'), [s.minis, (await text('#intro-minis')).slice(-12)])
  // 小屏都在说明卡上面、在屏幕里面,互相不叠
  const geo = JSON.parse(await b.js(`JSON.stringify({ panel: document.getElementById('intro-panel').getBoundingClientRect().top, w: innerWidth, minis: [].map.call(document.querySelectorAll('#intro-minis .mini'), function (m) { var r = m.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)] }) })`))
  ok('small screens sit above the card, inside the screen, side by side', geo.minis.every((m, i) => m[0] >= 0 && m[2] <= geo.w && m[3] < geo.panel && (i === 0 || m[0] >= geo.minis[i - 1][2])), geo)
  await sleep(400)
  s = await st()
  ok('the demo waits here for the person', s.step === 'pages' && s.connects === 0, s)

  await b.tap('#intro-next')
  s = await until((x) => x.step === 'tab-1' && x.landed)
  await sleep(500); await b.shot('intro_05_tab1')
  s = await st()
  ok('first page: real UI underneath, the card explains it', s.step === 'tab-1' && s.landed && s.title === '电脑' && s.body === '上次用的那台在最上面，其他的排在下面。改名、删除在 ⋯ 里。' && s.dots === '0100' && s.tab === 'tab-1', s)
  ok('the ⋯ buttons it talks about are ringed', s.rings >= 2, s.rings)
  await b.tap('#intro-next'); await sleep(700); await b.shot('intro_06_tab2')
  s = await st()
  ok('second page', s.step === 'tab-2' && s.title === '本机' && s.tab === 'tab-2' && s.rings === 0 && s.dots === '0010' && s.next === '下一步', s)
  await b.tap('#intro-next'); await sleep(700); await b.shot('intro_07_tab3')
  s = await st()
  ok('last page: no skip, the button says get started', s.step === 'tab-3' && s.title === '设置' && s.tab === 'tab-3' && !s.skip && s.next === '开始使用' && s.dots === '0001', s)
  await b.tap('#intro-next'); await sleep(600)
  s = await st()
  ok('done: gone, remembered, back on the first tab, still nothing connected', !s.shown && s.key === 'done' && s.tab === 'tab-1' && s.link === 'off' && s.connects === 0 && s.minis === 0, s)
  await b.shot('intro_08_after')
  await b.open('intro&lang=zh', 500)
  s = await st()
  ok('next launch: no tour, straight back into the session as usual', !s.shown && s.layers === 'session' && s.connects === 1, s)

  // —— 跳过;演示没放完就点下一步 ——
  await start({ 'dsh-tether:lastMode': 'remote' }, 'lang=zh')
  await until((x) => x.step === 'out')
  await b.tap('#intro-skip'); await sleep(500)
  s = await st()
  ok('skip: gone and remembered', !s.shown && s.key === 'done' && s.tab === 'tab-1' && s.connects === 0, s)
  await start({ 'dsh-tether:lastMode': 'remote' }, 'lang=zh')
  await until((x) => x.step === 'out'); await sleep(350)
  await b.tap('#intro-next')
  s = await until((x) => x.step === 'tab-1' && x.landed)
  ok('next pressed before the demo ends: goes straight to the first page', s.step === 'tab-1' && s.landed, s)
  await b.tap('#intro-next'); await b.tap('#intro-next'); await sleep(500)
  s = await st()
  ok('quick double press does not leave the stage behind', s.step === 'tab-3' && s.landed && s.minis === 0 && s.tab === 'tab-3', s)

  // —— 不带本地运行时的构建:两页 ——
  await start({ 'dsh-tether:lastMode': 'remote' }, 'lang=zh&nolocal')
  s = await until((x) => x.step === 'pages'); await sleep(900); await b.shot('intro_09_two_pages')
  ok('two tabs: two small screens, the text says two', s.minis === 2 && s.body === '原来的一长页，现在分成两页。' && s.dots === '100' && (await b.js(`document.querySelector('#old [data-to="tab-2"]').classList.contains('hidden')`)), s)
  await b.tap('#intro-next'); await until((x) => x.landed)
  await b.tap('#intro-next'); await sleep(600)
  s = await st()
  ok('two tabs: second step is settings and it is the last', s.step === 'tab-3' && s.tab === 'tab-3' && s.next === '开始使用' && s.dots === '001', s)

  // —— 只用过本机、没配过电脑 ——
  await start({ 'dsh-tether:lastMode': 'local' }, 'lang=zh&empty')
  s = await until((x) => x.step === 'pages')
  ok('used only on this phone: tour runs, DSH is not started by itself', s.shown && s.connects === 0 && (await text('#old-empty')).startsWith('还没有配对过的电脑'), [s, await text('#old-empty')])
  await b.tap('#intro-next'); s = await until((x) => x.landed); await sleep(400)
  s = await st()
  ok('no computers: the first page says so differently, nothing to ring', s.body === '添加过的电脑都排在这一页。' && s.rings === 0, s)
  await b.shot('intro_10_empty_tab1')

  // —— 配过电脑、但那时还没有「上次用的是哪边」这条记录的老版本 ——
  await start({}, 'lang=zh')
  s = await st()
  ok('computers in the book are enough to count as an upgrader', s.shown && s.connects === 0, s)

  // —— 减少动态效果;英文;深色 ——
  await b.calm(true)
  await start({ 'dsh-tether:lastMode': 'remote' }, 'lang=zh')
  s = await st()
  ok('reduced motion: starts from the small screens, no flying about', s.shown && s.step === 'pages' && s.minis === 3, s)
  await b.calm(false)
  await start({ 'dsh-tether:lastMode': 'remote' }, 'lang=en', { dark: true })
  s = await until((x) => x.step === 'pages'); await sleep(900); await b.shot('intro_11_en_dark_pages')
  ok('english', s.title === 'A new look' && s.body === 'The one long page is now three pages.' && s.next === 'Next' && (await text('#intro-skip')) === 'Skip', s)
  await b.tap('#intro-next'); await until((x) => x.landed); await sleep(500); await b.shot('intro_12_en_dark_tab1')
  ok('no page errors', b.logs.length === 0, b.logs)
} catch (e) { console.log('ABORT', e.message); ok('ran to the end', false) } finally { await b.close(); process.exitCode = ok.done() ? 1 : 0 }
