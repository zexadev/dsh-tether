// 界面语言跟随手机系统语言:WebView 的 navigator.language 就是系统语言,不额外做开关——
// 多一个开关就多一处与系统不一致的状态,而手机上换语言本来就是去系统设置里换。
// 只分中英两种,dsh 自己的界面也只有这两种。
// index.html 里带 data-i18n* 的节点在 applyStatic() 里填,文案只存在这一处,不在 HTML 里留一份。
// 英文不是照着中文逐句翻的:主卡、应用卡、列表卡上放字的地方只有一百来像素(360 宽的手机),
// 这些位置的英文挑了短的说法(Check、New version 0.1.36、3 days ago),放得下比说得全要紧。
const zh = {
  'nav.pc': '电脑', 'nav.local': '本机', 'nav.settings': '设置',
  'common.cancel': '取消', 'common.more': '更多', 'common.copy': '复制', 'common.copied': '已复制', 'common.turnOn': '去开启',
  'path.direct': '直连', 'path.relay': '中转',
  'time.min': '{n} 分钟', 'time.under1': '不到 1 分钟', 'time.justNow': '刚刚', 'time.daysAgo': '{n} 天前', 'time.weeksAgo': '{n} 周前',
  'hosts.addShort': '添加', 'hosts.add': '添加电脑', 'hosts.empty': '还没有添加电脑', 'hosts.current': '当前连接', 'hosts.others': '其他电脑',
  'hosts.lastUsed': '上次使用 {when}', 'hosts.connect': '连接',
  'hosts.rename': '改名', 'hosts.delete': '删除', 'hosts.namePlaceholder': '给这台电脑起个名字', 'hosts.save': '保存',
  'hosts.deleteWarning': '删除后需要重新配对才能连回来', 'hosts.confirmDelete': '确认删除',
  'status.connecting': '正在连接…', 'status.connectingShort': '连接中…', 'status.connected': '已连接 · {path}', 'status.failed': '连不上',
  'status.lost': '连接已断开', 'status.lostShort': '已断开', 'status.disconnected': '未连接',
  'status.reconnect': '重新连接', 'status.retry': '重试', 'status.switch': '换一台电脑',
  'session.open': '进入会话', 'session.opening': '正在打开会话…', 'session.reload': '刷新', 'session.disconnect': '断开', 'session.back': '返回',
  'local.name': '本机 DSH', 'local.tagline': '不连电脑，DSH 跑在这台手机上',
  'local.idle': '未运行', 'local.unpacking': '首次启动，正在解压', 'local.starting': '正在启动…', 'local.startingShort': '启动中…', 'local.running': '运行中', 'local.failed': '启动失败',
  'local.start': '启动', 'local.stop': '停止',
  'local.memory': '占用内存', 'local.uptime': '已运行', 'local.dir': '运行目录', 'local.device': '这台手机', 'local.memOther': '其他 {size}', 'local.memTotal': '共 {size}',
  'local.storage': '占用空间', 'local.storageNone': '还没有占用', 'local.storeRuntime': '运行时 {size}', 'local.storeData': '会话数据 {size}',
  'local.remove': '删除', 'local.removing': '正在删除…', 'local.removeTitle': '删除本机 DSH', 'local.removeData': '同时删除会话数据',
  'local.office': 'Office 文档转换', 'local.officeNone': '未安装 · {size}', 'local.officeGet': '下载', 'local.officeLoading': '正在下载 · {pct}%', 'local.officeInstalling': '正在安装…', 'local.officeDone': '已安装 · {size}', 'local.officeFailed': '没装上：{why}',
  'update.version': '版本 {version}', 'update.check': '检查更新', 'update.checking': '检查中…', 'update.latest': '已是最新', 'update.available': '发现新版本 {version}',
  'update.go': '更新', 'update.progress': '已下载 {done} / {total} MB', 'update.ready': '{version} 已下载', 'update.install': '安装',
  'update.needsPermission': '需要先允许「安装未知应用」', 'update.failed': '检查失败：{error}', 'update.downloadFailed': '下载失败：{error}',
  'settings.title': '后台连接', 'settings.wakeLock': '熄屏时保持连接', 'settings.wakeLockHint': '熄屏很久也不断线，更耗电',
  'settings.battery': '电池优化', 'settings.batteryHint': '仍断线时设为「无限制」', 'settings.open': '去设置',
  'notify.group': '通知', 'notify.approval': '审批提醒', 'notify.onHint': 'DSH 等你批准时发通知', 'notify.offHint': '未开启，等你批准时不会提醒', 'notify.on': '已开启',
  'about.title': '关于', 'about.changelog': '更新日志', 'about.feedback': '反馈问题', 'about.built': '基于 DeepSeek Harness、iroh 与 Tauri 构建', 'about.thanks': '感谢这些开源项目',
  'pair.title': '添加电脑', 'pair.qr': '二维码', 'pair.code': '配对码',
  'pair.peerPlaceholder': '粘贴电脑上那一整行', 'pair.paste': '粘贴', 'pair.incomplete': '配对码不完整：要电脑上显示的那一整行',
  'pair.label': '电脑名称', 'pair.labelPlaceholder': '例如：家里的电脑', 'pair.name': '本机名称', 'pair.nameDefault': '我的手机',
  'pair.submit': '配对并连接', 'pair.pairing': '正在配对…', 'pair.rescan': '重新扫码', 'pair.repaste': '重新粘贴',
  'scan.title': '扫描二维码', 'scan.useCode': '改用配对码', 'scan.noPermission': '没有相机权限', 'scan.unavailable': '相机打不开',
  'scan.notPairing': '这不是配对二维码', 'scan.stale': '这个码已经不能用了',
  // 新界面介绍
  'intro.title': '界面换新了', 'intro.split3': '原来的一长页，现在分成三页。', 'intro.split2': '原来的一长页，现在分成两页。',
  'intro.tab-1': '上次用的那台在最上面，其他的排在下面。改名、删除在 ⋯ 里。', 'intro.pcEmpty': '添加过的电脑都排在这一页。',
  'intro.tab-2': '不用电脑，直接在这台手机上运行 DSH。', 'intro.tab-3': '熄屏保持连接、通知和检查更新都在这里。',
  'intro.skip': '跳过', 'intro.next': '下一步', 'intro.done': '开始使用',
  // 旧首页上的字(只有新界面介绍里那张旧首页用):照抄改版前 app/ui/i18n.js 里的说法,一个字不改
  'old.back': '返回', 'old.tagline': '在手机上使用电脑里的 DeepSeek Harness', 'old.localTitle': '本机运行 DSH', 'old.localIdle': '未启动',
  'old.localHint': '没有电脑也能用：DeepSeek Harness 直接跑在这台手机上，会话和设置只存在手机里。', 'old.localStart': '在本机运行',
  'old.hostsTitle': '我的电脑', 'old.lastUsed': '上次使用', 'old.empty': '还没有配对过的电脑',
  'old.emptyHint': '在电脑上打开 DSH，点侧栏的「连接手机」拿到配对串，再点下面的「添加电脑」。',
  'old.wakeLock': '熄屏时保持连接',
  'old.wakeLockHint': '打开后，连着电脑时退到后台会让手机 CPU 保持运行，熄屏很久也不断线。会更耗电，不需要时建议关掉。下次退到后台时生效。',
  'old.batteryHint': '若退到后台后连接仍会断开（部分安卓系统会强杀后台应用），请在系统设置的电池/省电策略里把本应用设为「不限制」，以保持后台连接。',
  'old.about': '关于与致谢',
  'pair.fail.bad': '配对码不正确', 'pair.fail.expired': '配对码已失效', 'pair.fail.toomany': '试错次数太多，配对码已作废',
  'pair.fail.unreachable': '连不上电脑：插件未运行、ID 不对或网络不可达',
  // 系统通知、保活通知上的字(不在界面里)
  'notify.title': '等待你批准：{tool}', 'notify.someAction': '一个操作', 'notify.body': '打开 DSH Tether 查看并批准',
  'keepAlive.title': '已连接 · {name}', 'keepAlive.text': '正在后台保持与这台电脑的连接',
  // 界面上别处用到的零碎
  'time.hours': '{h} 小时 {m} 分钟', 'time.minAgo': '{n} 分钟前', 'time.hoursAgo': '{n} 小时前', 'time.monthsAgo': '{n} 个月前',
  'status.connectedPlain': '已连接', 'common.next': '下一步',
  'update.installFailed': '无法打开安装器：{error}', 'update.download': '前往下载',
}

const en = {
  'nav.pc': 'Computers', 'nav.local': 'This phone', 'nav.settings': 'Settings',
  'common.cancel': 'Cancel', 'common.more': 'More', 'common.copy': 'Copy', 'common.copied': 'Copied', 'common.turnOn': 'Turn on',
  'path.direct': 'Direct', 'path.relay': 'Relay',
  'time.min': '{n} min', 'time.under1': 'under 1 min', 'time.justNow': 'Just now', 'time.daysAgo': '{n} days ago', 'time.weeksAgo': '{n} weeks ago',
  'hosts.addShort': 'Add', 'hosts.add': 'Add a computer', 'hosts.empty': 'No computer added yet', 'hosts.current': 'Current connection', 'hosts.others': 'Other computers',
  'hosts.lastUsed': '{when}', 'hosts.connect': 'Connect',
  'hosts.rename': 'Rename', 'hosts.delete': 'Remove', 'hosts.namePlaceholder': 'Name this computer', 'hosts.save': 'Save',
  'hosts.deleteWarning': 'Removing it means pairing again before you can connect', 'hosts.confirmDelete': 'Confirm removal',
  'status.connecting': 'Connecting…', 'status.connectingShort': 'Connecting…', 'status.connected': 'Connected · {path}', 'status.failed': "Can't connect",
  'status.lost': 'Connection lost', 'status.lostShort': 'Disconnected', 'status.disconnected': 'Not connected',
  'status.reconnect': 'Reconnect', 'status.retry': 'Try again', 'status.switch': 'Use another computer',
  'session.open': 'Open session', 'session.opening': 'Opening the session…', 'session.reload': 'Reload', 'session.disconnect': 'Disconnect', 'session.back': 'Back',
  'local.name': 'DSH on this phone', 'local.tagline': 'No computer needed',
  'local.idle': 'Not running', 'local.unpacking': 'First launch, unpacking', 'local.starting': 'Starting…', 'local.startingShort': 'Starting…', 'local.running': 'Running', 'local.failed': 'Failed to start',
  'local.start': 'Start', 'local.stop': 'Stop',
  'local.memory': 'Memory', 'local.uptime': 'Uptime', 'local.dir': 'Data directory', 'local.device': 'This phone', 'local.memOther': 'Other {size}', 'local.memTotal': '{size} total',
  'local.storage': 'Storage', 'local.storageNone': 'Nothing stored yet', 'local.storeRuntime': 'Runtime {size}', 'local.storeData': 'Session data {size}',
  'local.remove': 'Remove', 'local.removing': 'Removing…', 'local.removeTitle': 'Remove DSH from this phone', 'local.removeData': 'Also remove session data',
  'local.office': 'Office document conversion', 'local.officeNone': 'Not installed · {size}', 'local.officeGet': 'Download', 'local.officeLoading': 'Downloading · {pct}%', 'local.officeInstalling': 'Installing…', 'local.officeDone': 'Installed · {size}', 'local.officeFailed': 'Not installed: {why}',
  'update.version': 'Version {version}', 'update.check': 'Check', 'update.checking': 'Checking…', 'update.latest': 'Up to date', 'update.available': 'New version {version}',
  'update.go': 'Update', 'update.progress': '{done} / {total} MB', 'update.ready': '{version} downloaded', 'update.install': 'Install',
  'update.needsPermission': 'Allow “Install unknown apps” first', 'update.failed': 'Check failed: {error}', 'update.downloadFailed': 'Download failed: {error}',
  'settings.title': 'Background connection', 'settings.wakeLock': 'Keep alive with screen off', 'settings.wakeLockHint': 'Survives long screen-off periods; uses more battery',
  'settings.battery': 'Battery optimisation', 'settings.batteryHint': 'Still drops? Set “Unrestricted”', 'settings.open': 'Open',
  'notify.group': 'Notifications', 'notify.approval': 'Approval alerts', 'notify.onHint': 'When DSH needs your approval', 'notify.offHint': 'Off: you won’t be alerted', 'notify.on': 'On',
  'about.title': 'About', 'about.changelog': 'Changelog', 'about.feedback': 'Report an issue', 'about.built': 'Built on DeepSeek Harness, iroh and Tauri', 'about.thanks': 'Thanks to these open-source projects',
  'pair.title': 'Add a computer', 'pair.qr': 'QR code', 'pair.code': 'Pairing code',
  'pair.peerPlaceholder': 'Paste the whole line', 'pair.paste': 'Paste', 'pair.incomplete': 'Incomplete pairing code: paste the whole line shown on the computer',
  'pair.label': 'Computer name', 'pair.labelPlaceholder': 'e.g. Desktop at home', 'pair.name': "This phone's name", 'pair.nameDefault': 'My phone',
  'pair.submit': 'Pair and connect', 'pair.pairing': 'Pairing…', 'pair.rescan': 'Scan again', 'pair.repaste': 'Paste again',
  'scan.title': 'Scan QR code', 'scan.useCode': 'Use a pairing code', 'scan.noPermission': 'No camera access', 'scan.unavailable': "Can't open the camera",
  'scan.notPairing': 'Not a pairing QR code', 'scan.stale': 'This code no longer works',
  // The tour of the new layout, and the texts of the old home page it starts from (copied verbatim from the pre-redesign app)
  'intro.title': 'A new look', 'intro.split3': 'The one long page is now three pages.', 'intro.split2': 'The one long page is now two pages.',
  'intro.tab-1': 'The computer you used last is on top, the rest below. Rename or remove under ⋯.', 'intro.pcEmpty': 'Every computer you add shows up on this page.',
  'intro.tab-2': 'No computer needed: run DSH right on this phone.', 'intro.tab-3': 'Background connection, notifications and updates are all here.',
  'intro.skip': 'Skip', 'intro.next': 'Next', 'intro.done': 'Get started',
  'old.back': 'Back', 'old.tagline': 'Use the DeepSeek Harness on your computer from your phone', 'old.localTitle': 'Run DSH on this phone', 'old.localIdle': 'Not running',
  'old.localHint': 'No computer needed: the DeepSeek Harness runs on this phone, and its sessions and settings stay here.', 'old.localStart': 'Run on this phone',
  'old.hostsTitle': 'My computers', 'old.lastUsed': 'Last used', 'old.empty': 'No computer paired yet',
  'old.emptyHint': 'Open DSH on the computer, press "Connect a phone" in the sidebar to get a pairing string, then tap "Add a computer" below.',
  'old.wakeLock': 'Stay connected with the screen off',
  'old.wakeLockHint': 'When on, the phone keeps its CPU running while the app is in the background and connected to a computer, so the connection survives long screen-off periods. Uses more battery; turn it off when you do not need it. Takes effect the next time the app goes to the background.',
  'old.batteryHint': 'If the connection still drops in the background (some Android systems kill background apps aggressively), set this app to "Unrestricted" under the system battery settings to keep it alive.',
  'old.about': 'About & thanks',
  'pair.fail.bad': 'Wrong pairing code', 'pair.fail.expired': 'This pairing code has expired', 'pair.fail.toomany': 'Too many wrong tries: this pairing code is void',
  'pair.fail.unreachable': "Can't reach the computer: plugin not running, wrong ID, or no route",
  'notify.title': 'Waiting for your approval: {tool}', 'notify.someAction': 'an action', 'notify.body': 'Open DSH Tether to review and approve',
  'keepAlive.title': 'Connected · {name}', 'keepAlive.text': 'Keeping the connection to this computer alive in the background',
  'time.hours': '{h} h {m} min', 'time.minAgo': '{n} min ago', 'time.hoursAgo': '{n} h ago', 'time.monthsAgo': '{n} months ago',
  'status.connectedPlain': 'Connected', 'common.next': 'Next',
  'update.installFailed': 'Cannot open the installer: {error}', 'update.download': 'Download',
}

const lang = /^zh\b/i.test(navigator.language || '') ? 'zh' : 'en'
const dict = lang === 'zh' ? zh : en

/** 取文案;{name} 这类占位由 vars 填 */
function t(key, vars) {
  const text = dict[key] ?? zh[key] ?? key
  return vars === undefined ? text : text.replace(/\{(\w+)\}/g, (_, name) => vars[name] ?? '')
}

/** 把 index.html 里 data-i18n* 标记的节点填上文案 */
function applyStatic() {
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
  for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n)
  for (const node of document.querySelectorAll('[data-i18n-ph]')) node.placeholder = t(node.dataset.i18nPh)
  for (const node of document.querySelectorAll('[data-i18n-value]')) node.value = t(node.dataset.i18nValue)
  // 只有图标、没有字的按钮(返回、⋯、断开):名字给读屏
  for (const node of document.querySelectorAll('[data-i18n-label]')) node.setAttribute('aria-label', t(node.dataset.i18nLabel))
}

window.t = t
// 自己填,不等 main.js:静态文案不该因为 main.js 里任何一行出错就整页空着
applyStatic()
