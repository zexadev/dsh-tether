// DSH Tether 手机端界面。
//   标签页:电脑 / 本机 / 设置,底部导航切换;
//   盖在标签页上面的:会话(全屏,里面是 dsh 自己的界面)、添加电脑、扫码,以及几张从底边升起的弹层;
//   两台状态机:link(连电脑的那条连接)和 local(手机上跑的 dsh),界面上的字和按钮都从它们推出来;
//   从旧版升上来第一次打开时,最上面还会盖一层「新界面介绍」。
// 连接本身全在 Rust 那层,这里只发命令、听事件。
const { invoke } = window.__TAURI__.core
const { listen } = window.__TAURI__.event
const notification = window.__TAURI__.notification

/** 项目主页;「关于」里的几个入口、检查更新与下载都指到这里 */
const PROJECT_URL = 'https://github.com/zexadev/dsh-tether'
const LATEST_RELEASE_API = 'https://api.github.com/repos/zexadev/dsh-tether/releases/latest'
const RELEASES_URL = PROJECT_URL + '/releases'
const ISSUES_URL = PROJECT_URL + '/issues'

const $ = (id) => document.getElementById(id)
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';')
const isAndroid = /Android/i.test(navigator.userAgent)
const still = matchMedia('(prefers-reduced-motion: reduce)').matches
const dot = '<span class="dot"></span>'
/** 本机偏好;读不到(隐私模式、被清)就当没有 */
const prefs = {
  get(key) { try { return localStorage.getItem(key) } catch { return null } },
  set(key, value) { try { localStorage.setItem(key, value) } catch {} },
}
const LAST_MODE_KEY = 'dsh-tether:lastMode'
/** 新界面介绍放过了没有(放过、或者用不着放,都记 done) */
const INTRO_KEY = 'dsh-tether:intro-tabs'
const WAKE_LOCK_KEY = 'dsh-tether:wakeLock'

// —— 时间的几种说法 ——
/** 一段时长:不到 1 分钟 / 12 分钟 / 3 小时 5 分钟 */
function span(ms) {
  const n = Math.floor(ms / 60000)
  if (n < 1) return t('time.under1')
  return n < 60 ? t('time.min', { n }) : t('time.hours', { h: Math.floor(n / 60), m: n % 60 })
}
/** 多久以前(secs 是 Unix 秒) */
function ago(secs) {
  const d = Date.now() / 1000 - secs
  if (d < 60) return t('time.justNow')
  if (d < 3600) return t('time.minAgo', { n: Math.floor(d / 60) })
  if (d < 86400) return t('time.hoursAgo', { n: Math.floor(d / 3600) })
  if (d < 14 * 86400) return t('time.daysAgo', { n: Math.floor(d / 86400) })
  if (d < 60 * 86400) return t('time.weeksAgo', { n: Math.floor(d / (7 * 86400)) })
  return t('time.monthsAgo', { n: Math.floor(d / (30 * 86400)) })
}
const megabytes = (bytes) => (bytes / 1048576).toFixed(bytes < 1048576 * 100 ? 1 : 0) + ' MB'
const gigabytes = (bytes) => (bytes / 1073741824).toFixed(1) + ' GB'

// —— 底部导航 ——
// 有几项、圆点停在哪都按实际项数算:不带本地运行时的构建没有「本机」这一页,导航只剩两项
const nav = $('nav')
let list = []
let tabIds = []
let tab = -1
function setupNav() {
  list = [...nav.querySelectorAll('.list')]
  tabIds = list.map((x) => x.dataset.tab)
  nav.style.setProperty('--n', list.length)
  list.forEach((item, i) => item.addEventListener('click', (e) => { e.preventDefault(); show(i) }))
}
function show(i) {
  if (i === tab) return
  list.forEach((x, k) => x.classList.toggle('active', k === i))
  nav.style.setProperty('--i', i)
  document.querySelectorAll('#root > .view').forEach((x) => x.classList.toggle('hidden', x.id !== tabIds[i]))
  // 同级切换:往右边的标签切,内容就从右边进
  const el = $(tabIds[i])
  if (tab >= 0) { el.classList.remove('tab-in-l', 'tab-in-r'); void el.offsetWidth; el.classList.add(i > tab ? 'tab-in-r' : 'tab-in-l') }
  tab = i
  if (tabIds[i] === 'tab-2') { refreshLocalInfo(); refreshLocalStorage(); refreshOffice() }
  if (tabIds[i] === 'tab-3') refreshNotify()
}

// —— 一层层盖上去的页面和弹层:每开一层压一条历史,系统返回手势就是关最上面那层 ——
const layers = []
let afterClose = null
const isSheet = (id) => $(id).classList.contains('bsheet')
const topLayer = () => layers[layers.length - 1]
function openLayer(id) {
  // 弹层同时只留一张:从「粘贴」走到「确认」是换掉,不是再叠一张
  const top = topLayer()
  if (top && isSheet(top) && isSheet(id)) { $(top).classList.remove('on'); layers[layers.length - 1] = id }
  else { layers.push(id); history.pushState({ n: layers.length }, '') }
  $(id).classList.add('on')
  sync()
}
function closeTop() {
  const el = $(layers.pop())
  if (el.contains(document.activeElement)) document.activeElement.blur()   // 层里的输入框还占着焦点的话,键盘跟着收
  el.classList.remove('on', 'under')
  sync()
}
function back() { history.back() }
addEventListener('popstate', (e) => {
  const n = (e.state && e.state.n) || 0
  while (layers.length > n) closeTop()
  if (afterClose && !layers.length) { const f = afterClose; afterClose = null; f() }
  // 退回到早先的历史条目了:让 dsh 界面那个 iframe 把自己登记进这一条(为什么要登记,见 src-tauri/frame-history.js)
  forwardToFrame({ type: 'dsh-tether:pin-history' })
})
function sync() {
  const top = topLayer()
  $('bmask').classList.toggle('on', layers.some(isSheet))
  // 整页的层里,最上面那页之外都往左让开;弹层不算,它盖着的页不动
  const pages = layers.filter((id) => !isSheet(id))
  $('root').classList.toggle('under', pages.length > 0)
  pages.forEach((id, k) => $(id).classList.toggle('under', k < pages.length - 1))
  story(top === 'add')
  scanning(top === 'scan')
}
// 安卓的返回键(返回手势)由这里接,不交给 WebView 自己退。WebView 判断「还能不能后退」时,不算没经过触摸就压进去的
// 历史条目——冷启动直接进会话压的那条就是。那时按返回键它当作没得退,直接把 App 退到后台,会话页还开着没关。
// 实测(安卓 13,WebView 109):脚本打开一层后按返回键,那层还在,App 已经到了后台;点屏幕打开的层则是一层层关。
// 接过来之后只看页面自己记的层:有层就关最上面那层(走的还是 history.back,dsh 界面在 iframe 里自己压的条目照样先退它的),
// 一层都没有才离开 App(退到后台,不销毁)。
const appApi = window.__TAURI__.app
if (isAndroid && appApi && appApi.onBackButtonPress) {
  Promise.resolve(appApi.onBackButtonPress(() => { if (layers.length) back(); else invoke('leave_app').catch(() => {}) })).catch(() => {})
}
/** 需要不带动画地摆好一堆层时(开机直接进会话、配对成功后收掉底下几层)临时挂上,摆完下一帧摘掉 */
const settle = () => requestAnimationFrame(() => requestAnimationFrame(() => document.documentElement.classList.remove('instant')))
document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', back))
$('bmask').addEventListener('click', back)
// 键盘弹出时把底部弹层顶到键盘上沿。App 里页面自己会跟着键盘变矮(见安卓插件里对 IME 的处理),
// 这个差一直是 0;别的环境(iOS、浏览器里调试)键盘是盖上来的,要自己算
if (window.visualViewport) {
  const vv = window.visualViewport
  const lift = () => {
    const kb = vv.scale > 1.01 ? 0 : Math.round(innerHeight - vv.height - vv.offsetTop)
    document.documentElement.style.setProperty('--kb', (kb > 80 ? kb : 0) + 'px')
  }
  vv.addEventListener('resize', lift)
  vv.addEventListener('scroll', lift)
}

// —— 电脑:主机簿和当前这条连接 ——
let book = { hosts: [], current: null }
const hostOf = (id) => book.hosts.find((h) => h.id === id)
const shortId = (id) => id.slice(0, 8) + '…' + id.slice(-4)
/** 一台电脑显示出来的名字:配对时起的,没起就退回 ID 缩写 */
const nameOf = (id) => { const h = hostOf(id); return h ? (h.label || shortId(h.id)) : '' }
// 当前这条连接。status:
//   off 没连(自己断开的,或者还没连过)
//   wait 正在连 → opening 连上了、dsh 界面还在开 → live 可以用了
//   failed 没连上 / lost 用着用着断了
// path 是 direct / relay,还不知道时为空;since 是连上的时刻(毫秒)
let link = { id: null, status: 'off', path: '', detail: '', since: 0 }
/** 会话页现在显示的是连电脑的这条,还是本机 DSH */
let sessionKind = 'remote'
/** 连上之后 Rust 给的本地代理地址;iframe 指到它就是那台电脑上的 dsh */
let remoteUrl = null
/** 退到后台期间掉线,就地重连过一次了没有(只试一次,见 onRemoteState) */
let bgRetried = false
const PATH = () => ({ direct: t('path.direct'), relay: t('path.relay') })

async function refreshHosts() {
  book = await invoke('list_hosts')
  // 当前这台被删了、或者还没定:落到主机簿记的那台
  if (!hostOf(link.id)) link = { id: book.current ?? (book.hosts[0] ? book.hosts[0].id : null), status: 'off', path: '', detail: '', since: 0 }
  renderLink()
}

function renderLink() {
  // 一台都没添加:主卡的位置换成一张说明「还没有添加电脑」的卡。添加按钮就在那张卡上,右上角那颗先收起来,免得一页两颗
  const empty = book.hosts.length === 0
  $('pc-has').classList.toggle('hidden', empty)
  $('pc-empty').classList.toggle('hidden', !empty)
  $('pc-add').classList.toggle('hidden', empty)
  if (empty) return
  const st = link.status, up = st === 'opening' || st === 'live'
  const cls = st === 'wait' ? 'st-wait' : up ? (link.path === 'relay' ? 'st-relay' : '') : 'st-off'
  const connected = link.path ? t('status.connected', { path: PATH()[link.path] }) : t('status.connectedPlain')
  const line = up ? connected : t({ wait: 'status.connecting', failed: 'status.failed', lost: 'status.lost', off: 'status.disconnected' }[st])
  // 「电脑」页:主卡跟着这条连接走,其余的电脑排在下面
  const spot = $('pc-spot')
  spot.classList.remove('st-relay', 'st-off', 'st-wait')
  if (cls) spot.classList.add(cls)
  $('pc-name').textContent = nameOf(link.id)
  $('pc-state').innerHTML = dot + esc(line + (st === 'live' ? ' · ' + span(Date.now() - link.since) : ''))
  $('pc-go').firstChild.textContent = t(up || st === 'wait' ? 'session.open' : 'status.reconnect')
  $('pc-list').innerHTML = book.hosts.filter((h) => h.id !== link.id).map((h) => `<div class="card pc" data-id="${esc(h.id)}">
      <div class="tile"><svg class="ico"><use href="#i-monitor"/></svg></div>
      <div class="row-body"><div class="pc-name">${esc(nameOf(h.id))}</div>${h.lastUsed ? `<div class="pc-state">${esc(t('hosts.lastUsed', { when: ago(h.lastUsed) }))}</div>` : h.label ? `<div class="pc-state">${esc(shortId(h.id))}</div>` : ''}</div>
      <button class="pill" data-act="connect">${esc(t('hosts.connect'))}</button>
      <button class="more" data-act="more" aria-label="${esc(t('common.more'))}">⋯</button>
    </div>`).join('')
  $('pc-others').classList.toggle('hidden', book.hosts.length < 2)   // 只有一台时没有「其他电脑」
  // 会话页:顶栏那行状态,和正文里那张连接卡
  if (sessionKind !== 'remote') return
  const s = $('session')
  s.dataset.kind = 'remote'; s.dataset.link = st; s.dataset.path = up ? link.path : ''
  $('s-name').textContent = nameOf(link.id)
  $('s-state').innerHTML = dot + esc(up ? (link.path ? PATH()[link.path] : t('status.connectedPlain')) : t({ wait: 'status.connectingShort', failed: 'status.disconnected', lost: 'status.lostShort', off: 'status.disconnected' }[st]))
  if (st === 'live') return   // 卡片正在退场,上面的字保持上一步的样子
  $('conn-card').className = 'spot conn-card ' + cls
  $('conn-name').textContent = nameOf(link.id)
  $('conn-state').innerHTML = dot + esc(line)
  $('conn-bar').classList.add('hidden')
  $('conn-detail').textContent = st === 'opening' ? t('session.opening') : link.detail
  $('conn-actions').innerHTML = st === 'wait' || st === 'opening'
    ? `<button class="hero-alt" data-act="cancel-link">${esc(t('common.cancel'))}</button>`
    : `<button class="hero-go" data-act="retry-link">${esc(t(st === 'failed' ? 'status.retry' : 'status.reconnect'))}</button><button class="hero-alt" data-act="back">${esc(t('status.switch'))}</button>`
}

/** 连某一台:它立刻成为当前连接(原来那条被换掉),人直接进会话页等,不在列表页干等 */
function connectTo(id) {
  prefs.set(LAST_MODE_KEY, 'remote')
  link = { id, status: 'wait', path: '', detail: '', since: 0 }
  remoteUrl = null
  sessionKind = 'remote'
  if (shown.kind) clearFrame()
  renderLink()
  if (topLayer() !== 'session') openLayer('session')
  startConnect(id)
}
/** 只发起连接,不动界面上开着哪一层(后台掉线后的那一次重连、回前台的重连用) */
function startConnect(id) {
  invoke('connect', { id }).catch((e) => onRemoteState({ status: 'disconnected', detail: String(e), code: '', pairing: false }))
}
function openSession() {
  sessionKind = 'remote'
  // iframe 里装着的要是本机那边的界面,换回这台电脑的
  if (shown.kind !== 'remote' && remoteUrl && (link.status === 'opening' || link.status === 'live')) { link.status = 'opening'; loadFrame('remote', remoteUrl) }
  renderLink()
  if (topLayer() !== 'session') openLayer('session')
}
function heroGo() { ['failed', 'lost', 'off'].includes(link.status) ? connectTo(link.id) : openSession() }
/** 断开(连到一半就是取消)。结果由 Rust 报回来的那条 disconnected(user) 落到界面上 */
function disconnect() { invoke('disconnect').catch(() => {}) }

function onRemoteState(p) {
  // 0.1.28 / 0.1.29 的插件在 dsh 界面里另画了一份主机面板,它要这份状态(见下面的消息桥)
  lastRemoteState = { status: p.status, detail: p.detail }
  forwardToFrame({ type: 'dsh-tether:event', name: 'remote:state', payload: lastRemoteState })
  if (p.pairing) { onPairState(p); return }
  if (p.status === 'connecting') {
    if (link.status !== 'wait') { link.status = 'wait'; link.path = '' }
    link.detail = p.detail   // 平时就是「正在连接…」,不显示;本地代理没起来时这里是原因
  } else if (p.status === 'connected' && !remoteUrl) {
    // 连是连上了,但本地代理没起来(没有 proxy-ready):界面无从加载,当作没连上,把原因摆出来
    link.status = 'failed'
  } else if (p.status === 'connected') {
    link.status = 'opening'; link.since = Date.now(); link.detail = ''
    bgRetried = false
    // 连接是在退到后台期间建立的:立刻挂上保活服务,别让它一建立就被冻结
    if (document.visibilityState !== 'visible') startKeepAlive()
    // 人这会儿要是在看本机那边的会话,先不装,等他再点进来(见 openSession)
    if (sessionKind === 'remote') loadFrame('remote', remoteUrl)
    refreshHosts().catch(() => {})   // 「上次使用」变了
  } else {
    const was = link.status
    link.path = ''
    remoteUrl = null
    if (shown.kind === 'remote') clearFrame()
    if (p.code === 'user') { link.status = 'off'; link.detail = '' }
    else if (was === 'opening' || was === 'live') { link.status = 'lost'; link.detail = p.detail }
    else { link.status = 'failed'; link.detail = p.detail }
    // 退到后台期间掉的线:保活服务还撑着进程,就地试一次重连;再失败就收手,回前台再说
    if (p.code !== 'user' && document.visibilityState !== 'visible' && !bgRetried && hostOf(link.id)) {
      bgRetried = true
      link.status = 'wait'
      renderLink()
      startConnect(link.id)
      return
    }
    stopKeepAlive()
  }
  renderLink()
}

// —— 会话页里放 dsh 界面的 iframe ——
/** 里面现在装的是哪边的界面(remote / local),地址是什么;没装东西时两项为空 */
let shown = { kind: null, url: null }
/** dsh 界面的源;只认这个源发来的消息 */
let webUiOrigin = null
/** 现在那个 iframe 元素;没装东西时为空 */
let frame = null
let frameSeq = 0
/**
 * 把 dsh 界面装进来。每装一次都换一个新的 iframe 元素,名字也不重样,不在旧的那个里换地址。
 * 浏览器的前进后退是连着子框架一起记的:在同一个 iframe 里换过地址,之后退回早先的历史条目
 * (关会话页、关弹层走的都是历史),它会被还原成那个条目当时装着的页面——实测换了一台电脑再
 * 返回列表,iframe 里又变回上一台的页面,而那条连接早就没了。新元素、新名字,早先的条目里
 * 没有它,前进后退就动不到它。
 * 同一个地址也照样重装:上一条连接的代理监听已经随连接结束,旧页面里的 WebSocket 是死的。
 */
function loadFrame(kind, url) {
  shown = { kind, url }
  webUiOrigin = new URL(url).origin
  const next = document.createElement('iframe')
  next.className = 'webui'
  next.title = 'DeepSeek Harness'
  next.name = 'dsh-' + (++frameSeq)
  next.addEventListener('load', () => {
    if (next !== frame) return   // 已经被换掉了
    // 界面装好了:连接卡退场,露出 dsh
    if (shown.kind === 'remote' && link.status === 'opening') { link.status = 'live'; renderLink() }
    if (shown.kind === 'local' && local.status === 'opening') { local.status = 'live'; renderLocal() }
    notifyConnected()
  })
  next.src = url
  if (frame) frame.remove()
  frame = next
  $('webui-slot').append(next)
}
function clearFrame() {
  shown = { kind: null, url: null }
  webUiOrigin = null
  if (frame) frame.remove()
  frame = null
}
/**
 * 告诉 dsh 界面「连接已经建立」。那边的注入脚本据此把连接阶段的加载文字(正在加载工作区…)恢复原样。
 * connected 事件到达时 iframe 可能还没跑完自己的脚本,所以 iframe 每次 load 都补发一次,由注入脚本自己幂等处理。
 */
function notifyConnected() {
  if (shown.kind !== 'remote' || (link.status !== 'opening' && link.status !== 'live')) return
  forwardToFrame({ type: 'dsh-tether:connected' })
}
function forwardToFrame(msg) {
  if (webUiOrigin === null || frame === null) return
  frame.contentWindow?.postMessage(msg, webUiOrigin)
}

// 会话页右上角的 ⋯。连着电脑:刷新 / 断开;本机 DSH:刷新 / 停止(本机没有「断开」这回事,不想让它跑了就是停掉)
function sessionMenu() { sheet($('s-name').textContent, ['reload', sessionKind === 'local' ? 'stop' : 'disconnect']) }
/** 刷新:dsh 界面重新加载一遍,连接不动。加载的这一会儿正文还是那张卡(已连接,正在打开会话) */
function reloadSession() {
  if (sessionKind === 'local') { if (!local.url) return; local.status = 'opening'; renderLocal(); loadFrame('local', local.url) }
  else { if (!remoteUrl) return; link.status = 'opening'; renderLink(); loadFrame('remote', remoteUrl) }
}
/** 断开 / 停止:菜单和会话页一起退掉,回到下面的标签页。一步就能连回来,不再问一遍 */
function leaveSession() {
  if (sessionKind === 'local') stopLocal(); else disconnect()
  history.go(-layers.length)
}

// —— 本机 DSH ——
// status:
//   off 没在跑 → unpack 首次启动,先解压(pct 走到 100)→ boot 正在启动 → opening 起来了、dsh 界面还在开 → live 运行中
//   failed 没起来,detail 是原因
// 启动和连电脑是同一个走法:点了就进会话页,等的过程写在会话页那张卡上;本机页的主卡同步同一个状态
let local = { available: false, status: 'off', pct: 0, detail: '', since: 0, url: null }
/** 状态行:圆点 + 一句话 +(有进度时)后面跟一个数。只有那句话变了才重写整行,进度只改那个数:
 *  整行重写会让圆点的闪烁从头再来,读屏也会把整句再念一遍 */
function setLine(el, text, num = '') {
  const cur = el.querySelector('.txt')
  if (!cur || cur.textContent !== text) {
    el.innerHTML = dot + '<span class="txt"></span><span class="num" aria-hidden="true"></span>'
    el.querySelector('.txt').textContent = text
  }
  el.lastChild.textContent = num
}
function setBar(el, st) {
  el.classList.toggle('hidden', st !== 'unpack' && st !== 'boot')
  el.classList.toggle('busy', st === 'boot')
  el.firstChild.style.width = st === 'unpack' ? local.pct + '%' : ''
  if (st === 'unpack') el.setAttribute('aria-valuenow', local.pct); else el.removeAttribute('aria-valuenow')
}
function setHtml(el, html) { if (el.innerHTML !== html) el.innerHTML = html }
function renderLocal() {
  if (!local.available) return   // 这个构建没有「本机」页,它的元素开机时已经拿掉了
  const st = local.status, busy = st === 'unpack' || st === 'boot', up = st === 'opening' || st === 'live'
  const line = t({ off: 'local.idle', unpack: 'local.unpacking', boot: 'local.starting', opening: 'local.running', live: 'local.running', failed: 'local.failed' }[st])
  const num = st === 'unpack' ? ' · ' + local.pct + '%' : ''
  // 「本机」页:主卡
  const hero = $('lc-hero')
  hero.classList.toggle('st-wait', busy)
  hero.classList.toggle('is-off', st === 'off' || st === 'failed')
  setLine($('lc-state'), line, up ? ' · ' + span(Date.now() - local.since) : num)
  setBar($('lc-bar'), st)
  $('lc-go').firstChild.textContent = t(st === 'off' ? 'local.start' : st === 'failed' ? 'status.retry' : 'session.open')
  const more = $('lc-more')
  more.textContent = t(busy ? 'common.cancel' : 'local.stop')
  more.classList.toggle('hidden', !busy && !up)
  // 会话页:顶栏那行状态,和正文里那张卡(和连电脑时是同一张,只是没有电脑那一头)
  if (sessionKind !== 'local') return
  const s = $('session')
  s.dataset.kind = 'local'; s.dataset.link = busy ? 'wait' : st; s.dataset.path = ''
  $('s-name').textContent = t('local.name')
  setLine($('s-state'), t(busy ? 'local.startingShort' : up ? 'local.running' : 'local.idle'))
  if (st === 'live') return   // 卡片正在退场,上面的字保持上一步的样子
  $('conn-card').className = 'spot conn-card ' + (busy ? 'st-wait' : up ? '' : 'st-off')
  $('conn-name').textContent = t('local.name')
  setLine($('conn-state'), line, num)
  setBar($('conn-bar'), st)
  const detail = st === 'opening' ? t('session.opening') : st === 'failed' ? local.detail : ''
  if ($('conn-detail').textContent !== detail) $('conn-detail').textContent = detail
  setHtml($('conn-actions'), busy || st === 'opening'
    ? `<button class="hero-alt" data-act="cancel-local">${esc(t('common.cancel'))}</button>`
    : `<button class="hero-go" data-act="start-local">${esc(t(st === 'failed' ? 'status.retry' : 'local.start'))}</button>`)
}
function openLocal() {
  sessionKind = 'local'
  // iframe 里装着的要是电脑那边的界面,换成本机的
  if (shown.kind !== 'local' && local.url && (local.status === 'opening' || local.status === 'live')) { local.status = 'opening'; loadFrame('local', local.url) }
  renderLocal()
  if (topLayer() !== 'session') openLayer('session')
}
async function startLocal() {
  prefs.set(LAST_MODE_KEY, 'local')
  sessionKind = 'local'
  local.status = 'boot'; local.pct = 0; local.detail = ''
  if (shown.kind) clearFrame()
  renderLocal()
  if (topLayer() !== 'session') openLayer('session')
  try {
    local.url = await invoke('local_start')
    local.status = 'opening'
    local.since = Date.now()
    // 等的时候人可能已经退出去、进了电脑那边的会话:那就先不装,等他再点进来
    if (sessionKind === 'local') loadFrame('local', local.url)
  } catch (e) {
    // "cancelled" 是 Rust 定的词:启动途中被叫停,不算失败
    if (String(e) === 'cancelled') local.status = 'off'
    else { local.status = 'failed'; local.detail = String(e) }
  }
  renderLocal()
  refreshLocalInfo()
  refreshLocalStorage()
  refreshOffice()
}
/** 停掉本机 DSH;正在启动的话把启动叫停(那次 local_start 自己会以 cancelled 收尾) */
async function stopLocal() {
  const starting = local.status === 'unpack' || local.status === 'boot'
  await invoke('local_stop').catch(() => {})
  if (!starting) { local.status = 'off'; local.url = null }
  if (shown.kind === 'local') clearFrame()
  renderLocal()
  refreshLocalInfo()
  refreshLocalStorage()
  refreshOffice()
}
/** 启动到一半不想等了。人要是在会话页里,退回本机页 */
function cancelLocal() { stopLocal(); if (topLayer() === 'session' && sessionKind === 'local') back() }
function localGo() { local.status === 'off' || local.status === 'failed' ? startLocal() : openLocal() }
function onLocalState(p) {
  // 只在启动途中认这些进度:启动被取消之后,已经开始的解压还会在后台跑完、接着报进度
  if (local.status !== 'unpack' && local.status !== 'boot') return
  if (p.status === 'extracting') { local.status = 'unpack'; if (typeof p.progress === 'number') local.pct = p.progress }
  else if (p.status === 'starting') local.status = 'boot'
  renderLocal()
  // 0.1.28 / 0.1.29 的插件面板也要这条(见下面的消息桥)
  forwardToFrame({ type: 'dsh-tether:event', name: 'local:state', payload: { status: p.status, detail: p.detail } })
}
/** 「本机」页下面那几张卡:版本、运行目录、占用内存、已运行多久、这台手机的内存 */
async function refreshLocalInfo() {
  if (!local.available) return
  const [info, device] = await Promise.all([invoke('local_info').catch(() => null), invoke('device_info').catch(() => null)])
  if (info) {
    const running = typeof info.uptime === 'number'
    const put = (id, text) => { $(id).textContent = text; $(id).classList.toggle('muted', text === '—') }
    put('lc-mem', running && info.memory ? megabytes(info.memory) : '—')
    put('lc-since', running ? span(info.uptime * 1000) : '—')
    put('lc-dsh', info.dsh || '—')
    put('lc-node', info.node || '—')
    $('lc-dir').textContent = info.dir
    if (running) local.since = Date.now() - info.uptime * 1000
  }
  const card = $('lc-phone')
  card.classList.toggle('hidden', !device)
  if (!device) return
  const mine = info && info.memory ? info.memory : 0
  const used = Math.max(0, device.memTotal - device.memAvail - mine)   // 别的东西占掉的
  $('lc-phone-name').textContent = device.name
  $('lc-phone-sys').textContent = `Android ${device.release} · API ${device.sdk}`
  $('lc-meter-other').style.width = (used / device.memTotal * 100).toFixed(1) + '%'
  $('lc-meter-dsh').style.width = (mine / device.memTotal * 100).toFixed(1) + '%'
  $('lc-legend-dot').classList.toggle('hidden', !mine)
  $('lc-legend-dsh').classList.toggle('hidden', !mine)
  $('lc-legend-dsh').textContent = 'DSH ' + megabytes(mine)
  $('lc-other').textContent = t('local.memOther', { size: gigabytes(used) })
  $('lc-total').textContent = t('local.memTotal', { size: gigabytes(device.memTotal) })
}
/** 本机 DSH 在手机上占的空间:解压出来的运行时和会话数据各多少。要数两万多个文件,只在进这一页、起停、删除之后量 */
let localStore = { runtime: 0, data: 0 }
const bytesText = (n) => (n >= 1073741824 ? gigabytes(n) : megabytes(n))
async function refreshLocalStorage() {
  if (!local.available) return
  const found = await invoke('local_storage').catch(() => null)
  if (!found) return
  localStore = found
  const el = $('lc-store'), none = !found.runtime && !found.data
  el.textContent = none ? t('local.storageNone') : [found.runtime && t('local.storeRuntime', { size: bytesText(found.runtime) }), found.data && t('local.storeData', { size: bytesText(found.data) })].filter(Boolean).join(' · ')
  el.classList.toggle('muted', none)
  $('lc-remove').classList.toggle('hidden', none)
}
/** Office 文档转换引擎:不在安装包里,要的人自己下(46 MB),装在运行时目录里。
 *  busy:'' 没在忙 / 'load' 正在下载(pct)/ 'unpack' 下完了正在装 / 'remove' 正在删;error 是上一次没成的原因 */
let office = { offered: false, ready: false, installed: false, bytes: 0, unpacked: 0, busy: '', pct: 0, error: '' }
let officeTimer = 0
function renderOffice() {
  const card = $('lc-office-card')
  // 运行时还没解压过的时候没处放,这一行先不出
  card.classList.toggle('hidden', !office.offered || !office.ready)
  if (!office.offered || !office.ready) return
  const el = $('lc-office'), go = $('lc-office-go'), bar = $('lc-office-bar')
  el.textContent = office.busy === 'load' ? t('local.officeLoading', { pct: office.pct })
    : office.busy === 'unpack' ? t('local.officeInstalling')
    : office.busy === 'remove' ? t('local.removing')
    : office.error ? office.error
    : office.installed ? t('local.officeDone', { size: bytesText(office.unpacked) })
    : t('local.officeNone', { size: bytesText(office.bytes) })
  el.classList.toggle('muted', !office.busy && !office.installed && !office.error)
  el.classList.toggle('error-text', !office.busy && !!office.error)
  bar.classList.toggle('hidden', office.busy !== 'load' && office.busy !== 'unpack')
  bar.classList.toggle('busy', office.busy === 'unpack')
  bar.firstChild.style.width = office.busy === 'load' ? office.pct + '%' : ''
  go.textContent = t(office.busy === 'load' ? 'common.cancel' : office.installed ? 'local.remove' : 'local.officeGet')
  go.classList.toggle('danger', !office.busy && office.installed)
  go.disabled = office.busy === 'unpack' || office.busy === 'remove'
}
async function refreshOffice() {
  if (!local.available || office.busy) return
  const found = await invoke('local_office').catch(() => null)
  if (found && !office.busy) Object.assign(office, found)
  renderOffice()
}
async function officeGo() {
  if (office.busy === 'load') { invoke('local_office_cancel').catch(() => {}); return }
  if (office.busy) return
  office.error = ''
  if (office.installed) {
    office.busy = 'remove'; renderOffice()
    try { await invoke('local_office_remove') } catch (e) { office.error = String(e) }
    office.busy = ''
    await refreshOffice()
    refreshLocalStorage()
    return
  }
  office.busy = 'load'; office.pct = 0; renderOffice()
  officeTimer = setInterval(async () => {
    const p = await invoke('local_office_progress').catch(() => null)
    if (!p || office.busy === '' || !(p.total > 0)) return
    office.pct = Math.min(100, Math.floor(p.downloaded / p.total * 100))
    // 下满了:后面是校验和拆包,没有进度可报
    if (p.downloaded >= p.total) office.busy = 'unpack'
    renderOffice()
  }, 400)
  try { await invoke('local_office_install') } catch (e) {
    // "cancelled" 是下载那头定的词:人自己不要了,不算失败
    if (String(e) !== 'cancelled') office.error = t('local.officeFailed', { why: String(e) })
  }
  clearInterval(officeTimer)
  office.busy = ''
  await refreshOffice()
  refreshLocalStorage()
}
function openLocalRemove() {
  // 没有解压出来的运行时可删的时候,能删的只剩会话数据:那一行不写,开关直接是开的
  $('lr-runtime').textContent = localStore.runtime ? t('local.storeRuntime', { size: bytesText(localStore.runtime) }) : ''
  $('lr-data').textContent = bytesText(localStore.data)
  $('lr-with-data').checked = !localStore.runtime
  $('lr-error').classList.add('hidden')
  $('lr-go').disabled = false
  $('lr-go').textContent = t('local.remove')
  openLayer('sheet-local-remove')
}
async function doLocalRemove() {
  const go = $('lr-go')
  go.disabled = true
  go.textContent = t('local.removing')
  try {
    // 在跑的话 Rust 那头先停掉再删
    await invoke('local_remove', { withData: $('lr-with-data').checked })
    local.status = 'off'; local.url = null; local.detail = ''
    if (shown.kind === 'local') clearFrame()
    renderLocal()
    back()
  } catch (e) {
    $('lr-error').textContent = String(e)
    $('lr-error').classList.remove('hidden')
    go.disabled = false
    go.textContent = t('local.remove')
  }
  refreshLocalInfo()
  refreshLocalStorage()
  refreshOffice()
}
async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text) } catch {
    // WebView 不给用剪贴板接口时的老办法
    const area = document.createElement('textarea')
    area.value = text
    area.style.cssText = 'position:fixed;opacity:0'
    document.body.append(area)
    area.select()
    document.execCommand('copy')
    area.remove()
  }
  btn.textContent = t('common.copied')
  setTimeout(() => { btn.textContent = t('common.copy') }, 1500)
}

// —— ⋯ 菜单、改名、删除 ——
/** 这张菜单说的是哪台电脑;会话页那张不针对某一台,为空 */
let menuHost = null
const MENU = { rename: 'hosts.rename', delete: 'hosts.delete', reload: 'session.reload', disconnect: 'session.disconnect', stop: 'local.stop' }
function sheet(title, items, id) {
  menuHost = id || null
  $('menu-title').textContent = title
  $('menu-rows').innerHTML = items.map((x) => `<div class="row${['delete', 'disconnect', 'stop'].includes(x) ? ' danger' : ''}" role="button" tabindex="0" data-act="${x}">${esc(t(MENU[x]))}</div>`).join('')
  openLayer('sheet-menu')
}
// 点了菜单里的一项。改名、删除各有下一步:菜单这张换成对应的那张(是换,不是再叠一张)
function menuAct(x) {
  const h = menuHost && hostOf(menuHost)
  if (h && x === 'rename') {
    const input = $('rename-input')
    input.value = nameOf(h.id)
    $('rename-error').classList.add('hidden')
    renameCheck()
    openLayer('sheet-rename')
    // 直接进输入状态,原来的名字整段选中:想全换的直接打字,想改几个字的点一下再改
    input.focus({ preventScroll: true })
    input.select()
  } else if (h && x === 'delete') {
    $('del-name').textContent = nameOf(h.id)
    $('delete-error').classList.add('hidden')
    openLayer('sheet-delete')
  } else if (x === 'reload') { back(); reloadSession() }
  else if (x === 'disconnect' || x === 'stop') leaveSession()
  else back()
}
// 名字不能改成空的:清空了「保存」就按不动
function renameCheck() { $('rename-go').disabled = !$('rename-input').value.trim() }
async function doRename() {
  const label = $('rename-input').value.trim()
  if (!menuHost || !label) return
  try {
    book = await invoke('rename_host', { id: menuHost, label })
    renderLink()
    back()
  } catch (e) {
    $('rename-error').textContent = String(e)
    $('rename-error').classList.remove('hidden')
  }
}
// 删掉一台。删的要是当前这台:连接跟着断(Rust 那边做),主卡换成剩下的第一台;一台不剩就回到「还没有添加电脑」
async function doDelete() {
  if (!menuHost) return
  try {
    book = await invoke('forget_host', { id: menuHost })
    if (link.id === menuHost) link = { id: book.current ?? (book.hosts[0] ? book.hosts[0].id : null), status: 'off', path: '', detail: '', since: 0 }
    renderLink()
    back()
  } catch (e) {
    $('delete-error').textContent = String(e)
    $('delete-error').classList.remove('hidden')
  }
}

// —— 添加电脑:配对码 ——
// 电脑上显示的那一整行是「主机 ID#六位数」。贴进来先拆开给人看一眼(哪台、什么码),起好名字再配
/** 这次要配的:{ peer, code };确认那张弹层开着的时候才有 */
let found = null
function parsePairing(text) {
  const s = String(text).trim()
  const cut = s.lastIndexOf('#')
  if (cut < 1) return null
  const peer = s.slice(0, cut).trim(), code = s.slice(cut + 1).trim()
  return peer.length >= 32 && !/\s/.test(peer) && /^\d{6}$/.test(code) ? { peer, code } : null
}
async function readClipboard() {
  try { return await invoke('clipboard_text') } catch {}
  try { return await navigator.clipboard.readText() } catch {}
  return ''
}
// 输入框空着:按钮是「粘贴」,读剪贴板填进去;已经有字(自己贴的、手打的):按钮是「下一步」
function renderPaste() { $('paste-go').textContent = t($('paste-input').value.trim() ? 'common.next' : 'pair.paste') }
function openPaste() {
  $('paste-input').value = ''
  $('paste-error').classList.add('hidden')
  renderPaste()
  openLayer('sheet-paste')
}
async function pasteGo() {
  const input = $('paste-input')
  if (!input.value.trim()) { input.value = (await readClipboard()).trim(); renderPaste() }
  const parsed = parsePairing(input.value)
  $('paste-error').classList.toggle('hidden', parsed !== null)
  if (parsed === null) { if (!input.value.trim()) input.focus(); return }
  openConfirm(parsed, 'paste')
}

// —— 添加电脑:扫码 ——
// 电脑上那张二维码的内容就是配对码那一整行(主机 ID#六位数),扫到了和贴进来走的是同一条路。
// 相机画面由页面自己取(getUserMedia),识别用带进来的 jsQR(vendor/jsQR.js,用到时才加载)。
// 没用官方扫码插件:它的安卓实现要 Google Play 服务里的识别模块,不带这套服务的手机上用不了。
// scan.state:
//   off 没开 → starting 正在开相机(头一回系统会弹授权框)→ on 开着,在画面里找码
//   noperm 没有相机权限 / nocam 相机打不开(这台设备没有相机、被别的应用占着)
const canScan = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
let scan = { state: 'off', stream: null, timer: null, tipTimer: null, hitTimer: null, hit: false, seq: 0, turn: 0, settingsAt: 0 }
/** 试过、已经不能用了的码(那一整行)。镜头还对着它的时候不再拿它去配:结果一样,还白耗电脑那边的试错次数 */
const deadLines = new Set()
let jsqrLoading = null
function loadJsQR() {
  if (window.jsQR) return Promise.resolve()
  if (!jsqrLoading) {
    jsqrLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script')
      s.src = 'vendor/jsQR.js'
      s.onload = resolve
      s.onerror = () => { jsqrLoading = null; s.remove(); reject(new Error('jsQR failed to load')) }
      document.head.append(s)
    })
  }
  return jsqrLoading
}
function renderScan() {
  $('scan').dataset.scan = scan.state
  $('scan-none-title').textContent = t(scan.state === 'nocam' ? 'scan.unavailable' : 'scan.noPermission')
}
/** 扫码页到了最上面就开相机;被弹层盖住、退到后台、关掉,相机都关(sync 里每次层变了都调) */
function scanning(on) {
  if (on) { if (scan.state === 'off') startScan(); return }
  if (scan.state === 'off') return
  // 只是被弹层盖住的话,「没权限 / 打不开」这个结果留着:盖着的那张收掉之后不重新去要权限,等人点「去开启」
  const failed = scan.state === 'noperm' || scan.state === 'nocam'
  if (!failed || !layers.includes('scan')) stopScan()
}
async function startScan() {
  const mine = ++scan.seq
  scan.state = 'starting'
  scan.hit = false
  scan.settingsAt = 0
  renderScan()
  let stream
  try {
    await loadJsQR()
    // 后置相机。分辨率只提一个方向的期望(够认码就行),另一个方向随相机自己的比例:
    // 手机竖着拿时画面是竖的,两个方向都按横着的 1280×720 提的话,竖画面会被裁成正中一个正方形
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: 'environment', width: { ideal: 1280 } } })
  } catch (e) {
    if (mine !== scan.seq) return
    // NotAllowedError:没给权限(这回点了拒绝,或者早先选过不再询问);别的是没有相机、相机被占着这一类
    scan.state = e && e.name === 'NotAllowedError' ? 'noperm' : 'nocam'
    renderScan()
    return
  }
  // 等的这会儿页面已经关了,或者人已经切到别的应用去了:相机不留着。后一种等回到前台再开(见 visibilitychange)
  if (mine !== scan.seq || document.visibilityState !== 'visible') {
    stream.getTracks().forEach((x) => x.stop())
    if (mine === scan.seq) { scan.state = 'off'; renderScan() }
    return
  }
  scan.stream = stream
  const video = $('scan-video')
  video.srcObject = stream
  // 静音的内嵌视频不受自动播放限制;真播不起来的话认码那步拿不到画面,表现就是一直扫不到
  await video.play().catch(() => {})
  if (mine !== scan.seq) return
  scan.state = 'on'
  renderScan()
  scan.timer = setInterval(scanTick, 160)
}
function stopScan() {
  scan.seq++
  clearInterval(scan.timer); clearTimeout(scan.tipTimer); clearTimeout(scan.hitTimer)
  scan.timer = null
  if (scan.stream) { scan.stream.getTracks().forEach((x) => x.stop()); scan.stream = null }
  const video = $('scan-video')
  video.pause()
  video.srcObject = null
  $('scan-frame').classList.remove('hit')
  $('scan-tip').classList.remove('on')
  scan.state = 'off'
  scan.hit = false
  scan.settingsAt = 0
  renderScan()
}
const scanCanvas = document.createElement('canvas')
function scanTick() {
  const video = $('scan-video')
  if (scan.state !== 'on' || scan.hit || video.readyState < 2 || !video.videoWidth) return
  // 只看画面正中那块正方形(取景框就在那一带)。两个大小轮着认,各认得出对方认不出的:
  //   640 以内:码离得远、在画面里小的时候要这个大小才分得清格子;
  //   320 以内:缩的时候几个像素平均成一个,噪点、屏幕的摩尔纹跟着淡掉。拿画出来的码实测,每个像素加上 ±16 以上的
  //   噪点,原大小认不出来,缩一半就认得出来;码只占画面两成宽时反过来,只有原大小认得出来。
  const side = Math.min(video.videoWidth, video.videoHeight), size = Math.min(side, scan.turn++ % 2 ? 320 : 640)
  if (scanCanvas.width !== size) scanCanvas.width = scanCanvas.height = size
  const ctx = scanCanvas.getContext('2d', { willReadFrequently: true })
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, size, size)
  // 电脑上那张码是白底黑码,反色的不用试(省一半时间)
  const seen = window.jsQR(ctx.getImageData(0, 0, size, size).data, size, size, { inversionAttempts: 'dontInvert' })
  if (!seen || !seen.data) return
  const parsed = parsePairing(seen.data)
  if (!parsed) { scanTip('scan.notPairing'); return }
  if (deadLines.has(parsed.peer + '#' + parsed.code)) { scanTip('scan.stale'); return }
  // 认出来了:取景框亮一下,换到确认那张
  scan.hit = true
  $('scan-tip').classList.remove('on')
  $('scan-frame').classList.add('hit')
  scan.hitTimer = setTimeout(() => openConfirm(parsed, 'scan'), 350)
}
/** 取景框下面那句提示。镜头一直对着同一个东西就一直亮着,移开两秒多后消失 */
function scanTip(key) {
  const tip = $('scan-tip')
  tip.textContent = t(key)
  tip.classList.add('on')
  clearTimeout(scan.tipTimer)
  scan.tipTimer = setTimeout(() => tip.classList.remove('on'), 2600)
}
// 「去开启」:系统还肯弹授权框就再要一次相机(它会弹);不肯了(拒过两回,或者勾过不再询问)就带去系统里本应用的设置页,
// 回来接着开。肯不肯弹是问原生那边的(安卓)。早先是掐表:要一次,0.7 秒内被拒就当它没弹——慢的机器上不弹也要
// 不止 0.7 秒,实测模拟器上就有一回因此没去设置,人停在「没有相机权限」上再点也没用。
// 别的平台问不到(那条命令只有安卓有),也没有能带人去的设置页,就只是再要一次。
async function scanGrant() {
  const perm = await invoke('camera_permission').catch(() => null)
  if (perm && !perm.granted && !perm.canAsk) {
    scan.settingsAt = Date.now()
    invoke('open_settings', { page: 'app' }).catch(() => {})
    return
  }
  startScan()
}
/**
 * 人是不是刚从系统设置回来(去那里开相机权限)。只认打开设置之后隔了一会儿的那次「回到前台」:
 * 页面被闪一下「不可见 → 可见」的情况不止这一种(系统直接拒掉一次权限申请时就会闪,安卓上实测过:
 * 那一下被当成了「从设置回来」,页面当场又去要了一次相机,等人真的回来时反而不试了)。
 * 人去设置里改完再回来,怎么也不止 0.8 秒。
 */
function backFromSettings() { return scan.settingsAt > 0 && Date.now() - scan.settingsAt > 800 }

// 配对没成的几种原因。码不对 / 已失效 / 试错超限 / 被拒绝,都是手上这个码不能再用了(电脑那边换了新码、过了十分钟、
// 试错三次窗口关了):再点多少次结果都一样,还白白耗掉电脑那边的试错次数,所以主按钮换成「重新粘贴」,回去拿一个新的;
// 连不上是网络或电脑那头的事,码还有效,主按钮是「重试」
const PAIR_DEAD = { 'bad-code': 'pair.fail.bad', expired: 'pair.fail.expired', 'no-window': 'pair.fail.expired', 'too-many-attempts': 'pair.fail.toomany' }
/** 上一次配对没成:{ dead: 这个码还能不能用, text: 给人看的话 };没失败过为空 */
let pairFail = null
/** 这一趟是从哪条路进来的:scan 扫码 / paste 粘贴。码不能用了要回去拿新的,回哪里看它 */
let pairVia = 'paste'
/** 正在等 Rust 报这次配对的结果 */
let pairing = false
function renderPair() {
  const err = $('pair-error')
  err.textContent = pairFail ? pairFail.text : ''
  err.classList.toggle('hidden', !pairFail)
  $('found-code').classList.toggle('dead', !!(pairFail && pairFail.dead))
  const btn = $('pair-go')
  btn.disabled = pairing
  btn.textContent = t(pairing ? 'pair.pairing' : pairFail && pairFail.dead ? (pairVia === 'scan' ? 'pair.rescan' : 'pair.repaste') : pairFail ? 'status.retry' : 'pair.submit')
}
/** 码不能用了:记下来(见 deadLines),按钮换成回去拿新码 */
function pairDead(text) {
  pairFail = { dead: true, text }
  if (found) deadLines.add(found.peer + '#' + found.code)
}
function openConfirm(parsed, via) {
  found = parsed
  pairVia = via
  pairFail = null
  pairing = false
  $('found-id').textContent = shortId(parsed.peer)
  $('found-code').innerHTML = [...parsed.code].map((c) => `<i>${esc(c)}</i>`).join('')
  renderPair()
  openLayer('sheet-confirm')
}
function pairGo() {
  if (pairing || !found) return
  // 回去拿新码。扫码来的:收掉这张,底下就是扫码页,相机接着开;粘贴来的:换回粘贴那张,清空了重贴。
  // 填好的两个名字都留着
  if (pairFail && pairFail.dead) { if (pairVia === 'scan') back(); else openPaste(); return }
  pairing = true
  pairFail = null
  renderPair()
  invoke('pair', { peer: found.peer, code: found.code, name: $('pair-name').value, label: $('pair-label').value })
    // 这里报错的是还没发出去就被拦下的(ID 不像 ID、码不是六位数):这个码用不了
    .catch((e) => { pairing = false; pairDead(String(e)); renderPair() })
}
/** Rust 标了 pairing 的那些状态:一次配对从发起到连上或没成 */
async function onPairState(p) {
  if (p.status === 'connecting') return
  pairing = false
  if (p.status !== 'connected') {
    const key = PAIR_DEAD[p.code]
    if (key) pairDead(t(key))
    else if (p.code === 'pair-refused') pairDead(p.detail)
    else pairFail = { dead: false, text: p.code === 'unreachable' ? t('pair.fail.unreachable') : p.detail }
    renderPair()
    return
  }
  // 配对成功就是已经连上了:新电脑记进主机簿,成为当前连接。
  // 先把 link 换成新的再去取主机簿:走哪条路(remote:path)那条事件紧跟着就到,取主机簿要等一下,
  // 等完再换的话,它写进去的 path 就被盖掉了
  prefs.set(LAST_MODE_KEY, 'remote')
  link = { id: null, status: 'opening', path: '', detail: '', since: Date.now() }
  book = await invoke('list_hosts')
  link.id = book.current
  sessionKind = 'remote'
  bgRetried = false
  if (remoteUrl) loadFrame('remote', remoteUrl)
  renderLink()
  if (topLayer() === 'sheet-confirm') finishPair()
}
// 配对成功:弹层落下,会话页直接从右边盖上来;等它盖严了,再把底下那几层不带动画地收掉,历史里只留会话这一条
function finishPair() {
  const n = layers.length, pages = layers.filter((id) => !isSheet(id))
  layers.filter(isSheet).forEach((id) => $(id).classList.remove('on'))
  $('bmask').classList.remove('on')
  if (pages.length) $(pages[pages.length - 1]).classList.add('under')
  $('session').classList.add('on')
  story(false)
  setTimeout(() => {
    document.documentElement.classList.add('instant')
    afterClose = () => { layers.push('session'); history.pushState({ n: 1 }, ''); sync(); settle() }
    history.go(-n)
  }, still ? 0 : 360)
}

// —— 添加电脑页头部那段演示 ——
// 屏幕四个角在渲染图里的位置(scripts/pair-art 出图时算出来的,左上、右上、右下、左下,按图宽高归一)
const QUADS = {
  mon: [[0.39227, 0.0911], [0.88457, 0.11573], [0.87581, 0.73159], [0.39452, 0.65525]],
  phone: [[0.10521, 0.21616], [0.26536, 0.20284], [0.28773, 0.88439], [0.12968, 0.92184]],
}
// 演示里屏幕上那张二维码是真的:内容 "DSH TETHER",版本 1-H,和渲染图里立体的那张是同一个码
const DEMO_QR = [
  '111111100001101111111', '100000100101001000001', '101110100100101011101', '101110100001001011101', '101110101101001011101',
  '100000100110101000001', '111111101010101111111', '000000001111000000000', '001100111100111010000', '100100011001110101110',
  '100001100010111001111', '111110001000011111011', '011100101100000100110', '000000001011001101000', '111111101011111001110',
  '100000100110010111110', '101110100101011001011', '101110101000111110110', '101110101111110001100', '100000100001010100100',
  '111111100101111000110',
]
{
  let d = ''
  DEMO_QR.forEach((row, y) => { for (let x = 0; x < 21; x++) if (row[x] === '1') d += 'M' + x + ' ' + y + 'h1v1h-1z' })
  document.querySelectorAll('svg[data-qr]').forEach((el) => { el.innerHTML = '<path d="' + d + '" fill="#0f1115"/>' })
}
// 把一块矩形贴到任意四边形上:解一个透视变换,写成 matrix3d
function adj(m) { return [m[4]*m[8]-m[5]*m[7], m[2]*m[7]-m[1]*m[8], m[1]*m[5]-m[2]*m[4], m[5]*m[6]-m[3]*m[8], m[0]*m[8]-m[2]*m[6], m[2]*m[3]-m[0]*m[5], m[3]*m[7]-m[4]*m[6], m[1]*m[6]-m[0]*m[7], m[0]*m[4]-m[1]*m[3]] }
function mul(a, b) { const c = Array(9); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { let s = 0; for (let k = 0; k < 3; k++) s += a[3*i+k] * b[3*k+j]; c[3*i+j] = s } return c }
function basis(p) {
  const m = [p[0][0], p[1][0], p[2][0], p[0][1], p[1][1], p[2][1], 1, 1, 1], a = adj(m)
  const v = [a[0]*p[3][0] + a[1]*p[3][1] + a[2], a[3]*p[3][0] + a[4]*p[3][1] + a[5], a[6]*p[3][0] + a[7]*p[3][1] + a[8]]
  return mul(m, [v[0],0,0, 0,v[1],0, 0,0,v[2]])
}
function fit(el, quad, W, H) {
  const w = el.offsetWidth, h = el.offsetHeight
  let m = mul(basis(quad.map(([x, y]) => [x * W, y * H])), adj(basis([[0, 0], [w, 0], [w, h], [0, h]])))
  m = m.map((x) => x / m[8])
  el.style.transform = 'matrix3d(' + [m[0], m[3], 0, m[6], m[1], m[4], 0, m[7], 0, 0, 1, 0, m[2], m[5], 0, m[8]].join(',') + ')'
}
const scene = $('pair-scene')
function layoutScene() { const W = scene.offsetWidth, H = scene.offsetHeight; if (!W) return; fit($('scr-mon'), QUADS.mon, W, H); fit($('scr-phone'), QUADS.phone, W, H) }
new ResizeObserver(layoutScene).observe(scene)
layoutScene()
// 时间线:0 待机 → 1 光标移到「连接手机」→ 2 点下去 → 3 弹出二维码 → 4 手机上点「二维码」→ 5 扫 → 6 连上
const STEPS = [1200, 950, 450, 1500, 500, 2400, 2800]
let storyTimer = null
function story(on) {
  const hero = $('pair-hero')
  clearTimeout(storyTimer)
  storyTimer = null
  if (!on) { hero.dataset.step = 0; return }
  if (still) { hero.dataset.step = 5; return }
  let s = 0
  ;(function next() { hero.dataset.step = s; storyTimer = setTimeout(() => { s = (s + 1) % STEPS.length; next() }, STEPS[s]) })()
}

// —— 待审批通知 ——
// 审批在 dsh 界面里点(它就是 dsh 自己的界面)。通知只负责把「agent 卡住了」送到锁屏——
// 人不看手机就不知道,这是移动端不可替代的部分。
let notifyAllowed = false
async function ensureNotifyPermission() {
  if (notification === undefined) return
  // 走 Rust 侧插件的原生请求:JS 的 Notification.requestPermission 在 Android WebView 里永远返回 granted,
  // 但系统权限其实没给——通知会被系统静默丢掉。首次进入时这行会弹出系统半屏授权框(Android 13+)
  notifyAllowed = await invoke('notify_permission_state').catch(() => false)
  if (!notifyAllowed) notifyAllowed = await invoke('notify_request_permission').catch(() => false)
  renderNotify()
}
function notifyApproval({ toolName, reason }) {
  if (!notifyAllowed) return
  notification.sendNotification({
    title: t('notify.title', { tool: toolName || t('notify.someAction') }),
    body: reason || t('notify.body'),
  })
}
// 设置里那一行。开着:只是告诉人开着,点了没有下一步;没开:整行是一条去开启的路
function renderNotify() {
  $('notify-group').classList.toggle('hidden', notification === undefined)
  $('notify-sub').textContent = t(notifyAllowed ? 'notify.onHint' : 'notify.offHint')
  $('notify-val').textContent = t(notifyAllowed ? 'notify.on' : 'common.turnOn')
  $('notify-chev').classList.toggle('hidden', notifyAllowed)
  $('notify-row').classList.toggle('row-static', notifyAllowed)
}
/** 人可能刚从系统设置里改完回来:重看一眼 */
async function refreshNotify() {
  if (notification === undefined) return
  notifyAllowed = await invoke('notify_permission_state').catch(() => false)
  renderNotify()
}
// 去开启:系统还肯弹授权框就弹;不肯了(之前点过拒绝)就带去系统里本应用的通知设置
async function notifyGo() {
  if (notifyAllowed) return
  notifyAllowed = await invoke('notify_request_permission').catch(() => false)
  renderNotify()
  if (!notifyAllowed) invoke('open_settings', { page: 'notifications' }).catch(() => {})
}

// —— 后台保活 ——
/**
 * 退后台时挂一条保活前台服务:系统才把进程当前台进程,不进 Doze、不被缓存冻结,iroh 连接才活得下来。
 * 通知是低优先级静默的,只是系统要求前台服务必须有这么一条。本机 DSH 有自己的常驻服务,不走这条。
 */
function startKeepAlive() {
  invoke('keep_alive_start', {
    title: t('keepAlive.title', { name: nameOf(link.id) }),
    text: t('keepAlive.text'),
    wakeLock: prefs.get(WAKE_LOCK_KEY) === '1',
  }).catch(() => {})
}
function stopKeepAlive() { invoke('keep_alive_stop').catch(() => {}) }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    if (link.status === 'opening' || link.status === 'live') startKeepAlive()
    // 相机不在后台开着。正在等相机的那一下不撤:系统弹相机授权框的时候页面也会变成不可见(安卓上实测如此),
    // 这时撤掉的话,人点完「不允许」回到页面,页面又去要一次,授权框跟着再弹一次
    if (scan.state === 'on') stopScan()
    return
  }
  // 扫码页还在最上面:相机接着开。刚从系统设置回来的话,权限可能已经给了,再试一次
  if (topLayer() === 'scan' && (scan.state === 'off' || backFromSettings())) startScan()
  // 回前台:保活服务收掉,重试标记重置;连接还活着就接着用
  stopKeepAlive()
  bgRetried = false
  refreshNotify()
  // 人正停在会话页上、那一边却已经不在了:接着连 / 接着起。停在别的页上不替他做主
  if (topLayer() !== 'session') return
  if (sessionKind === 'local') {
    if (local.status !== 'opening' && local.status !== 'live') return
    invoke('local_status').then((st) => { if (!st.running) startLocal() }).catch(() => {})
  } else if ((link.status === 'lost' || link.status === 'failed') && hostOf(link.id)) connectTo(link.id)
})

// —— 设置:更新 ——
// status:
//   idle 没在查 → checking 正在查 → latest 已是最新(在按钮上亮两秒多,回到 idle)/ found 有新版本 / checkfail 没查成
//   found →(点「更新」)→ loading 下载中(done / total,字节)→ ready 下好了,交给系统安装器 / loadfail 没下成
//   needperm 系统还不许本应用装包:人已经被带去那页设置,回来再点一次「安装」
// 安卓走 App 内更新(插件 Kotlin 侧查版本、下载、校验、装包);别的平台是未签名包要人自己重签,「更新」只是打开下载页
let upd = { status: 'idle', cur: '', latest: '', done: 0, total: 0, error: '', apk: null }
let updTimer = null
function renderUpd() {
  const st = upd.status, mb = (x) => (x / 1048576).toFixed(1)
  // 名字下面那行:平时是现在的版本号;有新版本之后换成更新走到哪了。这一行要短,旁边还要放得下按钮
  $('upd-line').textContent = {
    found: t('update.available', { version: upd.latest }), loadfail: t('update.available', { version: upd.latest }),
    loading: upd.total ? t('update.progress', { done: mb(upd.done), total: mb(upd.total) }) : t('update.available', { version: upd.latest }),
    ready: t('update.ready', { version: upd.latest }), needperm: t('update.ready', { version: upd.latest }),
  }[st] || t('update.version', { version: upd.cur })
  // 右边那颗按钮:每一步只有一件可做的事。查的过程和「已是最新」这个结果也写在它上面,和「复制 → 已复制」是一个路数
  const go = $('upd-go')
  go.textContent = t({ checking: 'update.checking', latest: 'update.latest', found: isAndroid ? 'update.go' : 'update.download', loading: 'common.cancel', ready: 'update.install', needperm: 'update.install', checkfail: 'status.retry', loadfail: 'status.retry' }[st] || 'update.check')
  go.classList.toggle('pill-primary', st === 'found' || st === 'ready' || st === 'needperm')
  go.disabled = st === 'checking'
  // 另起的那一行:下载进度 / 没成的原因 / 还差一步权限
  const bar = $('upd-bar'), pct = upd.total ? Math.round(upd.done / upd.total * 100) : 0
  bar.classList.toggle('hidden', st !== 'loading')
  bar.firstChild.style.width = pct + '%'
  bar.setAttribute('aria-valuenow', pct)
  const note = $('upd-note'), text = { needperm: t('update.needsPermission'), checkfail: t('update.failed', { error: upd.error }), loadfail: t('update.downloadFailed', { error: upd.error }) }[st] || (upd.error && st === 'ready' ? upd.error : '')
  note.textContent = text
  note.classList.toggle('hidden', !text)
  note.classList.toggle('error', st !== 'needperm')
}
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || '').trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}
/** a 是否比 b 新;解析不了就按不新处理 */
function isNewer(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b)
  if (!pa || !pb) return false
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i]
  return false
}
// 外链一律走 opener 插件由系统浏览器打开:WebView 就地导航会把 App 界面顶掉且退不回来
function openExternal(url) { return invoke('plugin:opener|open_url', { url }) }
async function updCheck() {
  clearTimeout(updTimer)
  upd.status = 'checking'; upd.error = ''
  renderUpd()
  try {
    if (isAndroid) upd.latest = (await invoke('update_check')).latest
    else {
      const res = await fetch(LATEST_RELEASE_API)
      if (!res.ok) throw new Error('HTTP ' + res.status)
      upd.latest = String((await res.json()).tag_name || '').replace(/^v/, '')
    }
    upd.status = isNewer(upd.latest, upd.cur) ? 'found' : 'latest'
    if (upd.status === 'latest') updTimer = setTimeout(() => { upd.status = 'idle'; renderUpd() }, 2400)
  } catch (e) {
    upd.status = 'checkfail'; upd.error = String(e)
  }
  renderUpd()
}
async function updLoad() {
  upd.status = 'loading'; upd.done = 0; upd.total = 0; upd.error = ''
  renderUpd()
  // 进度靠轮询插件里的计数
  const timer = setInterval(async () => {
    try {
      const p = await invoke('update_progress')
      if (upd.status === 'loading' && p.total > 0) { upd.done = p.downloaded; upd.total = p.total; renderUpd() }
    } catch {}
  }, 300)
  try {
    upd.apk = await invoke('update_download', { version: upd.latest })
    upd.status = 'ready'
    clearInterval(timer)
    renderUpd()
    await updInstall()
  } catch (e) {
    clearInterval(timer)
    // "cancelled" 是人自己点的取消:回到「发现新版本」,不是下载失败
    if (String(e).includes('cancelled')) upd.status = 'found'
    else { upd.status = 'loadfail'; upd.error = String(e) }
    renderUpd()
  }
}
/** 交给系统安装器;没允许「安装未知应用」时插件已经打开了那页设置,回来再点一次 */
async function updInstall() {
  upd.error = ''
  try {
    upd.status = (await invoke('update_install', { path: upd.apk })) === 'needs-permission' ? 'needperm' : 'ready'
  } catch (e) {
    upd.status = 'ready'; upd.error = t('update.installFailed', { error: String(e) })
  }
  renderUpd()
}
function updGo() {
  const st = upd.status
  if (st === 'found' || st === 'loadfail') {
    if (isAndroid) updLoad()
    else openExternal(RELEASES_URL).catch((e) => { upd.error = String(e); upd.status = 'checkfail'; renderUpd() })
  } else if (st === 'loading') invoke('update_cancel').catch(() => {})
  else if (st === 'ready' || st === 'needperm') updInstall()
  else if (st !== 'checking') updCheck()
}

// —— 和 dsh 界面(iframe,跨源)之间的消息 ——
// 插件在 dsh 侧栏底部挂的那颗按钮在 iframe 里,只能经 postMessage 过来;只认 dsh 界面那个源。
// 0.1.28 / 0.1.29 的插件在 dsh 界面里另画了一份主机面板,数据经下面的 invoke 桥走 Rust;这两版已经发出去了,
// 桥和事件转发留着,不然连着这两版插件时面板会一直等到超时。
let lastRemoteState = { status: 'disconnected', detail: '' }
/** iframe 里的下载桥(src-tauri/download-bridge.js)截下的文件:Blob 读成 base64 交给 Rust 存进系统「下载」,结果按 id 原路回给 iframe */
function saveDownload({ id, name, blob }) {
  const reply = (ok, value) => forwardToFrame({ type: 'dsh-tether:save-download-result', id, ok, ...(ok ? { value } : { error: value }) })
  if (!(blob instanceof Blob)) { reply(false, 'no data'); return }
  const reader = new FileReader()
  reader.onerror = () => reply(false, String(reader.error))
  reader.onload = () => {
    const url = String(reader.result)
    const data = url.slice(url.indexOf(',') + 1)
    invoke('save_download', { name: String(name || 'download'), mime: blob.type || '', data }).then(
      (saved) => reply(true, { name: saved }),
      (error) => reply(false, String(error)),
    )
  }
  reader.readAsDataURL(blob)
}
window.addEventListener('message', (e) => {
  if (webUiOrigin === null || e.origin !== webUiOrigin) return
  const d = e.data
  if (d?.type === 'dsh-tether:invoke') {
    const from = e.source, origin = webUiOrigin
    invoke(d.cmd, d.args ?? {}).then(
      (value) => from?.postMessage({ type: 'dsh-tether:invoke-result', id: d.id, ok: true, value }, origin),
      (error) => from?.postMessage({ type: 'dsh-tether:invoke-result', id: d.id, ok: false, error: String(error) }, origin),
    )
  } else if (d?.type === 'dsh-tether:save-download') saveDownload(d)
  // 面板刚挂上,把当前连接状态补给它(它可能错过了前面的 remote:state)
  else if (d?.type === 'dsh-tether:panel-ready') forwardToFrame({ type: 'dsh-tether:event', name: 'remote:state', payload: lastRemoteState })
  else if (d?.type === 'dsh-tether:local-start') startLocal()
  else if (d?.type === 'dsh-tether:local-stop') stopLocal()
  else if (d?.type === 'dsh-tether:open-url') invoke('plugin:opener|open_url', { url: d.url }).catch(() => {})
  // 旧插件画在 dsh 侧栏里的「我的电脑」:回到电脑列表,就是退出会话页
  else if (d?.type === 'dsh-tether:open-hosts') { if (topLayer() === 'session') back() }
})

// —— 各处的点按 ——
$('pc-add').addEventListener('click', () => openLayer('add'))
$('pc-empty-add').addEventListener('click', () => openLayer('add'))
$('pc-more').addEventListener('click', () => sheet(nameOf(link.id), ['rename', 'delete'], link.id))
$('pc-go').addEventListener('click', heroGo)
$('pc-off').addEventListener('click', disconnect)
$('pc-list').addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]'), card = e.target.closest('.pc')
  if (!card) return
  if (act && act.dataset.act === 'more') sheet(nameOf(card.dataset.id), ['rename', 'delete'], card.dataset.id)
  else connectTo(card.dataset.id)   // 整张卡都能点,不只是那颗「连接」
})
$('conn-actions').addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act
  if (act === 'cancel-link') { disconnect(); back() }
  else if (act === 'retry-link') connectTo(link.id)
  else if (act === 'back') back()
  else if (act === 'cancel-local') cancelLocal()
  else if (act === 'start-local') startLocal()
})
$('s-more').addEventListener('click', sessionMenu)
$('menu-rows').addEventListener('click', (e) => { const act = e.target.closest('[data-act]')?.dataset.act; if (act) menuAct(act) })
$('rename-input').addEventListener('input', renameCheck)
$('rename-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) doRename() })
$('rename-go').addEventListener('click', doRename)
$('delete-go').addEventListener('click', doDelete)
$('lc-remove').addEventListener('click', openLocalRemove)
$('lc-office-go').addEventListener('click', officeGo)
$('lr-go').addEventListener('click', doLocalRemove)
$('opt-qr').addEventListener('click', () => openLayer('scan'))
$('scan-grant').addEventListener('click', scanGrant)
$('scan-code').addEventListener('click', openPaste)
$('opt-code').addEventListener('click', openPaste)
$('paste-input').addEventListener('input', () => { $('paste-error').classList.add('hidden'); renderPaste() })
$('paste-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) pasteGo() })
$('paste-go').addEventListener('click', pasteGo)
$('pair-go').addEventListener('click', pairGo)
$('lc-go').addEventListener('click', localGo)
$('lc-more').addEventListener('click', () => (local.status === 'unpack' || local.status === 'boot' ? cancelLocal() : stopLocal()))
$('lc-copy').addEventListener('click', () => copyText($('lc-dir').textContent, $('lc-copy')))
$('upd-go').addEventListener('click', updGo)
// 点这一行哪里都算拨开关。点在开关自己身上时浏览器已经拨过了,不再替它拨一次
$('wake-row').addEventListener('click', (e) => { if (!e.target.closest('label')) $('wakelock-toggle').click() })
$('wakelock-toggle').addEventListener('change', (e) => prefs.set(WAKE_LOCK_KEY, e.target.checked ? '1' : '0'))
$('battery-row').addEventListener('click', () => invoke('open_settings', { page: 'battery' }).catch(() => {}))
$('notify-row').addEventListener('click', notifyGo)
const LINKS = { home: PROJECT_URL, releases: RELEASES_URL, issues: ISSUES_URL }
document.querySelectorAll('[data-open]').forEach((row) => row.addEventListener('click', () => openExternal(LINKS[row.dataset.open]).catch(() => {})))
// 「已连接 · 直连 · 12 分钟」「运行中 · 3 分钟」里的时长,还有本机页那几个数:隔一会儿刷一下
setInterval(() => {
  if (document.visibilityState !== 'visible') return
  if (link.status === 'live') renderLink()
  if (local.status === 'live') renderLocal()
  if (tabIds[tab] === 'tab-2' && layers.length === 0) refreshLocalInfo()
}, 5000)

// —— 新界面介绍 ——
// 只给从旧版升上来的人放一遍:旧首页原样摆出来 → 缩成一整页 → 裂成几块、各飞到一列 → 每块长成新的一页
// (这四步自己往下走)→ 真的界面,一张说明卡带着一页页看(这几步等人点「下一步」)。任何时候都能跳过。
// 走到哪了记在 #intro 的 data-step 上,画面全靠样式里对应的规则过渡(和添加页头部那段演示一个做法);
// 东西摆在哪是按屏幕现算的,写进样式变量里。
const INTRO_AUTO = { old: ['out', 900], out: ['split', 1000], split: ['pages', 720] }
const TAB_ICON = { 'tab-1': 'monitor', 'tab-2': 'phone', 'tab-3': 'gear' }
const TAB_NAME = { 'tab-1': 'nav.pc', 'tab-2': 'nav.local', 'tab-3': 'nav.settings' }
// 旧首页裂开之后,每一段背后那块底比这一段上、下各宽出多少:「本机」那段整个就是一张卡片,上下都要让;
// 「我的电脑」那段顶上本来就有标题的留白,只让底下;最后一段上下都有留白,不用让
const SLICE_PAD = { 'tab-1': [0, 16], 'tab-2': [16, 16], 'tab-3': [0, 0] }
let introTimer = null
// 旧首页上跟着现状变的那几处:有哪些电脑、上次用的是哪台、带不带本机运行时、版本号、「熄屏时保持连接」开没开
function renderOld() {
  $('old-list').innerHTML = book.hosts.map((h) => `<li class="host-item${h.id === book.current ? ' is-current' : ''}">
      <button class="host-pick" tabindex="-1"><div class="tile"><svg class="ico"><use href="#i-monitor"/></svg></div>
        <div class="host-text"><div class="host-line"><span class="host-name">${esc(nameOf(h.id))}</span>${h.id === book.current ? `<span class="badge badge-on">${esc(t('old.lastUsed'))}</span>` : ''}</div><span class="host-meta host-id">${esc(shortId(h.id))}</span></div>
        <svg class="ico"><use href="#i-chev"/></svg></button>
      <div class="host-actions"><button class="btn btn-slim btn-slim-quiet" tabindex="-1">${esc(t('hosts.rename'))}</button><button class="btn btn-slim btn-slim-quiet btn-danger" tabindex="-1">${esc(t('hosts.delete'))}</button></div>
    </li>`).join('')
  $('old-count').textContent = book.hosts.length
  $('old-count').classList.toggle('hidden', !book.hosts.length)
  $('old-empty').classList.toggle('hidden', book.hosts.length > 0)
  $('old-version').textContent = 'DSH Tether v' + upd.cur
  document.querySelector('#old [data-to="tab-2"]').classList.toggle('hidden', !tabIds.includes('tab-2'))
  $('old-wake').checked = $('wakelock-toggle').checked
}
// 一张小屏:把标签页那一整层拓一份,切到第 k 页。拓出来的东西不留 id,免得和真的那一份撞
function introMini(k) {
  const mini = document.createElement('div')
  mini.className = 'mini'
  mini.style.setProperty('--k', k)
  const copy = $('root').cloneNode(true)
  copy.classList.remove('under')
  copy.querySelectorAll(':scope > .view').forEach((v) => { v.classList.toggle('hidden', v.id !== tabIds[k]); v.classList.remove('tab-in-l', 'tab-in-r') })
  copy.querySelector('.navigation').style.setProperty('--i', k)
  copy.querySelectorAll('.navigation .list').forEach((x, j) => x.classList.toggle('active', j === k))
  copy.removeAttribute('id')
  copy.querySelectorAll('[id]').forEach((x) => x.removeAttribute('id'))
  mini.append(copy)
  return mini
}
// 算位置:旧首页缩到多大、摆在哪;几张小屏排成一行各在哪;旧首页的每一段要飞多远、缩多少才正好落在它那一列
function introLayout() {
  const box = $('intro'), old = $('old'), cs = getComputedStyle(box)
  const W = box.clientWidth, H = box.clientHeight, n = tabIds.length
  const top = (parseFloat(cs.paddingTop) || 0) + 20
  const room = H - (parseFloat(cs.paddingBottom) || 0) - 16 - $('intro-panel').offsetHeight - 20 - top   // 说明卡上面那一块能用的高度
  const parts = [...old.children].filter((x) => !x.classList.contains('hidden'))
  const tail = parts[parts.length - 1], full = tail.offsetTop + tail.offsetHeight   // 旧首页整页有多高
  const s0 = Math.min(.62, (room - 16) / full, (W - 96) / W)   // 上下各再让出 8,不贴着说明卡
  const tx = (W - W * s0) / 2, ty = top + (room - full * s0) / 2
  box.style.setProperty('--s0', s0); box.style.setProperty('--tx', tx + 'px'); box.style.setProperty('--ty', ty + 'px')
  const gap = 12, labelH = 32
  const s = Math.min((W - 40 - gap * (n - 1)) / n / W, (room - labelH) / H)
  const mw = W * s, mh = H * s, x0 = (W - (n * mw + (n - 1) * gap)) / 2, y0 = top + (room - mh - labelH) / 2
  const minis = [...document.querySelectorAll('#intro-minis .mini')], labels = [...document.querySelectorAll('#intro-minis .mini-label')]
  tabIds.forEach((id, k) => {
    const x = x0 + k * (mw + gap), slice = old.querySelector(`[data-to="${id}"]`)
    for (const el of [minis[k], labels[k]]) { el.style.setProperty('--x', x + 'px'); el.style.setProperty('--y', y0 + 'px') }
    const [pt, pb] = SLICE_PAD[id]
    slice.style.setProperty('--pt', pt + 'px'); slice.style.setProperty('--pb', pb + 'px')
    minis[k].style.setProperty('--s', s); minis[k].style.setProperty('--h0', slice.offsetHeight + pt + pb + 'px')
    labels[k].style.setProperty('--mw', mw + 'px'); labels[k].style.setProperty('--mh', mh + 'px')
    // 这一段缩到 s 倍之后,那块底的左上角要落在 (x, y0):先换算成它在旧首页自己坐标里要挪多远
    slice.style.setProperty('--dx', (x - tx) / s0 - slice.offsetLeft + 'px'); slice.style.setProperty('--dy', (y0 - ty) / s0 - slice.offsetTop + pt * s / s0 + 'px'); slice.style.setProperty('--r', s / s0)
    // 放大那一步,第一页之外的几页钻进底部导航里它那一格:缩到 0.06 倍,中心对准那一格的中心
    const cell = list[k].getBoundingClientRect()
    minis[k].style.setProperty('--cx', cell.left + cell.width / 2 - W * .03 + 'px'); minis[k].style.setProperty('--cy', cell.top + cell.height / 2 - H * .03 + 'px')
  })
}
// 说明卡上的字:换的时候先淡一下
function introSay(title, body, now) {
  const text = $('intro-text'), put = () => { $('intro-title').textContent = title; $('intro-body').textContent = body; text.classList.remove('swap') }
  if ($('intro-title').textContent === title && $('intro-body').textContent === body) return
  if (now || still) { put(); return }
  text.classList.add('swap')
  setTimeout(put, 120)
}
// 说明里提到「⋯」的那一步:主卡和每张电脑卡上的 ⋯ 各闪一圈
function introRings(step) {
  const box = $('intro-rings')
  box.innerHTML = ''
  if (step !== 'tab-1' || !book.hosts.length) return
  // 说明卡停稳之后顶边在哪(它这会儿可能还在往上挪,不能量它现在的位置):导航上方 134,再减掉它自己的高度
  const intro = $('intro'), coverTop = intro.clientHeight - (parseFloat(getComputedStyle(intro).paddingBottom) || 0) - 134 - $('intro-panel').offsetHeight
  document.querySelectorAll('#pc-spot .hero-more, #pc-list .more').forEach((el) => {
    const r = el.getBoundingClientRect(), ring = document.createElement('i')
    if (r.bottom + 12 > coverTop) return   // 被说明卡盖住(或者紧挨着)的不画
    ring.className = 'intro-ring' + (el.closest('.spot') ? ' on-dark' : '')
    ring.style.cssText = `left:${r.left - 4}px;top:${r.top - 4}px;width:${r.width + 8}px;height:${r.height + 8}px`
    box.append(ring)
  })
}
function introStep(step) {
  clearTimeout(introTimer)
  const box = $('intro'), k = tabIds.indexOf(step), n = tabIds.length, last = k === n - 1
  const zoom = k >= 0 && !box.dataset.step.startsWith('tab-') && !box.classList.contains('landed')   // 这一步是从那排小屏放大进来的
  box.dataset.step = step
  if (k < 0) introSay(t('intro.title'), t(n === 2 ? 'intro.split2' : 'intro.split3'))
  else introSay(t(TAB_NAME[step]), t(step === 'tab-1' && !book.hosts.length ? 'intro.pcEmpty' : 'intro.' + step))
  $('intro-next').textContent = t(last ? 'intro.done' : 'intro.next')
  $('intro-skip').classList.toggle('hidden', last)
  $('intro-dots').innerHTML = Array.from({ length: n + 1 }, (_, j) => `<i${j === k + 1 ? ' class="on"' : ''}></i>`).join('')
  $('intro-rings').innerHTML = ''
  if (zoom) {
    // 等小屏铺满了,把它和台子撤掉,露出底下真的界面;再过一会儿把那几张小屏清掉
    introTimer = setTimeout(() => { box.classList.add('landed'); introRings(step); introTimer = setTimeout(() => { $('intro-minis').innerHTML = '' }, 260) }, still ? 0 : 760)
  } else if (k >= 0) {
    // 放大还没放完就又点了「下一步」:不等了,小屏和台子这就撤掉
    box.classList.add('landed')
    $('intro-minis').innerHTML = ''
    show(k)
    introTimer = setTimeout(() => introRings(step), still ? 0 : 260)
  } else {
    const auto = INTRO_AUTO[step]
    if (auto) introTimer = setTimeout(() => introStep(auto[0]), auto[1])
  }
}
// 「下一步」。那段演示还没放完就点了:不等它,直接放大进第一页
function introNext() {
  const k = tabIds.indexOf($('intro').dataset.step)
  if (k === tabIds.length - 1) introEnd(); else introStep(tabIds[k + 1])
}
// 看完了,或者点了「跳过」:记下放过了,整层淡掉,人留在「电脑」页
function introEnd() {
  clearTimeout(introTimer)
  const box = $('intro')
  prefs.set(INTRO_KEY, 'done')
  box.classList.add('leaving')
  show(0)
  setTimeout(() => { box.classList.add('hidden'); box.classList.remove('leaving', 'landed'); $('intro-minis').innerHTML = ''; $('intro-rings').innerHTML = '' }, still ? 0 : 240)
}
function startIntro() {
  clearTimeout(introTimer)
  const box = $('intro'), minis = $('intro-minis')
  // 底下真的界面先摆好:回到第一页、各页滚回顶上。小屏是照着它拓的,放大完要和它严丝合缝
  show(0)
  document.querySelectorAll('#root > .view').forEach((v) => { v.scrollTop = 0 })
  renderOld()
  minis.innerHTML = ''
  $('intro-rings').innerHTML = ''
  tabIds.forEach((id, k) => minis.append(introMini(k)))
  tabIds.forEach((id, k) => {
    const label = document.createElement('div')
    label.className = 'mini-label'
    label.style.setProperty('--k', k)
    label.innerHTML = `<svg class="ico"><use href="#i-${TAB_ICON[id]}"/></svg><span>${esc(t(TAB_NAME[id]))}</span>`
    minis.append(label)
  })
  box.dataset.step = 'old'
  box.classList.remove('hidden', 'leaving', 'landed')
  introSay(t('intro.title'), t(tabIds.length === 2 ? 'intro.split2' : 'intro.split3'), true)
  introLayout()
  // 系统开了「减少动态效果」:不放那段演示,直接从排好的那几张小屏开始
  introStep(still ? 'pages' : 'old')
}
addEventListener('resize', () => { if (!$('intro').classList.contains('hidden') && $('intro-minis').children.length) introLayout() })
$('intro-skip').addEventListener('click', introEnd)
$('intro-next').addEventListener('click', introNext)

// —— 启动 ——
async function boot() {
  // Rust 侧的报错也会显示在界面上,先把语言告诉它再做别的
  await invoke('set_lang', { tag: navigator.language || '' }).catch(() => {})
  await listen('remote:state', (e) => onRemoteState(e.payload))
  // 只记下地址,界面等紧跟着的那条 connected 到了再装(见 onRemoteState / onPairState)
  await listen('remote:proxy-ready', (e) => { remoteUrl = e.payload.url })
  await listen('remote:path', (e) => { link.path = e.payload.kind; renderLink() })
  await listen('remote:approval', (e) => notifyApproval(e.payload))
  await listen('local:state', (e) => onLocalState(e.payload))
  upd.cur = await invoke('app_version').catch(() => '')
  // 有没有「本机」这一页:这个构建带不带本地运行时。没有就连同导航项一起拿掉
  const st = await invoke('local_status').catch(() => ({ available: false, running: false, url: null }))
  local.available = st.available
  if (st.running) { local.status = 'live'; local.url = st.url; local.since = Date.now() }
  if (!local.available) { $('tab-2').remove(); nav.querySelector('[data-tab="tab-2"]').remove() }
  setupNav()
  $('bg-group').classList.toggle('hidden', !isAndroid)
  $('opt-qr').classList.toggle('hidden', !canScan)
  $('wakelock-toggle').checked = prefs.get(WAKE_LOCK_KEY) === '1'
  await refreshHosts().catch(() => {})
  renderLocal()
  renderUpd()
  renderNotify()
  show(0)
  document.documentElement.classList.add('instant')
  const lastMode = prefs.get(LAST_MODE_KEY)
  // 新界面介绍:没放过,而且这台手机上用过旧版(连过电脑、跑过本机 DSH,或者主机簿里有电脑)才放。
  // 新装的人没见过旧版,不放,并且现在就记下——不然他配上第一台电脑之后,下回打开会被当成升上来的
  const usedBefore = lastMode !== null || book.hosts.length > 0
  const tour = usedBefore && prefs.get(INTRO_KEY) === null
  if (!usedBefore) prefs.set(INTRO_KEY, 'done')
  // 放介绍的这一回不自动去连:人先认一认新界面,落在「电脑」页,想连自己点。
  // 平时:上次用的是哪边就直接回哪边的会话,不在标签页上停一下;一台电脑都没有就停在「电脑」页
  if (tour) { /* 等标签页露出来再开始,见下面 */ }
  else if (lastMode === 'local' && local.available) { show(tabIds.indexOf('tab-2')); if (local.status === 'live') openLocal(); else startLocal() }
  else if (book.hosts.length > 0) connectTo(link.id)
  $('root').classList.remove('booting')
  if (tour) startIntro()
  settle()
  // 通知权限放在最后问:系统那张授权框会盖住界面,先让界面摆好
  ensureNotifyPermission()
}
boot()
