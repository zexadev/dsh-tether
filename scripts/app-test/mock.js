// 假后端:顶替 window.__TAURI__,行为照 Rust 那层的约定走(事件的字段、原因码、cancelled 这些词都一样)。
// 页面自己的脚本之前注入;测试脚本经 window.__mock 调参数、看记录。
(function () {
  var q = new URLSearchParams(location.search)
  var ID = function (head, tail) { return head + '0'.repeat(64 - head.length - tail.length) + tail }
  var now = Math.floor(Date.now() / 1000)
  var zh = q.get('lang') !== 'en'
  var mock = window.__mock = {
    listeners: {}, calls: [], opened: [], settings: [],
    book: q.has('empty') ? { hosts: [], current: null } : {
      hosts: [
        { id: ID('1d5e2e97', '625a'), label: zh ? '家里的电脑' : 'Home PC', lastUsed: now - 30 },
        { id: ID('7b3c09af', 'e1d2'), label: zh ? '公司电脑' : 'Work PC', lastUsed: now - 3 * 86400 },
        { id: ID('c4a81f06', '93be'), label: '', lastUsed: 0 },
      ],
      current: ID('1d5e2e97', '625a'),
    },
    // 每台电脑连起来是什么结果:ms 多久出结果,path 走哪条路,fail 连不上的原因
    plan: {},
    defaultPlan: { ms: 300, path: 'direct' },
    local: { available: !q.has('nolocal'), running: false, fresh: false, fail: false, ms: 500 },
    office: { installed: false, fail: '' },
    notify: q.get('notify') !== 'off', notifyGrantable: true,
    update: { latest: q.get('latest') || '0.1.36', size: 82290231, fail: '', installResult: 'started', checkFail: '' },
    pair: { result: 'ok', ms: 400 },
    clipboard: '',
    camera: { granted: false, canAsk: true },
    frameUrl: location.origin + '/fake-dsh.html',
  }
  mock.plan[ID('7b3c09af', 'e1d2')] = { ms: 500, path: 'relay' }
  mock.plan[ID('c4a81f06', '93be')] = { ms: 600, fail: zh ? '连不上主机(插件未运行、ID 不对或网络不可达): timed out' : 'cannot reach the computer (plugin not running, wrong ID, or no route): timed out' }
  function emit(name, payload) { (mock.listeners[name] || []).forEach(function (cb) { cb({ payload: payload }) }) }
  mock.emit = emit
  var attempt = 0, connected = null, localTimer = null, localReject = null, download = null
  function state(status, detail, code, pairing) { emit('remote:state', { status: status, detail: detail || '', code: code || '', pairing: !!pairing }) }
  function up(id, pairing) {
    connected = id
    var host = mock.book.hosts.find(function (h) { return h.id === id })
    if (host) host.lastUsed = Math.floor(Date.now() / 1000)
    emit('remote:proxy-ready', { url: mock.frameUrl + '?host=' + id.slice(0, 8) })
    state('connected', '', '', pairing)
    var plan = mock.plan[id] || mock.defaultPlan
    setTimeout(function () { if (connected === id) emit('remote:path', { kind: plan.path || 'direct' }) }, 150)
  }
  /** 测试用:当前这条连接自己断了 */
  mock.drop = function () { if (connected) { connected = null; state('disconnected', zh ? '连接已断开' : 'Connection closed', 'closed') } }
  var commands = {
    set_lang: function () {},
    app_version: function () { return '0.1.35' },
    list_hosts: function () { return JSON.parse(JSON.stringify(mock.book)) },
    rename_host: function (a) { mock.book.hosts.find(function (h) { return h.id === a.id }).label = a.label.trim(); return commands.list_hosts() },
    forget_host: function (a) {
      if (connected === a.id || mock.book.current === a.id) { attempt++; connected = null; state('disconnected', '', 'user') }
      mock.book.hosts = mock.book.hosts.filter(function (h) { return h.id !== a.id })
      if (mock.book.current === a.id) mock.book.current = mock.book.hosts[0] ? mock.book.hosts[0].id : null
      return commands.list_hosts()
    },
    connect: function (a) {
      var id = a.id || mock.book.current
      if (!mock.book.hosts.some(function (h) { return h.id === id })) throw (zh ? '这台电脑不在已配对列表里' : 'that computer is not in the paired list')
      mock.book.current = id
      var mine = ++attempt
      connected = null
      state('connecting', zh ? '正在连接主机…' : 'Connecting to the computer…')
      var plan = mock.plan[id] || mock.defaultPlan
      setTimeout(function () {
        if (mine !== attempt) return
        if (plan.fail) state('disconnected', plan.fail, 'unreachable'); else up(id, false)
      }, plan.ms)
    },
    disconnect: function () { attempt++; connected = null; state('disconnected', '', 'user') },
    pair: function (a) {
      if (!/^\d{6}$/.test(a.code)) throw (zh ? '配对码应为 6 位数字' : 'the pairing code must be 6 digits')
      state('connecting', '', '', true)
      var result = mock.pair.result
      setTimeout(function () {
        if (result === 'ok') {
          mock.book.hosts = mock.book.hosts.filter(function (h) { return h.id !== a.peer }).concat([{ id: a.peer, label: a.label.trim(), lastUsed: 0 }])
          mock.book.current = a.peer
          attempt++
          up(a.peer, true)
        } else if (result === 'unreachable') state('disconnected', zh ? '连不上主机(插件未运行、ID 不对或网络不可达)' : 'cannot reach the computer', 'unreachable', true)
        else if (result === 'pair-refused') state('disconnected', zh ? '配对被主机拒绝(配对码错误或窗口已关闭)' : 'the computer refused the pairing', 'pair-refused', true)
        else state('disconnected', 'pairing failed', result, true)
      }, mock.pair.ms)
    },
    local_status: function () { return { available: mock.local.available, running: mock.local.running, url: mock.local.running ? mock.frameUrl + '?local' : null } },
    local_start: function () {
      if (mock.local.running) return mock.frameUrl + '?local'
      return new Promise(function (resolve, reject) {
        localReject = reject
        var finish = function () {
          emit('local:state', { status: 'starting', detail: '', progress: null })
          localTimer = setTimeout(function () {
            localReject = null
            if (mock.local.fail) { reject(zh ? '本机 DSH 90 秒内未就绪' : 'DSH did not become ready within 90 seconds'); return }
            mock.local.running = true; mock.local.started = Date.now()
            resolve(mock.frameUrl + '?local')
          }, mock.local.ms)
        }
        if (!mock.local.fresh) { finish(); return }
        var pct = 0
        emit('local:state', { status: 'extracting', detail: '', progress: null })
        localTimer = setInterval(function () {
          pct += 9
          if (pct >= 99) { clearInterval(localTimer); mock.local.fresh = false; finish(); return }
          emit('local:state', { status: 'extracting', detail: 'n', progress: pct })
        }, 120)
      })
    },
    local_stop: function () {
      clearTimeout(localTimer); clearInterval(localTimer)
      if (localReject) { var r = localReject; localReject = null; r('cancelled') }
      mock.local.running = false
    },
    local_info: function () {
      if (!mock.local.available) throw 'no local mode'
      return { dsh: '0.2.1-rc.2', node: '24.18.0', dir: '/data/user/0/cc.zexa.dshtether/dsh-home',
        memory: mock.local.running ? 195035136 : null, uptime: mock.local.running ? Math.floor((Date.now() - mock.local.started) / 1000) + (mock.local.uptimeBase || 0) : null }
    },
    // 占的空间:解压过(fresh 为假)才有运行时;store 里记着会话数据多大、删的时候带没带数据
    local_storage: function () {
      if (!mock.local.available) throw 'no local mode'
      return { runtime: mock.local.fresh ? 0 : 329252864, data: mock.local.dataBytes === undefined ? 4404019 : mock.local.dataBytes }
    },
    local_remove: function (a) {
      if (mock.local.removeFail) throw mock.local.removeFail
      clearTimeout(localTimer); clearInterval(localTimer)
      if (localReject) { var r = localReject; localReject = null; r('cancelled') }
      mock.local.running = false; mock.local.fresh = true; mock.office.installed = false
      if (a.withData) mock.local.dataBytes = 0
      mock.local.removed = (mock.local.removed || []).concat([!!a.withData])
    },
    // Office 引擎:运行时解压过才装得了;下载走 1 秒左右,可以叫停,可以让它失败(mock.office.fail)
    local_office: function () {
      if (!mock.local.available) throw 'no local mode'
      return { offered: !q.has('nooffice'), ready: !mock.local.fresh, installed: !!mock.office.installed && !mock.local.fresh, bytes: 48081773, unpacked: 152367411 }
    },
    local_office_install: function () {
      return new Promise(function (resolve, reject) {
        mock.office.done = 0; mock.office.total = 48081773
        var stop = function (why) { clearInterval(mock.office.timer); mock.office.cancel = null; reject(why) }
        mock.office.cancel = function () { stop('cancelled') }
        mock.office.timer = setInterval(function () {
          mock.office.done = Math.min(mock.office.total, mock.office.done + 8000000)
          if (mock.office.fail && mock.office.done > 20000000) { stop(mock.office.fail); return }
          if (mock.office.done < mock.office.total) return
          clearInterval(mock.office.timer); mock.office.cancel = null
          // 下满之后还有一小段拆包
          setTimeout(function () { mock.office.installed = true; resolve() }, 1200)
        }, 150)
      })
    },
    local_office_progress: function () { return { downloaded: mock.office.done || 0, total: mock.office.total || 0 } },
    local_office_cancel: function () { if (mock.office.cancel) mock.office.cancel() },
    local_office_remove: function () { mock.office.installed = false },
    device_info: function () { return { name: 'Redmi K70', release: '16', sdk: 36, memTotal: 11704000000, memAvail: 4750000000 } },
    clipboard_text: function () { return mock.clipboard },
    // 相机权限:安卓才有这条;别的平台(?nocamperm)报错
    camera_permission: function () { if (q.has('nocamperm')) throw 'Android-only'; return { granted: mock.camera.granted, canAsk: mock.camera.canAsk } },
    open_settings: function (a) { mock.settings.push(a.page) },
    notify_permission_state: function () { return mock.notify },
    notify_request_permission: function () { if (mock.notifyGrantable) mock.notify = true; return mock.notify },
    keep_alive_start: function () {}, keep_alive_stop: function () {},
    update_check: function () { if (mock.update.checkFail) throw mock.update.checkFail; return { current: '0.1.35', latest: mock.update.latest, available: true } },
    update_download: function (a) {
      return new Promise(function (resolve, reject) {
        download = { done: 0, total: mock.update.size, reject: reject }
        var timer = setInterval(function () {
          if (!download) { clearInterval(timer); return }
          download.done = Math.min(download.total, download.done + download.total / 12)
          if (mock.update.fail && download.done > download.total / 3) { clearInterval(timer); download = null; reject(mock.update.fail); return }
          if (download.done >= download.total) { clearInterval(timer); download = null; resolve('/cache/updates/dsh-tether-' + a.version + '-arm64.apk') }
        }, 150)
      })
    },
    update_progress: function () { return download ? { downloaded: Math.round(download.done), total: download.total } : { downloaded: 0, total: 0 } },
    update_cancel: function () { if (download) { var r = download.reject; download = null; r('cancelled') } },
    update_install: function () { return mock.update.installResult },
    save_download: function (a) { return a.name },
    'plugin:opener|open_url': function (a) { mock.opened.push(a.url) },
  }
  window.__TAURI__ = {
    core: {
      invoke: function (cmd, args) {
        mock.calls.push(cmd)
        return new Promise(function (resolve, reject) {
          if (!commands[cmd]) { reject('unknown command ' + cmd); return }
          try { resolve(commands[cmd](args || {})) } catch (e) { reject(e) }
        })
      },
    },
    event: { listen: function (name, cb) { (mock.listeners[name] = mock.listeners[name] || []).push(cb); return Promise.resolve(function () {}) } },
    notification: q.has('nonotify') ? undefined : { sendNotification: function (n) { (mock.sent = mock.sent || []).push(n) } },
    // 安卓的返回键:页面登记一个处理函数,测试里用 __mock.backKey() 按一下
    app: { onBackButtonPress: function (handler) { mock.backKey = function () { handler({ canGoBack: false }) }; return Promise.resolve({ unregister: function () {} }) } },
  }
  commands.leave_app = function () { mock.left = (mock.left || 0) + 1 }
  // 新界面介绍:测别的东西时当它已经放过了;要看它本身就带 ?intro(这时不动本机存的那些,由测试自己摆)
  if (!q.has('intro')) { try { localStorage.setItem('dsh-tether:intro-tabs', 'done') } catch (e) {} }
  // 拿不到相机接口的环境(非安全上下文、很老的 WebView)
  if (q.has('nomedia')) Object.defineProperty(navigator, 'mediaDevices', { get: function () { return undefined } })
  // 语言:页面按 navigator.language 取
  Object.defineProperty(navigator, 'language', { get: function () { return zh ? 'zh-CN' : 'en-US' } })
})()
