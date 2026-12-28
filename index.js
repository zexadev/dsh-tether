/**
 * dsh 手机客户端:电脑侧插件。sidecar(tether-host)内嵌 iroh endpoint,
 * 把本机 dsh web UI 经 P2P 直连带到已配对手机上。
 *
 * 审批不由本插件认领:手机上跑的就是完整 web UI,`dsh-host-apiproxy` 是它的终端
 * answerer,认领会把请求从浏览器手里抢走。这里只观察后 next(),并把待审批事件转给
 * 手机用于系统通知——人不看手机就不知道 agent 卡住了,通知才是移动端不可替代的部分。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const name = 'dsh-plugin-tether'
const inject = ['webServer', 'settings']

// 文案三处出处各不相同,各自跟随自己那一侧的语言:
//   终端输出  → 电脑的系统语言
//   路由的报错 → 请求方声明的语言(手机侧界面会带 x-dsh-tether-lang,其余按 Accept-Language)
//   注入 dsh 界面的那部分 → dsh 自己的语言设置,它写在 <html lang> 上
const terminalZh = /^zh/i.test(
  process.env.LC_ALL || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale || '',
)
/** 终端文案 */
const tt = (zh, en) => (terminalZh ? zh : en)
/**
 * sidecar 发的是配对失败原因码(tether-core 定义),不是人话——同一条消息手机上也要显示,
 * 只能各端各译。认不出的原样带出:0.1.16 及更早的 sidecar 直接发中文句子。
 */
const pairFailText = (code) => ({
  'no-window': tt('主机上没有开着的配对窗口', 'no pairing window is open'),
  expired: tt('配对窗口已过期', 'the pairing window expired'),
  'too-many-attempts': tt('配对码试错次数超限', 'too many wrong codes'),
  'bad-code': tt('配对码不正确', 'wrong pairing code'),
}[code] ?? code)
/** 路由文案 */
const tr = (req, zh, en) => {
  const declared = req.headers['x-dsh-tether-lang'] || req.headers['accept-language'] || ''
  return /(^|[\s,])zh/i.test(declared) ? zh : en
}

/** 手机侧只读查看配置文件的路由 */
const CONFIG_DOCUMENT_PATH = '/dsh-tether/config-document'
/** 按需开一个配对窗口,拿回配对串 */
const PAIRING_PATH = '/dsh-tether/pairing'
const DEVICES_PATH = '/dsh-tether/devices'
/** 注入脚本报「这条消息从手机还是电脑发出」,按会话决定要不要告诉 agent 用户在小屏上 */
const PROMPT_ORIGIN_PATH = '/dsh-tether/prompt-origin'

/** dsh 的回环判定:localhost、IPv6 回环、以及整个 127/8 */
function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true
  const parts = hostname.split('.')
  return parts.length === 4 && parts[0] === '127'
    && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

/**
 * 浏览器信任栅栏,判据照抄 dsh 自己 `/api` 那套(它的 isTrustedApiRequest 没有
 * 从包里导出,只能同判据重写一份):Host 必须是回环权威;带 `sec-fetch-site:
 * cross-site` 标记的一律拒;带 Origin 时其 authority 必须与 Host 相同。
 *
 * 挡的是浏览器打开的两条「受骗代理」路径:DNS 重绑定(Host 写攻击者域名而套接字
 * 落到本机)和恶意页面发出的跨站请求。**挡不住本机进程** —— 本机 curl 的 Host
 * 就是回环,照样通过,这是这套栅栏的设计边界,不是实现疏漏。
 *
 * 这里不接受 trustedHosts:本插件的路由只服务本机,没有远程授权的语义。
 */
function isTrustedRequest(req) {
  const host = req.headers.host
  if (typeof host !== 'string') return false
  let hostUrl
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  if (!isLoopbackHostname(hostUrl.hostname)) return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (typeof origin !== 'string') return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

/** 未通过栅栏时统一的拒绝应答,和 dsh 的 /api 一样是裸 403,不泄露路由细节 */
/** 读 POST body 里的 {"id": "..."};格式不对一律当作没给 */
async function readForgetId(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    // 请求体只可能是一个 64 位十六进制 id,超过这个量级就是异常输入
    if (size > 4096) return undefined
    chunks.push(chunk)
  }
  try {
    const id = JSON.parse(Buffer.concat(chunks).toString('utf8')).id
    return typeof id === 'string' && id !== '' ? id : undefined
  } catch {
    return undefined
  }
}

function refuse(res) {
  res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('forbidden')
}

/**
 * 挂「应用内浏览」目录选择器(directoryPicker 服务的 browse 后端)。
 *
 * 原本这个 host 半边和 client 半边一样,由 cordis.patch.yml 直接 insert 成一条
 * loader entry。dsh 0.2.2-rc.1 在桌面端(Windows)把默认的 auto 选择器解析成
 * native(系统对话框),而插件管理器里的「热启用」不重启进程:补丁把 auto 停掉是
 * 异步卸载 native,新 insert 的 browse 却在 native 还没让位时就注册
 * `directoryPicker`——一个服务只能注册一次,browse 于是报
 * `service "directoryPicker" has been registered at <NativeDirectoryPicker>`。
 * 冷启动没有这个问题(补丁先叠好、auto 根本没挂 native),只有热启用会踩中。
 *
 * 所以 host 半边改到这里用代码挂,并带重试:冷启动第一次就成功;热启用时按
 * 100ms 重试,直到 native 让位。client 半边仍在 patch 里,它不注册该服务。
 */
async function mountBrowsePicker(ctx) {
  let BrowseDirectoryPicker
  try {
    ;({ default: BrowseDirectoryPicker } = await import('@deepseek-ai/dsh-host-directory-picker-browse'))
  } catch (error) {
    console.error(`[tether] ${tt(
      '目录浏览后端不可用,手机端「添加工作区」将无法选目录: ',
      'the browse directory picker is unavailable, so the phone cannot choose a workspace: ',
    )}${error}`)
    return
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await ctx.plugin(BrowseDirectoryPicker, {})
      console.log(`[tether] ${tt(
        '目录浏览后端已就绪,手机端可浏览选择工作区',
        'browse directory picker ready; the phone can browse and choose a workspace',
      )}`)
      return
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 只有「服务已被别人注册」才值得等——native 卸载是异步的,重试即可;
      // 其它错误(包坏了、配置不合法等)重试也没用,原样打出来。
      if (!/has been registered/.test(message)) {
        console.error(`[tether] ${tt(
          '目录浏览后端注册失败: ',
          'the browse directory picker failed to register: ',
        )}${error}`)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  console.error(`[tether] ${tt(
    '目录浏览后端迟迟注册不上(默认选择器一直占着 directoryPicker),手机端「添加工作区」不可用',
    'the browse directory picker never registered (the default picker kept directoryPicker), so the phone cannot add a workspace',
  )}`)
}

/**
 * 工作区的目录流插槽是不是没人填了。
 *
 * dsh 0.2.3-alpha.4 起,填这些插槽的是 directory-picker-auto 的浏览器半边(它的 package.json 多了
 * dsh.client),应用内浏览那个界面包只登记工厂、不再自己填。cordis.patch.yml 把 -auto 停掉之后它的
 * 浏览器半边不加载,插槽就空着,界面上「添加工作区」和「添加文件夹」会消失,要由 lib/client.js 补上。
 * 更早的版本界面包自己填,不能再填一遍。
 *
 * 判据就是这件事本身:-auto 有没有浏览器半边。为了从这里解析得到它,它列在 peerDependencies 里
 * (可选);不列的话 import 报 ERR_MODULE_NOT_FOUND。不按版本号判:分界在 0.2.3 的两个 alpha 之间,
 * 按 major.minor 判会把 0.2.3-alpha.4 判错(实测)。
 * 读不到就当老做法:那样最坏是少一项(和不补一样),不会在老版本上填出两份。
 * @returns {Promise<boolean>}
 */
async function directoryFlowsOrphaned() {
  try {
    const { default: pkg } = await import('@deepseek-ai/dsh-host-directory-picker-auto/package.json', { with: { type: 'json' } })
    return pkg?.dsh?.client !== undefined
  } catch {
    return false
  }
}

/** 与 sidecar 无关的部分:窄屏适配注入,以及手机上看配置文件的路由 */
function applyUi(ctx) {
  mountTetherUi(ctx)
  void mountBrowsePicker(ctx)

  // 「打开配置文件」在宿主机桌面开编辑器,手机上按了毫无反应。这条路由把同一份
  // 文件的内容原样交给手机自己渲染。路径由 Host 侧的 settings.documentPath 决定,
  // 不接受客户端传路径——否则就成了任意文件读取。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: CONFIG_DOCUMENT_PATH,
    handler: async (req, res) => {
      if (!isTrustedRequest(req)) return refuse(res)
      const path = await ctx.settings.prepareDocument()
      if (path === undefined) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(tr(req, '当前的设置存储不是本地文件,没有可查看的配置文件', 'The settings store is not a local file, so there is no config file to show'))
        return
      }
      let text
      try {
        text = await readFile(path, 'utf8')
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(`${tr(req, '读不到配置文件 ', 'cannot read the config file ')}${path}: ${String(error)}`)
        return
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify({ path, text }))
    },
  }))
}

/**
 * config.relayUrls:自建 relay 地址,一个字符串或字符串数组,不填就用 n0 的公共 relay。
 * 类型不对直接报错;地址本身合不合法由 sidecar 判(它按 iroh 的规则解析,错了带原因退出)。
 * 不静默退回公共 relay:配了自建却悄悄没生效,比报错更难查
 * @param {unknown} value
 * @returns {string[]}
 */
function relayUrls(value) {
  if (value === undefined || value === null) return []
  const list = typeof value === 'string' ? [value] : value
  if (!Array.isArray(list) || !list.every((u) => typeof u === 'string' && u.trim() !== '')) {
    throw new Error(
      `[tether] ${tt(
        'config.relayUrls 要是一个 relay 地址,或地址数组,如 ["https://relay.example.org"]',
        'config.relayUrls must be a relay URL or a list of them, e.g. ["https://relay.example.org"]',
      )}`,
    )
  }
  return list.map((u) => u.trim())
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{hostBinary?: string, pair?: boolean, sidecar?: boolean, relayUrls?: string | string[]}} [config]
 */
function apply(ctx, config = {}) {
  // 手机 App 的本地模式:dsh 就跑在手机上,没有远端也没有配对,只要窄屏适配与
  // 目录选择器替换(patch 里那两条)。侧栏底部的按钮在 iframe 里照样出现,它把
  // 「打开主机页」交给外层 App,与远程模式一致。
  if (config.sidecar === false) {
    applyUi(ctx)
    return
  }
  const binary = config.hostBinary ?? resolveHostBinary()
  if (binary === undefined || !existsSync(binary)) {
    throw new Error(
      `[tether] ${tt(
        `找不到 sidecar 二进制(平台 ${process.platform}-${process.arch})。从源码用:先跑 cargo build --release -p tether-host;`
        + '或在插件 config.hostBinary 里指定路径。若你是从 npm/GitHub 安装的,说明该平台的 dsh-tether-host-* 子包还没发布,请提 issue。',
        `sidecar binary not found for ${process.platform}-${process.arch}. From source: run cargo build --release -p tether-host, `
        + 'or point config.hostBinary at it. If you installed from npm/GitHub, the dsh-tether-host-* package for this platform is not published yet — please open an issue.',
      )}`,
    )
  }
  // dsh 0.2.1-alpha.2 起 webServer 能开 TLS。隧道里转的是明文 HTTP(代理流还要改写请求头),
  // 对着 HTTPS 监听器只会让手机白屏,所以这里直接拒,不留给用户去猜。protocol 是那一版才有的,
  // 旧版本读不到就按 http 算
  if ((ctx.webServer.protocol ?? 'http:') !== 'http:') {
    throw new Error(
      `[tether] ${tt(
        'dsh web 开了 TLS(https),而手机走的代理流只能转明文 HTTP,连上只会白屏。去掉 webServer 的 tls 配置再用手机连接。',
        'dsh web is serving HTTPS, but the proxy stream the phone uses can only carry plain HTTP — the phone would get a blank page. Remove the tls config from webServer before connecting the phone.',
      )}`,
    )
  }
  // webServer.port 是真实监听端口(config 写 0 时为 OS 分配值),手机由此拿到完整界面。
  // host 从 0.2.1-alpha.2 起可以是任意字面地址:IPv6 的要带方括号,否则 sidecar 那边按
  // SocketAddr 解析 --proxy-target 直接失败(`::1:3000` 不是合法写法)
  const host = ctx.webServer.host.includes(':') ? `[${ctx.webServer.host}]` : ctx.webServer.host
  const proxyTarget = `${host}:${ctx.webServer.port}`

  // sidecar 的人读日志与这里打在同一个终端上,语言跟着走,免得一半中文一半英文
  const args = ['host', '--proxy-target', proxyTarget, '--lang', terminalZh ? 'zh' : 'en']
  if (config.pair) args.push('--pair')
  for (const url of relayUrls(config.relayUrls)) args.push('--relay-url', url)
  // windowsHide:dsh desktop 的插件宿主是 ELECTRON_RUN_AS_NODE 跑的 Electron,GUI 子系统、自己没有
  // console,于是 Windows 给这个 console 子系统的 sidecar 分配一个新 console 并把窗口显示出来。该
  // 选项让 libuv 传 SW_HIDE,新分配的窗口不显示;stderr 的 inherit 不受影响,在终端里跑 dsh 时
  // sidecar 的日志照旧打在同一个终端
  const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  ctx.effect(() => () => { child.kill() })
  /** sidecar 不在了的原因;undefined = 活着。等它回话的路由用来立即报错 */
  let sidecarGone
  child.on('exit', (code) => {
    // sidecar 死了必须可见:手机端会静默失联,而电脑侧一切照常
    sidecarGone = tt(`sidecar 已退出(code=${code})`, `the sidecar exited (code=${code})`)
    // sidecar 没了,它名下的连接全断,不会再有 peer-disconnected 来抵消计数
    phoneConnections = 0
    console.error(`[tether] ${tt(`sidecar 退出 code=${code};手机端已失联`, `the sidecar exited with code=${code}; the phone is now cut off`)}`)
  })
  // spawn 失败只走 error 不走 exit;不接住就是 uncaught。EACCES 曾实发过:
  // 打包丢了二进制执行位,现场只有一句干瘪的 Permission denied,毫无指向
  child.on('error', (error) => {
    const hint = error.code === 'EACCES'
      ? tt(';EACCES 通常是二进制缺可执行位,试 chmod 0755 该文件并升级插件', '; EACCES usually means the binary lost its execute bit — try chmod 0755 on it and update the plugin')
      : ''
    sidecarGone = `${tt('sidecar 启动失败: ', 'the sidecar failed to start: ')}${error.message}${hint}`
    console.error(`[tether] ${sidecarGone}(${binary})`)
  })

  const send = (msg) => { child.stdin.write(JSON.stringify(msg) + '\n') }
  let endpointId = ''
  /**
   * 当前连着的手机连接数;>0 即「有手机在用」,喂给 systemPrompt 的动态上下文。
   * 计数而非布尔:sidecar 每条连接各发一次 peer-connected / peer-disconnected,
   * 同一台手机重连时新连接的 connected 可能先于旧连接收尾的 disconnected 到达,
   * 两台手机同连时断开其一也不该清零。
   */
  let phoneConnections = 0
  /** 等着拿配对串的那个请求;sidecar 回 pairing 时兑现 */
  let pendingPairing
  /** 等着拿设备列表的那些请求;sidecar 回 devices 时一并兑现 */
  let pendingDevices = []

  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      console.error(`[tether] ${tt('无法解析 sidecar 消息: ', 'cannot parse the sidecar message: ')}${line}`)
      return
    }
    switch (msg.type) {
      case 'ready':
        endpointId = msg['endpoint_id']
        console.log(`[tether] ${tt('就绪,本机设备 ID: ', 'ready, device ID of this machine: ')}${endpointId}`)
        console.log(`[tether] ${tt(`手机将看到 http://${proxyTarget} 的完整界面`, `the phone will see the full interface at http://${proxyTarget}`)}`)
        break
      case 'pairing': {
        // 一行可整体粘贴到手机,省去分别输 ID 和码
        const pairingString = `${endpointId}#${msg.code}`
        console.log(`[tether] ${tt(`配对串(${Math.round(msg['expires_in_sec'] / 60)} 分钟内有效): `, `pairing string (valid for ${Math.round(msg['expires_in_sec'] / 60)} min): `)}${pairingString}`)
        const waiter = pendingPairing
        pendingPairing = undefined
        waiter?.({ pairingString, expiresInSec: msg['expires_in_sec'] })
        break
      }
      case 'pairing-closed':
        console.log(`[tether] ${tt('配对窗口已关闭: ', 'the pairing window closed: ')}${pairFailText(msg.reason)}`)
        break
      case 'pairing-done':
        console.log(`[tether] ${tt('配对成功: ', 'paired: ')}${msg.name}(${msg.peer.slice(0, 16)}…)`)
        break
      case 'peer-connected':
        phoneConnections += 1
        console.log(`[tether] ${tt('手机已连接: ', 'phone connected: ')}${msg.name}`)
        break
      case 'peer-path':
        console.log(`[tether] ${msg.kind === 'direct'
          ? tt('连接路径: P2P 直连(NAT 打洞成功) ', 'path: direct P2P (NAT hole punch succeeded) ')
          : tt('连接路径: relay 中转(打洞未成,可用但延迟略高) ', 'path: via relay (hole punch failed; works, slightly higher latency) ')}${msg.remote}`)
        break
      case 'peer-disconnected':
        phoneConnections = Math.max(0, phoneConnections - 1)
        console.log(`[tether] ${tt('手机已断开', 'phone disconnected')}`)
        break
      case 'proxy-opened':
        console.log(`[tether] ${tt('手机已开始加载界面', 'the phone started loading the interface')}`)
        break
      case 'relay-rate-limited':
        console.log(`[tether] ${tt('relay 正在限速', 'the relay is rate-limiting this connection')}`)
        break
      case 'devices': {
        const waiters = pendingDevices
        pendingDevices = []
        for (const w of waiters) w(msg.devices)
        break
      }
      default:
        console.error(`[tether] ${tt('未知 sidecar 消息: ', 'unknown sidecar message: ')}${line}`)
    }
  })

  applyUi(ctx)

  // 会话 → 最后一条消息是从哪端发的('phone' | 'desktop')。dsh 服务端分不出请求
  // 来自哪个浏览器(所有已认证浏览器共用一个 peer,prompt 记录里也没有来源),只有
  // 发送端自己知道:注入脚本在发 session/prompt 之前先报到这条路由。带 App 标记的
  // 是手机,其余(电脑浏览器、dsh 桌面端)是电脑。按「最后发送者」而不是「手机用
  // 过」:同一会话在手机上聊过、回到电脑接着聊,就该恢复成电脑的写法。
  const sessionOrigins = new Map()
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PROMPT_ORIGIN_PATH,
    handler: async (req, res) => {
      if (!isTrustedRequest(req) || req.method !== 'POST') return refuse(res)
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 4096) return refuse(res)
        chunks.push(chunk)
      }
      let body
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        body = undefined
      }
      const sessionId = body?.sessionId
      if (typeof sessionId === 'string' && sessionId !== '' && sessionId.length <= 256) {
        // 删了再放:Map 按插入序,最早的就是最久没人发过消息的,超量从头淘汰
        sessionOrigins.delete(sessionId)
        sessionOrigins.set(sessionId, body.phone === true ? 'phone' : 'desktop')
        while (sessionOrigins.size > 500) sessionOrigins.delete(sessionOrigins.keys().next().value)
      }
      res.writeHead(204)
      res.end()
    },
  }))

  // 让 agent 知道用户当前在手机上:dsh 每次模型请求前都会重算注册过的运行时
  // 上下文(text 收到的 context.agent.session 就是当前会话),这里只在「手机连着、
  // 且这个会话的最后一条消息是从手机发的」时给一段「用户在小屏上」的事实,agent
  // 就会按小屏来组织回答(结论先行、段落短、少用宽表格)。同时开着的电脑会话不受
  // 影响;手机断开,或回到电脑上在这个会话里发消息,这段就消失。systemPrompt 是
  // 新版 dsh 的服务:旧版没有提供方,inject 的回调永远不触发,等于没有这段(能力
  // 判据,不做版本号判断)。
  ctx.inject(['systemPrompt'], (spCtx) => {
    spCtx.systemPrompt.context({
      name: 'tether:phone-client',
      order: 300,
      required: false,
      interpolate: false,
      text: (context) => (phoneConnections > 0 && sessionOrigins.get(context?.agent?.session?.id) === 'phone'
        ? tt(
          '用户当前正通过手机上的 DSH Tether 客户端使用。输出要适合手机小屏:结论先行、段落短、避免宽表格与多列并排,不要让关键信息藏在需要横向滚动才能看到的位置。',
          'The user is currently on the phone through the DSH Tether client. Keep the output phone-friendly: lead with the answer, keep paragraphs short, avoid wide tables and side-by-side columns, and keep critical information out of anything that needs horizontal scrolling.',
        )
        : ''),
    })
  })

  // dsh 0.1.2-alpha 起浏览器界面要求认证:进程启动 token 经 GET /?token= 换成
  // HMAC 签名 cookie,index 与 /api 无 cookie 一律 401。cookie 是 SameSite=Strict
  // 且绑定 Host authority——手机 WebView 的 iframe 属跨站上下文,cookie 根本不会
  // 随请求发出,把 token 交给手机没有用;唯一可行位置在电脑侧:这里自己完成兑换,
  // 把 cookie 交给 sidecar 在代理流上逐请求注入。
  ctx.inject(['connection'], (connCtx) => {
    // rc.7/rc.8 也有 connection 服务,只是没有浏览器认证;判据必须是能力
    // 本身而不是服务存在性(实测 rc.8 走到这里,靠服务存在性判会误报错)
    // 0.2.3-alpha 起认证拆成独立插件 host-authentication-token,authenticatedUrl
    // 从 connection 上移除,带 token 的入口 URL 改由它挂在 webserver/entry-url 事件上给出
    // (dsh 自己打印启动 URL、remote-connection 的 tokenLoginUrl 都这么取)。新版的判据是
    // connection.authentication 注册表存在:有它就有认证,取不到 token 必须报错而不是静默跳过
    const legacy = typeof connCtx.connection.authenticatedUrl === 'function'
    if (!legacy && connCtx.get('connection.authentication') === undefined) return
    const authority = new URL(`http://${proxyTarget}`).host
    const baseUrl = `http://${proxyTarget}/`
    const tokenUrl = () => {
      if (legacy) return connCtx.connection.authenticatedUrl(baseUrl)
      const entries = []
      ctx.emit(ctx.webServer, 'webserver/entry-url', baseUrl, entries)
      const root = new URL(baseUrl)
      const hit = entries.find((entry) => {
        const url = new URL(entry.url)
        return url.origin === root.origin && url.pathname === root.pathname && url.searchParams.getAll('token').length === 1
      })
      if (hit === undefined) throw new Error(tt('webserver/entry-url 没有给出带 token 的入口', 'webserver/entry-url offered no entry carrying a token'))
      return hit.url
    }
    const exchange = async () => {
      const url = tokenUrl()
      const res = await fetch(url, { redirect: 'manual' })
      const setCookie = res.headers.getSetCookie()
      if (res.status !== 303 || setCookie.length !== 1) {
        throw new Error(`${tt('token 兑换应答异常: ', 'unexpected token-exchange reply: ')}HTTP ${res.status}, set-cookie ×${setCookie.length}`)
      }
      send({ type: 'proxy-auth', cookie: setCookie[0].split(';', 1)[0], authority })
    }
    const exchangeWithRetry = async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await exchange()
        } catch (error) {
          if (attempt >= 3) {
            console.error(`[tether] ${tt('浏览器认证 cookie 获取失败,手机端将收到 401:', 'could not obtain the browser auth cookie; the phone will get 401:')}`, error)
            return
          }
          await new Promise((resolve) => setTimeout(resolve, 1000 * attempt))
        }
      }
    }
    // 新版的 token 提供方是另一个插件,connection 就绪时它未必已挂上 entry-url;
    // 等 loader 把这一轮插件都装完再兑换(dsh 打印启动 URL 也是等这一步)
    const loader = legacy ? undefined : ctx.get('loader')
    void (typeof loader?.await === 'function' ? loader.await() : Promise.resolve())
      .catch(() => {})
      .then(exchangeWithRetry)
    // cookie 绝对有效期默认 30 天,dsh 进程可能活得更久;定期重兑换续上
    const timer = setInterval(() => { void exchangeWithRetry() }, 12 * 60 * 60 * 1000)
    connCtx.effect(() => () => clearInterval(timer))
  })

  // 配对窗口只在白名单为空时自动开一次;换手机、加第二台设备都得能再开一个,
  // 否则用户只能去手工删 paired.json。这条路由就是那个开关。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PAIRING_PATH,
    handler: async (req, res) => {
      if (!isTrustedRequest(req)) return refuse(res)
      // sidecar 不在了就别让人干等 5 秒换一个不明所以的 504
      if (sidecarGone !== undefined) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(sidecarGone)
        return
      }
      const result = await new Promise((resolve) => {
        pendingPairing = resolve
        send({ type: 'pairing-begin' })
        setTimeout(() => {
          if (pendingPairing !== resolve) return
          pendingPairing = undefined
          resolve(undefined)
        }, 5000)
      })
      if (result === undefined) {
        res.writeHead(504, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(tr(req, 'sidecar 没有在 5 秒内给出配对码', 'the sidecar did not return a pairing code within 5 seconds'))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(result))
    },
  }))

  // 白名单只增不减是个安全问题:手机每重装一次 App 就换一把身份密钥,旧的那把
  // 仍留在白名单里持有访问权,而电脑端此前没有任何入口能看见或撤销它们。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: DEVICES_PATH,
    handler: async (req, res) => {
      if (!isTrustedRequest(req)) return refuse(res)
      if (sidecarGone !== undefined) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(sidecarGone)
        return
      }
      if (req.method === 'POST') {
        const id = await readForgetId(req)
        if (id === undefined) {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(tr(req, '缺少要移除的设备 id', 'the device id to remove is missing'))
          return
        }
        send({ type: 'device-forget', id })
      } else {
        send({ type: 'device-list' })
      }
      const devices = await new Promise((resolve) => {
        pendingDevices.push(resolve)
        setTimeout(() => {
          const at = pendingDevices.indexOf(resolve)
          if (at === -1) return
          pendingDevices.splice(at, 1)
          resolve(undefined)
        }, 5000)
      })
      if (devices === undefined) {
        res.writeHead(504, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(tr(req, 'sidecar 没有在 5 秒内返回设备列表', 'the sidecar did not return the device list within 5 seconds'))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ devices }))
    },
  }))

  ctx.on('approval/request', async (req, next) => {
    send({ type: 'approval', id: req.callId, tool_name: req.toolName ?? '', reason: req.reason ?? '' })
    try {
      return await next()
    } finally {
      // 决定已出(通常是手机上那个 web UI 自己答的),撤掉通知
      send({ type: 'approval-cancel', id: req.callId })
    }
  })
}

/**
 * 注入有两条通道,按宿主 webserver 的能力二选一:
 *
 * - 结构化的 `webserver/index-inject` 表(dsh 0.2.x 起):行是纯数据,一张表喂两个
 *   渲染器。浏览器那边由宿主渲进 index.html 文本;**dsh desktop** 的 index.html 是
 *   应用自带的前端产物,走 file:// 加 IPC,根本不经过宿主 renderIndex,只会把这张表
 *   经 boot 通道(ready.injections)交给渲染器逐行建元素。桌面端要看到这部分界面,
 *   只能走这条。
 * - `tapIndex` 字符串变换(老宿主):只作用于宿主渲染的 index.html,桌面端永远看不到。
 *
 * 判据是能力(collectIndexInjections 在不在)而不是版本号。两条只走一条:同一份文本
 * 注两遍没有意义,样式和监听器都会多一份。
 */
function mountTetherUi(ctx) {
  if (typeof ctx.webServer.collectIndexInjections === 'function') {
    let fillDirectoryFlows = false
    void directoryFlowsOrphaned().then((orphaned) => { fillDirectoryFlows = orphaned })
    ctx.effect(() =>
      ctx.on('webserver/index-inject', (table) => {
        table.push({ kind: 'style', text: tetherCss })
        table.push({ kind: 'script', placement: 'head', text: tetherScript })
        // 浏览器半边(lib/client.js)看到这个标记才去填工作区的目录流插槽
        if (fillDirectoryFlows) table.push({ kind: 'global', name: '__DSH_TETHER_DIRECTORY_FLOWS__', value: true })
      }),
    )
    return
  }
  ctx.effect(() => ctx.webServer.tapIndex(injectNarrowScreenCss))
}

/**
 * 设置壳(带左侧导航的那个大弹窗)的窄屏样式。选择器认结构不认类名:
 * `> nav` 里还套着 `navList` 的 modal 对话框就是设置壳;0.2.2-rc 的原生
 * 侧栏抽屉里 nav 不带 navList,不会被误伤。
 *
 * 壳本身的盒子:铺满直角是窄屏下最差的观感,收成 dsh 自己的圆角卡片(圆角用
 * 它的 --dsw-radius-panel,和桌面一致),四周留 12px 边距。
 *
 * 壳内部的版式按 DOM 结构区分,不读版本号(注入侧拿不到,也不该为这个去碰
 * 解析器):
 * - 0.2.2-rc.1 起,dsh 自带 ≤767px 的窄屏布局(标题+关闭 / 标签 / 内容 三行
 *   网格),nav 前面还有标题 div,版式本身是对的——不碰它的 display,只改盒子。
 * - 更早的版本,壳是「左导航 + 右内容」,nav 是第一个孩子。按
 *   `> nav:first-child` 这个结构特征只给旧版做竖排:标题与标签行在上、内容
 *   占满下面。头部(操作+关闭键)留在内容 div 的流内,不再钉到右上角——
 *   那会盖住标签行;留在流内就没有任何重叠。
 *
 * 其余弹窗——登录、预览版说明、确认框——本来就是 dsh 的居中圆角卡片
 * (原生 380px 宽 + 圆角),一律不碰。`data-dsh-tether` 的排除保留:配对串/
 * 配置文件查看器是插件自己的弹窗,不归这里管。
 */
const shellDialogCss = `
  [role="dialog"][aria-modal="true"]:not([data-dsh-tether]):has(> nav [class*="navList"]) {
    width: calc(100% - 24px) !important;
    max-width: none !important;
    height: calc(100% - 24px) !important;
    max-height: none !important;
    margin: 0 !important;
    border-radius: var(--dsw-radius-panel) !important;
  }
  [role="dialog"][aria-modal="true"]:not([data-dsh-tether]):has(> nav:first-child [class*="navList"]) {
    flex-direction: column !important;
  }
  [role="dialog"][aria-modal="true"]:not([data-dsh-tether]):has(> nav:first-child [class*="navList"]) > nav {
    width: 100% !important;
    height: auto !important;
    flex: none !important;
  }
  [role="dialog"][aria-modal="true"]:not([data-dsh-tether]):has(> nav:first-child [class*="navList"]) > nav [class*="navList"] {
    flex-direction: row !important;
    overflow-x: auto !important;
    height: auto !important;
    gap: 6px;
    scrollbar-width: none;
  }
  [role="dialog"][aria-modal="true"]:not([data-dsh-tether]):has(> nav:first-child [class*="navList"]) > nav [class*="navList"]::-webkit-scrollbar { display: none; }
  [role="dialog"][aria-modal="true"]:not([data-dsh-tether]):has(> nav:first-child [class*="navList"]) > nav [class*="navCell"] {
    flex: none !important;
    width: auto !important;
    white-space: nowrap;
  }
  [role="dialog"][aria-modal="true"]:not([data-dsh-tether]):has(> nav:first-child [class*="navList"]) > div {
    width: 100% !important;
    flex: 1 1 auto !important;
    min-height: 0 !important;
  }`

/**
 * 窄屏修正:只在 ≤640px 生效,桌面浏览器拿到同一份 index.html 也不受影响。
 * 只用语义选择器(role/aria),不碰 dsh 的 CSS Module 类名——那些名字带内容
 * 哈希,dsh 一改样式就会变,针对它们写规则必碎。
 */
const tetherCss = `
/* 侧栏底部的 sidebar.footer.action 是横排 flex 行,官方设想里放并排的小动作。
   「连接手机」照抄「设置」的类,是占满一行的触发行;别的插件(dsh-cost-meter)
   又往同一行放 width:100% 的面板,横排下两者互挤:本按钮被压到只剩图标,
   rail 态更被顶出 56px 的侧栏。改成纵向堆叠,各占一行;独占时与横排等价。
   rail 态容器宽随内容,居中才与「设置」图标对齐。 */
[class*="footArea"] > [class*="footerActions"] {
  flex-direction: column !important;
  align-items: stretch !important;
}
[class*="collapsed"] [class*="footArea"] > [class*="footerActions"] { align-items: center !important; }
@media (max-width: 640px) {
  /* hero 背后的装饰性发光椭圆比视口宽,会让整页能被横向拖动 */
  html, body { overflow-x: hidden; }
  /* 设置行是「说明文字 + 控件」一行排开,说明列 min-width:0,窄屏被控件挤到
     2px 宽,中文于是一字一行。让说明占满一行、控件换到下一行。
     选择器咬的是 CSS Module 的本地名(row/rowText),只有哈希前缀会随构建变;
     dsh 若重命名,规则失效退回现状,不会更糟。
     必须要求带 rowText 直接子元素:光凭名字里有 row 还会命中会话里的工具调用
     行,那种行高度写死 24px 且 overflow:hidden,一换行标题就被切掉半截。 */
  [class*="_row"]:has(> [class*="rowText"]) { flex-wrap: wrap !important; }
  [class*="_row"] > [class*="rowText"] { flex: 1 1 100% !important; }

${shellDialogCss}

  /* 会话内容自适应:agent 输出的图片、表格、代码块不把页面撑过视口宽——
     宽内容在自己的盒子里横向滚动,页面本身不产生横向溢出。选择器认 dsh
     标在会话滚动容器上的 [data-conversation-scroll] 属性,只作用在会话里,
     不碰界面自己的图标和控件。 */
  [data-conversation-scroll] img,
  [data-conversation-scroll] video,
  [data-conversation-scroll] canvas { max-width: 100% !important; height: auto; }
  [data-conversation-scroll] pre,
  [data-conversation-scroll] table { max-width: 100%; }
  /* 长到没法折行的原文(路径、命令、哈希)在会话里折行,别把行撑出去 */
  [data-conversation-scroll] { overflow-wrap: break-word; }
  /* 侧栏展开时主框架把网格从「56px 内容」改成「280px 内容」,对话区被压到
     140px。改成抽屉:网格保持收起时的列宽,侧栏浮到内容之上盖住一部分。
     展开态读 dsh 自己写在 frame 上的 data-sidebar-collapsed(收起为 "true",
     展开时该属性不在),0.1.0-rc.7 起每个版本都带。把手本身在手机上没用
     (没法拖),隐掉。 */
  /* 网格恒定为收起时的列宽,侧栏恒定绝对定位、只让宽度随展开态变化——
     position 不可过渡,只有始终 absolute 才能做出滑入滑出的动画。
     侧栏脱离文档流后剩下的子元素会整体上移一列(对话区掉进 56px 那列,
     反而更窄),所以显式钉住列号。 */
  /* 只认最外层那个 frame。dsh 里好几个组件的局部类名也带 _frame(会话区、
     附件缩略图、子代理、文档预览),它们都长在它里面:附件缩略图自己是个
     单格网格,被这条列模板改掉后图片会挤进 56px 的第一列。 */
  /* dsh 0.2.2-rc 起在 <768px 自带抽屉:frame 挂 data-sidebar-drawer,自带
     遮罩(z-index 70)与滑入动画。这段手工抽屉只服务没有原生抽屉的旧版本,
     原生抽屉出现时整体让位——否则我们的 z-index:30 会落到原生遮罩(70)下面,
     侧栏被遮罩压成一块黑、点也点不到。 */
  [class*="_frame"]:not([class*="_frame"] *):not([data-sidebar-drawer]) {
    grid-template-columns: 56px minmax(0, 1fr) 0px !important;
  }
  [class*="_frame"]:not([data-sidebar-drawer]) > [class*="centerCol"] { grid-column: 2 !important; }
  /* 右列 dsh 0.1.5 起从 detailsCol 改名 rightbarCol,两个名字都钉住 */
  [class*="_frame"]:not([data-sidebar-drawer]) > [class*="detailsCol"],
  [class*="_frame"]:not([data-sidebar-drawer]) > [class*="rightbarCol"] { grid-column: 3 !important; }
  [class*="_frame"]:not([data-sidebar-drawer]) > [class*="sidebarCol"] {
    position: absolute !important;
    top: 0;
    bottom: 0;
    left: 0;
    width: 56px !important;
    z-index: 30 !important;
    transition: width 220ms ease, box-shadow 220ms ease;
  }
  [class*="_frame"]:not([data-sidebar-drawer]):not([data-sidebar-collapsed="true"]) > [class*="sidebarCol"] {
    width: min(300px, 84vw) !important;
    box-shadow: 0 10px 36px rgba(0, 0, 0, 0.24);
  }
  /* 抽屉下的内容压暗。指针不拦——收起由注入的脚本接管,拦了反而会在脚本
     未生效时把整页点死。 */
  [class*="_frame"]:not([class*="_frame"] *):not([data-sidebar-drawer])::after {
    content: '';
    position: absolute;
    inset: 0;
    z-index: 25;
    background: rgba(0, 0, 0, 0.28);
    opacity: 0;
    pointer-events: none;
    transition: opacity 220ms ease;
  }
  [class*="_frame"]:not([class*="_frame"] *):not([data-sidebar-drawer]):not([data-sidebar-collapsed="true"])::after { opacity: 1; }
  [class*="_frame"]:not([data-sidebar-drawer]) > [class*="_handle"] { display: none !important; }

  /* 侧栏收起时是图标条,「主机」按钮的文字跟着藏起来,和 dsh 自己的按钮一致 */
  [data-dsh-tether="hosts-label"] { display: none; }
  [class*="_frame"]:not([data-sidebar-collapsed="true"]) [data-dsh-tether="hosts-label"] { display: inline; }
  @media (prefers-reduced-motion: reduce) {
    [class*="_frame"]:not([data-sidebar-drawer]) > [class*="sidebarCol"],
    [class*="_frame"]:not([data-sidebar-drawer])::after { transition: none; }
  }

  /* 触摸时安卓 WebView 会按元素的 DOM 盒子刷一块蓝色高亮,方角、盖住圆角,
     和 dsh 自己的按下态叠在一起很脏。关掉它,按下反馈交给页面自己的样式。 */
  * { -webkit-tap-highlight-color: transparent; }
}`

// 抽屉遮罩只是画上去的,点它不会收起——那需要脚本。这段只做这一件事:
// 窄屏下点到抽屉外面就替用户按一次侧栏开关。
const tetherScript = `
(function () {
  var narrow = window.matchMedia('(max-width: 640px)')
  // 这一部分长在 dsh 界面里,语言就该跟 dsh 的设置走;它把当前语言写在 <html lang> 上
  function zhUi() { return /^zh/i.test(document.documentElement.lang || '') }
  function tx(zh, en) { return zhUi() ? zh : en }
  function langHeaders() { return { 'x-dsh-tether-lang': zhUi() ? 'zh' : 'en' } }

  // 发消息前先报「这条从手机还是电脑发出」(按会话)。dsh 服务端分不出请求来自哪个
  // 浏览器,只有发送端自己知道;电脑端插件据此只在手机正用着的会话里告诉 agent
  // 用户在小屏上。dsh 的一元 RPC 每次调用都现取 globalThis.fetch,包在这里即可;
  // 先等上报落地(最多 1.5 秒)再发原请求,保证 agent 组装上下文时已经知道来源。
  // 上报失败或超时都照常发消息,不拦用户。
  ;(function () {
    var nativeFetch = window.fetch
    if (typeof nativeFetch !== 'function') return
    var fromApp = !!window.__DSH_TETHER_APP__
    var PROMPT_SUFFIX = 'api/session/prompt'
    function findSessionId(value, depth) {
      if (!value || typeof value !== 'object' || depth > 6) return null
      if (typeof value.sessionId === 'string' && value.sessionId) return value.sessionId
      for (var key in value) {
        var found = findSessionId(value[key], depth + 1)
        if (found) return found
      }
      return null
    }
    window.fetch = function (input, init) {
      var args = arguments
      var sessionId = null
      try {
        var url = typeof input === 'string' ? input : (input && input.url) || ''
        var path = url.split('?')[0]
        if (path.slice(-PROMPT_SUFFIX.length) === PROMPT_SUFFIX && init && typeof init.body === 'string') {
          sessionId = findSessionId(JSON.parse(init.body), 0)
        }
      } catch (e) {}
      if (!sessionId) return nativeFetch.apply(window, args)
      var report = nativeFetch.call(window, '${PROMPT_ORIGIN_PATH}', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionId, phone: fromApp }),
      }).catch(function () {})
      var timeout = new Promise(function (resolve) { setTimeout(resolve, 1500) })
      return Promise.race([report, timeout]).then(function () { return nativeFetch.apply(window, args) })
    }
  })()

  document.addEventListener('pointerdown', function (event) {
    if (!narrow.matches) return
    var frame = document.querySelector('[class*="_frame"]')
    // dsh 0.2.2-rc 起自带抽屉,遮罩自己会点外收起;这里只补没有原生抽屉的旧版
    if (!frame || frame.hasAttribute('data-sidebar-drawer')) return
    // 抽屉开着才有「点外面收起来」可言;判据和样式那边同一个
    if (frame.getAttribute('data-sidebar-collapsed') === 'true') return
    var drawer = frame.querySelector(':scope > [class*="sidebarCol"]')
    if (!drawer || drawer.contains(event.target)) return
    var toggle = document.querySelector('button[aria-label*="侧边栏"], button[aria-label*="sidebar" i]')
    if (!toggle) return
    // 这一下只用来收抽屉,不该顺带点到底下的东西
    event.preventDefault()
    event.stopPropagation()
    toggle.click()
  }, true)

  // 「打开配置文件」会在宿主机桌面开编辑器,手机上按了毫无反应。窄屏下改成
  // 就地渲染文件内容——只读,想改仍然去电脑上改。
  // 色值/圆角/字重全部取自 dsh 自身的实测计算值,别在人家界面里插一块不一样的东西。
  // 窄屏铺满一屏,宽屏收成居中卡片——和 dsh 的弹窗一个做法。
  function viewer(title, body, error, extraFactory) {
    var dark = matchMedia('(prefers-color-scheme: dark)').matches
    var t = dark
      ? { fg: '#f9fafb', surface: '#2c2c2e', line: 'rgba(255,255,255,.12)', muted: '#adb2b8', danger: '#f5766b' }
      : { fg: '#0f1115', surface: '#ffffff', line: 'rgba(0,0,0,.1)', muted: '#81858c', danger: '#b42318' }

    var mask = document.createElement('div')
    mask.setAttribute('data-dsh-tether', 'viewer')
    mask.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;'
      + 'font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;color:' + t.fg + ';'
      + (narrow.matches ? 'background:' + t.surface : 'background:rgba(0,0,0,.32);padding:24px')

    var card = document.createElement('div')
    card.setAttribute('data-dsh-tether', 'card')
    card.setAttribute('role', 'dialog')
    card.setAttribute('aria-modal', 'true')
    card.style.cssText = 'display:flex;flex-direction:column;background:' + t.surface + ';'
      + (narrow.matches
        ? 'width:100%;height:100%'
        : 'width:min(620px,100%);max-height:min(70vh,720px);border-radius:16px;box-shadow:0 24px 64px rgba(0,0,0,.24)')

    var bar = document.createElement('div')
    bar.style.cssText = 'flex:none;display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid ' + t.line
    var name = document.createElement('div')
    name.style.cssText = 'flex:1;min-width:0;font-size:12px;color:' + t.muted
    name.textContent = title

    // dsh 的次要按钮就是这个样子:透明底 + 1px 描边 + 14 圆角 + 12px 常规字重
    var slim = 'flex:none;font:inherit;font-size:12px;font-weight:400;padding:5px 12px;border-radius:14px;'
      + 'border:1px solid ' + t.line + ';background:transparent;color:inherit;cursor:pointer'
    var copy = document.createElement('button')
    copy.textContent = tx('复制', 'Copy')
    copy.style.cssText = slim
    copy.addEventListener('click', function () {
      navigator.clipboard.writeText(body).then(
        function () { copy.textContent = tx('已复制', 'Copied') },
        function () { copy.textContent = tx('复制失败', 'Copy failed') },
      )
    })
    var close = document.createElement('button')
    close.textContent = tx('关闭', 'Close')
    close.style.cssText = slim
    close.addEventListener('click', function () { mask.remove() })
    bar.append(name)
    if (!error) bar.append(copy)
    bar.append(close)

    var pre = document.createElement('pre')
    pre.style.cssText = 'flex:1;margin:0;padding:16px;overflow:auto;white-space:pre-wrap;word-break:break-all;'
      + 'font:13px/1.8 ui-monospace,"SF Mono",Consolas,monospace' + (error ? ';color:' + t.danger : '')
    pre.textContent = error ? error : body

    card.append(bar, pre)
    if (extraFactory) card.append(extraFactory(t, slim))
    mask.append(card)
    // 宽屏点遮罩关闭,窄屏没有遮罩可点
    if (!narrow.matches) mask.addEventListener('click', function (e) { if (e.target === mask) mask.remove() })
    document.body.append(mask)
  }

  // 侧栏底部的 sidebar.footer.action 插槽:官方留给第三方放自己入口的位置。
  // 这里放「主机」按钮,点了让外层的手机客户端打开它自己的主机页。
  // 同一个按钮两种归宿:手机 App 里打开它自己的主机页;电脑浏览器/桌面端打开
  // 「连接手机」功能页(配对新手机、已配对设备、使用说明),好让用户换手机、
  // 加设备时有地方拿新配对码(否则只能去删 paired.json)。
  // 判据是「App 自己挂的标记」,不是「我在不在 iframe 里」:dsh 桌面端的插件界面
  // 同样跑在宿主的内嵌 frame 里,按 window.parent !== window 判会被当成手机 App,
  // 按钮变「我的电脑」、点了只往父窗口发一条消息——桌面端没有这条消息的监听者,
  // 按钮就是死的。标记拿不到一律按浏览器处理,打开功能页,至少点得动;
  // 0.1.24 及更早的 App 没有这个标记,在 App 里也会打开功能页(它自己的顶栏有
  // 「主机」入口,功能不丢)。
  var inApp = !!window.__DSH_TETHER_APP__
  // 标签页界面的 App 自己有「电脑」那一页(底部导航),从会话页返回就到,它另挂 __DSH_TETHER_NAV__ 说明这一点:
  // 这时侧栏里再放一颗「我的电脑」是多余的,不画。更早的 App 没有这个标记,按钮照旧。
  var appHasNav = !!window.__DSH_TETHER_NAV__

  // —— 「连接手机」功能页 ——
  // 侧栏按钮在浏览器 / 桌面端打开的是这一页。下面依次是:二维码编码器、这一页用到的令牌和部件、已配对手机列表、页面本身。
  var PAIRING_PATH = '${PAIRING_PATH}'
  var DEVICES_PATH = '${DEVICES_PATH}'

  // —— 二维码 ——
  // 自己画,不带依赖。字节模式、纠错级别 M、版本 1–10 里挑放得下的最小一个
  // (配对码 71 个字符落在版本 5,37×37)。返回 size×size 的 0/1 方阵,行在外、列在内;
  // 内容超过版本 10 的容量返回 null。方阵上另带 .version 和 .mask,核对时用。
  function qrMatrix(text) {
    var bytes = [], utf8 = unescape(encodeURIComponent(text)), i, j, k
    for (i = 0; i < utf8.length; i++) bytes.push(utf8.charCodeAt(i))
    var ECC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26]   // M 级:每块的纠错码字数
    var BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5]          // M 级:分成几块
    // 这个版本能放的全部比特(数据 + 纠错):总格数减去定位块、校正块、定时线、格式和版本信息
    function rawBits(v) {
      var n = (16 * v + 128) * v + 64
      if (v >= 2) { var a = Math.floor(v / 7) + 2; n -= (25 * a - 10) * a - 55; if (v >= 7) n -= 36 }
      return n
    }
    var ver = 0, cap = 0
    for (var v = 1; v <= 10 && !ver; v++) {
      cap = Math.floor(rawBits(v) / 8) - ECC[v] * BLOCKS[v]
      if (Math.ceil((4 + (v < 10 ? 8 : 16) + bytes.length * 8) / 8) <= cap) ver = v
    }
    if (!ver) return null
    var size = ver * 4 + 17

    // 数据码字:模式 0100 + 长度 + 字节 + 终止符,补齐到整字节,再用 EC / 11 交替填满
    var bits = []
    function put(value, len) { for (var n = len - 1; n >= 0; n--) bits.push((value >>> n) & 1) }
    put(4, 4); put(bytes.length, ver < 10 ? 8 : 16)
    for (i = 0; i < bytes.length; i++) put(bytes[i], 8)
    put(0, Math.min(4, cap * 8 - bits.length))
    put(0, (8 - bits.length % 8) % 8)
    for (var pad = 0xEC; bits.length < cap * 8; pad ^= 0xEC ^ 0x11) put(pad, 8)
    var data = []
    for (i = 0; i < bits.length; i += 8) { var b = 0; for (j = 0; j < 8; j++) b = (b << 1) | bits[i + j]; data.push(b) }

    // 纠错码字:GF(256)(本原多项式 0x11D)上的 Reed-Solomon,按块算
    function mul(x, y) { var z = 0; for (var n = 7; n >= 0; n--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> n) & 1) * x } return z }
    var ecLen = ECC[ver], gen = [], root = 1
    for (i = 0; i < ecLen - 1; i++) gen.push(0)
    gen.push(1)
    for (i = 0; i < ecLen; i++) {
      for (j = 0; j < ecLen; j++) { gen[j] = mul(gen[j], root); if (j + 1 < ecLen) gen[j] ^= gen[j + 1] }
      root = mul(root, 2)
    }
    function remainder(block) {
      var rem = [], n
      for (n = 0; n < ecLen; n++) rem.push(0)
      for (var a = 0; a < block.length; a++) {
        var f = block[a] ^ rem.shift(); rem.push(0)
        for (n = 0; n < ecLen; n++) rem[n] ^= mul(gen[n], f)
      }
      return rem
    }
    // 分块(后面几块可能多一个字节),再按「各块第 1 个、各块第 2 个……」交错排,纠错码字同样交错跟在后面
    var nb = BLOCKS[ver], total = Math.floor(rawBits(ver) / 8), shortLen = Math.floor(total / nb) - ecLen, nShort = nb - total % nb
    var blocks = [], eccs = [], at = 0
    for (i = 0; i < nb; i++) {
      var len = shortLen + (i < nShort ? 0 : 1), blk = data.slice(at, at + len)
      at += len; blocks.push(blk); eccs.push(remainder(blk))
    }
    var stream = []
    for (i = 0; i <= shortLen; i++) for (j = 0; j < nb; j++) if (i < blocks[j].length) stream.push(blocks[j][i])
    for (i = 0; i < ecLen; i++) for (j = 0; j < nb; j++) stream.push(eccs[j][i])

    // 方阵。fn 标出不放数据的格子(定位块、定时线、校正块、格式和版本信息)
    var m = [], fn = []
    for (i = 0; i < size; i++) { m.push([]); fn.push([]); for (j = 0; j < size; j++) { m[i].push(0); fn[i].push(0) } }
    function set(x, y, dark) { m[y][x] = dark ? 1 : 0; fn[y][x] = 1 }
    for (i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0) }
    function finder(cx, cy) {   // 连同外面那一圈白边
      for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) {
        var d = Math.max(Math.abs(dx), Math.abs(dy)), x = cx + dx, y = cy + dy
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4)
      }
    }
    finder(3, 3); finder(size - 4, 3); finder(3, size - 4)
    var pos = []
    if (ver > 1) {
      var count = Math.floor(ver / 7) + 2, step = Math.ceil((ver * 4 + 4) / (count * 2 - 2)) * 2
      pos = [6]
      for (var p = size - 7; pos.length < count; p -= step) pos.splice(1, 0, p)
    }
    for (i = 0; i < pos.length; i++) for (j = 0; j < pos.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === pos.length - 1) || (i === pos.length - 1 && j === 0)) continue   // 那三处是定位块
      for (var ay = -2; ay <= 2; ay++) for (var ax = -2; ax <= 2; ax++) set(pos[i] + ax, pos[j] + ay, Math.max(Math.abs(ax), Math.abs(ay)) !== 1)
    }
    // 格式信息:纠错级别(M 是 00)+ 掩码编号,BCH(15,5) 保护,两处各放一份
    function format(mask) {
      var rem = mask, n
      for (n = 0; n < 10; n++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
      var f = ((mask << 10) | rem) ^ 0x5412
      function bit(q) { return (f >>> q) & 1 }
      for (n = 0; n <= 5; n++) set(8, n, bit(n))
      set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8))
      for (n = 9; n < 15; n++) set(14 - n, 8, bit(n))
      for (n = 0; n < 8; n++) set(size - 1 - n, 8, bit(n))
      for (n = 8; n < 15; n++) set(8, size - 15 + n, bit(n))
      set(8, size - 8, 1)
    }
    format(0)   // 先占位,选定掩码后再写真的
    if (ver >= 7) {   // 版本信息:BCH(18,6),右上、左下各一份
      var vr = ver
      for (i = 0; i < 12; i++) vr = (vr << 1) ^ ((vr >>> 11) * 0x1F25)
      var vb = (ver << 12) | vr
      for (i = 0; i < 18; i++) { var c = (vb >>> i) & 1, col = size - 11 + i % 3, row = Math.floor(i / 3); set(col, row, c); set(row, col, c) }
    }
    // 数据从右下角开始,两列一组蛇形往上往下走,跳过上面那些格子
    k = 0
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5
      for (var vert = 0; vert < size; vert++) for (j = 0; j < 2; j++) {
        var x = right - j, up = ((right + 1) & 2) === 0, y = up ? size - 1 - vert : vert
        if (!fn[y][x] && k < stream.length * 8) { m[y][x] = (stream[k >>> 3] >>> (7 - (k & 7))) & 1; k++ }
      }
    }
    // 掩码:八种都试一遍,按规范的四条罚分取最小的。同一种掩码套两次等于没套
    function masked(mask) {
      for (var y = 0; y < size; y++) for (var x = 0; x < size; x++) {
        if (fn[y][x]) continue
        var hit = mask === 0 ? (x + y) % 2 === 0 : mask === 1 ? y % 2 === 0 : mask === 2 ? x % 3 === 0 : mask === 3 ? (x + y) % 3 === 0
          : mask === 4 ? (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0 : mask === 5 ? x * y % 2 + x * y % 3 === 0
          : mask === 6 ? (x * y % 2 + x * y % 3) % 2 === 0 : ((x + y) % 2 + x * y % 3) % 2 === 0
        if (hit) m[y][x] ^= 1
      }
    }
    function penalty() {
      var score = 0, dark = 0, x, y
      for (var dir = 0; dir < 2; dir++) for (var a = 0; a < size; a++) {
        var line = []
        for (var q = 0; q < size; q++) line.push(dir ? m[q][a] : m[a][q])
        var run = 1
        for (q = 1; q <= size; q++) {   // 连着五个以上同色
          if (q < size && line[q] === line[q - 1]) run++
          else { if (run >= 5) score += run - 2; run = 1 }
        }
        var str = line.join('')   // 长得像定位块的 1:1:3:1:1,一侧还带四个白
        for (q = 0; q + 11 <= size; q++) { var seg = str.substr(q, 11); if (seg === '10111010000' || seg === '00001011101') score += 40 }
      }
      for (y = 0; y < size - 1; y++) for (x = 0; x < size - 1; x++) {   // 2×2 同色
        var c = m[y][x]
        if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) score += 3
      }
      for (y = 0; y < size; y++) for (x = 0; x < size; x++) dark += m[y][x]
      return score + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10   // 黑白比例偏离一半
    }
    var best = 0, bestScore = Infinity
    for (var mk = 0; mk < 8; mk++) {
      masked(mk); format(mk)
      var sc = penalty()
      if (sc < bestScore) { bestScore = sc; best = mk }
      masked(mk)
    }
    masked(best); format(best)
    m.version = ver; m.mask = best
    return m
  }

  // 方阵画成 SVG:一行里连着的黑格并成一条,四周留 quiet 格白边(规范要 4 格)。固定黑白,不跟主题
  function qrSvg(matrix, quiet) {
    var n = matrix.length, d = ''
    for (var y = 0; y < n; y++) for (var x = 0; x < n; x++) {
      if (!matrix[y][x]) continue
      var w = 1
      while (x + w < n && matrix[y][x + w]) w++
      d += 'M' + (x + quiet) + ' ' + (y + quiet) + 'h' + w + 'v1h-' + w + 'z'
      x += w - 1
    }
    var full = n + quiet * 2
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('viewBox', '0 0 ' + full + ' ' + full)
    svg.setAttribute('shape-rendering', 'crispEdges')
    svg.style.cssText = 'display:block;width:100%;height:100%'
    var path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('fill', '#000')
    path.setAttribute('d', d)
    svg.appendChild(path)
    return svg
  }

  // 「连接手机」这一页和手机 App 是同一副样子:令牌照抄 app/ui/style.css 的 :root,部件也是 App 里那几样
  // (灰底上的白卡片分组、黑色主卡、药丸按钮、图标块)。电脑上这一页和手机上「添加电脑」是同一件事的两头,
  // 摆在一起要认得出是一家的。只读配置文件的 viewer 不在此列,它仍旧照 dsh 自己弹窗的样子。
  // 写法没变:DOM API + 内联样式,不往 dsh 页面里加样式表;会动的东西(光晕呼吸、状态点闪)走 element.animate。
  var TETHER_FONT = '-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif'
  var TETHER_MONO = 'ui-monospace,"SF Mono",Consolas,monospace'
  var ICON_PHONE = '<rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M11 18h2"/>'
  var ICON_ALERT = '<circle cx="12" cy="12" r="9.5"/><path d="M12 7.5v5.5M12 16.5h.01"/>'
  function lineIcon(paths, size) {
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"'
      + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>'
  }

  // 这一页用到的令牌和几样现成部件
  function pairingKit() {
    var dark = matchMedia('(prefers-color-scheme: dark)').matches
    var t = dark
      ? { dark: true, page: '#151517', card: '#222224', text: '#f9fafb', muted: '#adb2b8', soft: '#353638', line: 'rgba(255,255,255,.1)',
          shadow: 'none', ok: '#3ddc97', danger: '#f5766b' }
      : { dark: false, page: '#f6f7f9', card: '#ffffff', text: '#0f1115', muted: '#81858c', soft: '#f5f6f7', line: 'rgba(0,0,0,.08)',
          shadow: '0 1px 2px rgba(15,17,21,.04),0 4px 16px rgba(15,17,21,.04)', ok: '#12805c', danger: '#b42318' }
    // 按钮的手感:鼠标移上去暗一点,按下去再暗一点(内联样式写不了 :hover / :active)
    function feel(node) {
      function set(level) { node.style.filter = level && !node.disabled ? 'brightness(' + level + ')' : '' }
      node.addEventListener('pointerenter', function () { set(.95) })
      node.addEventListener('pointerleave', function () { set(0) })
      node.addEventListener('pointerdown', function () { set(.88) })
      node.addEventListener('pointerup', function () { set(.95) })
      node.addEventListener('pointercancel', function () { set(0) })
    }
    function el(tag, css, text) {
      var node = document.createElement(tag)
      if (tag === 'button') { node.type = 'button'; feel(node) }
      if (css) node.style.cssText = css
      if (text !== undefined) node.textContent = text
      return node
    }
    return {
      t: t,
      el: el,
      // 药丸按钮:App 里「连接」「复制」那一颗
      pill: 'flex:none;display:inline-flex;align-items:center;justify-content:center;height:34px;margin:0;padding:0 14px;border:0;border-radius:999px;'
        + 'font:inherit;font-size:14px;font-weight:600;white-space:nowrap;cursor:pointer;color:' + t.text + ';background:' + t.soft,
      // 分组:灰色小标题 + 一张白卡,卡里一行一行用细线隔开
      groupTitle: function (text) { return el('div', 'margin:24px 4px 8px;font-size:13px;font-weight:600;line-height:1.4;color:' + t.muted, text) },
      group: function () { return el('div', 'overflow:hidden;border:1px solid ' + t.line + ';border-radius:16px;background:' + t.card + ';box-shadow:' + t.shadow) },
      row: function (first) { return el('div', 'display:flex;align-items:center;gap:12px;padding:12px 14px' + (first ? '' : ';border-top:1px solid ' + t.line)) },
      tile: function (html) {
        var node = el('span', 'flex:none;display:grid;place-items:center;width:34px;height:34px;border-radius:10px;font-size:14px;font-weight:600;'
          + 'background:' + t.soft + ';color:' + t.text)
        node.innerHTML = html
        return node
      },
      title: function (text) { return el('div', 'font-size:15px;font-weight:500;line-height:1.35;overflow-wrap:anywhere', text) },
      sub: function (text) { return el('div', 'margin-top:2px;font-size:12.5px;line-height:1.35;overflow-wrap:anywhere;color:' + t.muted, text) },
    }
  }

  // 已配对手机列表。白名单每条都持有访问权,而手机重装 App 会换身份密钥,
  // 旧条目就此变成没人认识的常驻凭证——这里是撤销它们的地方。
  // hook 可不传;传了就往上面挂一个 update(devices),外面拿到新列表时用它重画
  function devicesBlock(k, hook) {
    var t = k.t, el = k.el
    var box = el('div', 'min-width:0')
    var list = k.group()
    box.append(k.groupTitle(tx('已配对的手机', 'Paired phones')), list)

    // 只有一句话的一行:读取中、读取失败、一台都没有
    function note(text, color) {
      list.textContent = ''
      var row = k.row(true)
      var icon = k.tile(lineIcon(ICON_PHONE, 18))
      icon.style.color = t.muted
      row.append(icon, el('div', 'flex:1;min-width:0;font-size:15px;line-height:1.35;overflow-wrap:anywhere;color:' + (color || t.muted), text))
      list.append(row)
    }

    function render(devices) {
      if (!devices.length) { note(tx('还没有配对过的手机', 'No phone paired yet')); return }
      list.textContent = ''
      devices.forEach(function (d, i) {
        var row = k.row(i === 0)
        var body = el('div', 'flex:1;min-width:0')
        var name = el('div', 'font-size:15px;font-weight:500;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', d.name)
        name.title = d.name
        // 名字下面一行:在不在线 + 身份的头八位(两台同名的手机靠它分)
        var sub = el('div', 'display:flex;align-items:center;margin-top:2px;font-size:12.5px;line-height:1.35;white-space:nowrap;color:' + t.muted)
        var dot = el('span', 'flex:none;width:7px;height:7px;margin-right:6px;border-radius:50%;background:' + (d.online ? t.ok : t.muted))
        var live = el('span', d.online ? 'color:' + t.ok : '', d.online ? tx('在线', 'Online') : tx('离线', 'Offline'))
        var idTag = el('span', 'font-family:' + TETHER_MONO, d.id.slice(0, 8))
        sub.append(dot, live, el('span', 'margin:0 5px', '·'), idTag)
        body.append(name, sub)
        // 不用原生 confirm:第一下改文案,第二下才真删
        var drop = el('button', k.pill, tx('移除', 'Remove'))
        var armed = false
        drop.addEventListener('click', function () {
          if (!armed) {
            armed = true
            drop.textContent = tx('确认移除?', 'Remove it?')
            drop.style.color = t.danger
            setTimeout(function () {
              if (!armed) return
              armed = false
              drop.textContent = tx('移除', 'Remove')
              drop.style.color = t.text
            }, 4000)
            return
          }
          drop.disabled = true
          drop.textContent = tx('移除中', 'Removing')
          fetch(DEVICES_PATH, {
            method: 'POST',
            headers: Object.assign({ 'content-type': 'application/json' }, langHeaders()),
            body: JSON.stringify({ id: d.id }),
          })
            .then(function (r) { return r.ok ? r.json() : r.text().then(function (x) { throw new Error(x) }) })
            .then(function (x) { render(x.devices) })
            .catch(function (e) {
              drop.disabled = false
              drop.textContent = tx('移除失败', 'Removal failed')
              console.error('[dsh-tether] ' + tx('移除设备失败', 'could not remove the device'), e)
            })
        })
        row.append(k.tile(lineIcon(ICON_PHONE, 18)), body, drop)
        list.append(row)
      })
    }
    if (hook) hook.update = render

    note(tx('读取中…', 'Loading…'))
    fetch(DEVICES_PATH, { headers: langHeaders() })
      .then(function (r) { return r.ok ? r.json() : r.text().then(function (x) { throw new Error(x) }) })
      .then(function (x) { render(x.devices) })
      .catch(function (e) { note(tx('读取失败: ', 'Loading failed: ') + (e && e.message ? e.message : e), t.danger) })
    return box
  }

  // —— 「连接手机」功能页 ——
  // 标题 + 一张黑色主卡(二维码、配对码、还剩多久)+ 两组白卡(已配对的手机、使用说明)。
  // 二维码和那行配对码是同一串内容:手机 App 里「添加电脑」选「二维码」就扫它,选「配对码」就粘贴那一行。
  // 窄屏铺满一屏、从上往下排;宽屏是居中的弹窗(点遮罩关闭),主卡里码在左字在右,两组白卡并排。
  // host 给了就把内容直接画进它里面(dsh 设置里「手机远程」那一页),不给就是自己盖一层弹窗(老路:
  // 设置里那一页没挂上时,侧栏按钮点开的就是它)。两种样子画的是同一份内容,返回收场用的函数
  function showPairing(host) {
    var inline = !!host
    var old = inline ? null : document.querySelector('[data-dsh-tether="viewer"]')
    if (old && old.dshTetherClose) old.dshTetherClose(true)
    var k = pairingKit(), t = k.t, el = k.el
    // 画在设置页里时,宽窄看的是那一页给的宽度,不是整个窗口
    var wide = inline ? host.getBoundingClientRect().width >= 560 : !narrow.matches
    var calm = matchMedia('(prefers-reduced-motion: reduce)').matches

    var mask = el('div', 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;'
      + 'font:16px/1.35 ' + TETHER_FONT + ';color:' + t.text + ';'
      + (wide ? 'padding:24px;background:rgba(0,0,0,' + (t.dark ? '.55' : '.35') + ')' : 'background:' + t.page))
    mask.setAttribute('data-dsh-tether', 'viewer')

    var card = el('div', 'display:flex;flex-direction:column;background:' + t.page + ';'
      + (wide
        ? 'width:min(760px,100%);max-height:min(88vh,780px);overflow:hidden;border-radius:28px;'
          + 'box-shadow:0 24px 64px rgba(0,0,0,.28)' + (t.dark ? ',0 0 0 1px rgba(255,255,255,.1)' : '')
        : 'width:100%;height:100%'))
    card.setAttribute('data-dsh-tether', 'card')
    card.setAttribute('role', 'dialog')
    card.setAttribute('aria-modal', 'true')
    card.setAttribute('aria-label', tx('连接手机', 'Connect a phone'))

    var timers = { tick: null, poll: null }
    var closed = false
    // now 为 true 时不放退场(被新开的一页顶掉的时候)
    function closeAll(now) {
      if (closed) return
      closed = true
      if (timers.tick !== null) clearInterval(timers.tick)
      if (timers.poll !== null) clearInterval(timers.poll)
      if (inline) { body.remove(); return }
      if (now === true || calm || !mask.animate) { mask.remove(); return }
      mask.style.pointerEvents = 'none'
      mask.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: 'ease-in', fill: 'forwards' }).onfinish = function () { mask.remove() }
    }
    mask.dshTetherClose = closeAll

    // 窄屏下内容最宽 520,和 App 的页面一个宽度
    var column = wide ? '' : 'box-sizing:border-box;width:100%;max-width:520px;margin:0 auto;'
    var bar = el('div', column + 'flex:none;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:' + (wide ? '22px 24px 0' : '16px 16px 0'))
    var name = el('div', 'min-width:0;margin:0 2px;font-size:26px;font-weight:700;line-height:1.3', tx('连接手机', 'Connect a phone'))
    // 直接放在灰底上的按钮:白底加一圈细线才看得出是按钮
    var close = el('button', k.pill + ';background:' + t.card + ';box-shadow:inset 0 0 0 1px ' + t.line, tx('关闭', 'Close'))
    close.addEventListener('click', closeAll)
    bar.append(name, close)

    var body = inline
      ? el('div', 'box-sizing:border-box;width:100%;max-width:760px;min-width:0;font:16px/1.35 ' + TETHER_FONT + ';color:' + t.text)
      : el('div', column + 'flex:1;min-height:0;overflow-y:auto;padding:' + (wide ? '14px 24px 24px' : '14px 16px 24px'))
    if (inline) body.setAttribute('data-dsh-tether', 'settings-page')

    // —— 主卡 ——
    // 和 App 里那张黑卡同一种材质:右上角一团光 + 点阵,光跟着状态走。黑卡在深色浅色下都是黑的
    //   wait 等手机来配:淡淡的白光,和 App「添加电脑」页头那张卡一样
    //   ok   配上了:绿光,和 App「电脑」页连着时一样
    //   off  码失效 / 没拿到:灰,光压暗
    // s 是光的强弱,rim 是卡片上沿那道亮边,halo 是卡片底下透出来的光,text 是状态那行字的颜色
    var TONE = {
      wait: { c: [255, 255, 255], s: .28, rim: .14, halo: 'rgba(15,17,21,.5)', text: '#c5cad2' },
      ok: { c: [61, 220, 151], s: 1, rim: .55, halo: 'rgba(61,220,151,.45)', text: '#3ddc97' },
      off: { c: [107, 112, 120], s: 1, rim: .55, halo: 'rgba(107,112,120,.45)', text: 'rgba(255,255,255,.55)' },
    }
    function rgba(c, a) { return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')' }
    var hero = el('div', 'position:relative;isolation:isolate;overflow:hidden;display:flex;padding:18px;border-radius:24px;background:#0f1115;color:#fff;'
      + (wide ? 'gap:20px' : 'flex-direction:column;align-items:flex-start;gap:16px'))
    var layer = 'position:absolute;inset:0;z-index:-1;pointer-events:none;transition:opacity .48s'
    var glow = el('div', layer)
    var fade = 'radial-gradient(322px 195px at 100% 0%,rgba(0,0,0,.9) 0%,rgba(0,0,0,.35) 45%,transparent 80%)'
    var dots = el('div', layer + ';background-size:16px 16px;-webkit-mask-image:' + fade + ';mask-image:' + fade)
    hero.append(glow, dots)

    // 一直循环的小动画(系统开了「减少动态效果」就不放)
    var loops = {}
    function loop(key, node, on, frames, ms) {
      if (on && !loops[key] && !calm && node.animate) loops[key] = node.animate(frames, { duration: ms, iterations: Infinity, easing: 'ease-in-out' })
      if (!on && loops[key]) { loops[key].cancel(); delete loops[key] }
    }
    var BLINK = [{ opacity: 1 }, { opacity: .35 }, { opacity: 1 }]

    // 二维码永远是白底黑码,四周的白边画在码里;180px 正好每格 4px
    var qrTile = el('div', 'flex:none;position:relative;width:180px;height:180px;overflow:hidden;border-radius:16px;transition:background .22s')
    qrTile.setAttribute('role', 'img')
    var qrArt = el('div', 'position:absolute;inset:0;transition:opacity .22s,filter .22s')
    // 盖在这一格上的图:配上了画一个勾,没拿到码画一个叹号
    var qrCover = el('div', 'position:absolute;inset:0;display:none;align-items:center;justify-content:center;color:rgba(255,255,255,.55)')
    qrTile.append(qrArt, qrCover)

    var side = el('div', 'min-width:0;display:flex;flex-direction:column;' + (wide ? 'flex:1 1 0' : 'width:100%'))
    var label = el('div', 'font-size:13px;line-height:1.5;opacity:.6')
    // 配对码那一行:中间省略,头和尾(连同 # 后面那六位数)一直看得到——手机确认配对时显示的也是这两段
    var field = el('div', 'display:flex;align-items:center;height:44px;margin-top:6px;padding:0 14px;border-radius:12px;white-space:nowrap;'
      + 'font:500 14px/1.4 ' + TETHER_MONO + ';background:rgba(255,255,255,.1);box-shadow:inset 0 0 0 1px rgba(255,255,255,.08);transition:color .22s')
    var head = el('span', 'flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis')
    var tail = el('span', 'flex:none')
    field.append(head, tail)
    // 配上之后这一格改放那台手机的名字
    var doneName = el('div', 'display:none;margin-top:2px;font-size:24px;font-weight:700;line-height:1.3;letter-spacing:-.01em;overflow-wrap:anywhere')
    // 状态那一行:一个点 + 一句话;数字等宽,倒计时一秒一跳时这一行不抖
    var state = el('div', 'display:flex;align-items:center;margin-top:10px;font-size:14px;line-height:1.5;font-variant-numeric:tabular-nums;transition:color .22s')
    var dot = el('span', 'flex:none;width:7px;height:7px;margin:0 10px 0 4px;border-radius:50%')
    var stateText = el('span', 'min-width:0')
    state.append(dot, stateText)
    // 没拿到配对码的原因:一整句,另起一行
    var detail = el('div', 'display:none;margin-top:8px;font-size:13px;line-height:1.5;overflow-wrap:anywhere;color:rgba(255,255,255,.55)')
    var acts = el('div', 'display:flex;gap:10px;margin-top:auto;padding-top:16px')
    // 主卡上的按钮:白底黑字是眼下该按的那一颗,半透明的是另一条路
    var heroBtn = 'flex:1 1 0;min-width:0;height:48px;margin:0;padding:0 16px;border:0;border-radius:14px;font:inherit;font-size:16px;font-weight:650;white-space:nowrap;cursor:pointer;'
    var heroGo = heroBtn + 'background:#fff;color:#0f1115'
    var heroAlt = heroBtn + 'background:rgba(255,255,255,.1);box-shadow:inset 0 0 0 1px rgba(255,255,255,.14);color:#fff'
    var copy = el('button')
    copy.addEventListener('click', function () {
      if (!pairingValue) return
      navigator.clipboard.writeText(pairingValue).then(
        function () { copy.textContent = tx('已复制', 'Copied') },
        function () { copy.textContent = tx('复制失败', 'Copy failed') },
      )
      setTimeout(function () { copy.textContent = tx('复制', 'Copy') }, 1500)
    })
    var refresh = el('button')
    refresh.addEventListener('click', fetchPairing)
    acts.append(copy, refresh)
    side.append(label, field, doneName, state, detail, acts)
    hero.append(qrTile, side)

    // 这张卡的五个样子:
    //   loading 正在向 sidecar 要配对码 → ready 码和那一行都摆出来,倒计时在走
    //   expired 过了有效期(默认十分钟):码糊掉、那一行划掉,只剩「重新获取」
    //   failed  没要到(sidecar 不在了、五秒没回):写出原因,只剩「重试」
    //   done    有手机用这个码配上了:配对窗口已经随之关闭,这里换成那台手机的名字和它在不在线
    var pairingValue = null
    var expiresAt = 0
    var known = null      // 开这个配对窗口时已有的设备;之后列表里多出来的那台就是刚配上的
    var paired = null     // 刚配上的那一台
    var current = ''
    function setState(next, info) {
      var live = next === 'ready', dead = next === 'expired'
      var tone = next === 'done' ? (info.online ? 'ok' : 'off') : dead || next === 'failed' ? 'off' : 'wait'
      var look = TONE[tone], c = look.c, s = look.s, dim = tone === 'off'

      hero.style.boxShadow = 'inset 0 1px 0 ' + rgba(c, look.rim) + ',0 10px 30px -12px ' + look.halo
      glow.style.background = 'radial-gradient(250px 150px at calc(100% - 29px) 10px,' + rgba(c, .85 * s) + ' 0%,' + rgba(c, .4 * s) + ' 30%,transparent 70%),'
        + 'radial-gradient(394px 220px at 100% 0%,' + rgba(c, .3 * s) + ' 0%,transparent 75%),'
        + 'radial-gradient(250px 134px at 0% 100%,' + rgba(c, .22 * s) + ',transparent 70%)'
      glow.style.opacity = dim ? '.35' : '1'
      // 点阵的颜色:光的颜色兑三成白
      dots.style.backgroundImage = 'radial-gradient(' + rgba([Math.round(c[0] * .7 + 76.5), Math.round(c[1] * .7 + 76.5), Math.round(c[2] * .7 + 76.5)], s < 1 ? .5 : 1) + ' 1.1px,transparent 1.6px)'
      dots.style.opacity = dim ? '.5' : '1'
      loop('breath', glow, !dim, [{ opacity: 1, transform: 'scale(1)' }, { opacity: .75, transform: 'scale(1.04)' }, { opacity: 1, transform: 'scale(1)' }], 4000)

      qrTile.setAttribute('aria-label', live ? tx('配对二维码', 'Pairing QR code') : '')
      qrTile.style.background = live ? '#fff' : 'rgba(255,255,255,.1)'
      if (!live && !dead) qrArt.textContent = ''
      // 失效的码留一个影子在原处:反成白的、糊掉,扫不出来
      qrArt.style.filter = dead ? 'invert(1) blur(5px)' : 'none'
      qrArt.style.opacity = dead ? '.3' : '1'
      qrCover.style.display = next === 'done' || next === 'failed' ? 'flex' : 'none'
      qrCover.innerHTML = next === 'failed' ? lineIcon(ICON_ALERT, 44) : next !== 'done' ? ''
        : '<svg width="76" height="76" viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="20" fill="#3ddc97"/>'
          + '<path d="M12 20.5l5.5 5.5L28.5 15" fill="none" stroke="#0f1115" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="30"/></svg>'
      if (next === 'done' && current !== 'done' && !calm && qrCover.animate) {   // 勾弹出来,那一笔跟着画上
        qrCover.firstChild.animate([{ transform: 'scale(.5)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 500, easing: 'cubic-bezier(.2,1.4,.3,1)' })
        qrCover.querySelector('path').animate([{ strokeDashoffset: 30 }, { strokeDashoffset: 30, offset: .3 }, { strokeDashoffset: 0 }], { duration: 650, easing: 'ease-out' })
      }
      loop('pulse', qrTile, next === 'loading', [{ opacity: 1 }, { opacity: .5 }, { opacity: 1 }], 1200)

      label.textContent = next === 'done' ? tx('已配对', 'Paired') : tx('配对码', 'Pairing code')
      field.style.display = next === 'done' || next === 'failed' ? 'none' : 'flex'
      field.style.color = live ? '#fff' : 'rgba(255,255,255,.45)'
      field.style.textDecoration = dead ? 'line-through' : 'none'
      if (next === 'loading') { head.textContent = ''; tail.textContent = ''; field.title = '' }
      doneName.style.display = next === 'done' ? 'block' : 'none'
      if (next === 'done') doneName.textContent = info.name

      state.style.color = look.text
      state.style.marginTop = next === 'done' ? '6px' : '10px'
      dot.style.background = look.text
      dot.style.boxShadow = '0 0 0 4px ' + rgba(c, .25)
      loop('blink', dot, tone === 'wait', BLINK, 1200)
      if (next === 'loading') stateText.textContent = tx('正在获取', 'Fetching')
      if (dead) stateText.textContent = tx('已失效', 'Expired')
      if (next === 'failed') stateText.textContent = tx('获取失败', 'Couldn’t get a code')
      if (next === 'done') stateText.textContent = info.online ? tx('在线', 'Online') : tx('离线', 'Offline')
      detail.style.display = next === 'failed' ? 'block' : 'none'
      detail.textContent = next === 'failed' ? info : ''

      var both = live || next === 'loading'
      copy.textContent = tx('复制', 'Copy')
      copy.disabled = !live
      copy.style.cssText = heroGo + (both ? '' : ';display:none') + (live ? '' : ';opacity:.45;cursor:default')
      refresh.textContent = next === 'done' ? tx('再配一台', 'Pair another') : next === 'failed' ? tx('重试', 'Try again') : tx('重新获取', 'Refresh')
      refresh.disabled = next === 'loading'
      refresh.style.cssText = (dead || next === 'failed' ? heroGo : heroAlt) + (next === 'loading' ? ';opacity:.45;cursor:default' : '')
      current = next
    }

    function countdown() {
      var left = Math.max(0, Math.round((expiresAt - Date.now()) / 1000))
      if (left === 0) {
        clearInterval(timers.tick)
        timers.tick = null
        pairingValue = null
        setState('expired')
        return
      }
      var clock = Math.floor(left / 60) + ':' + ('0' + (left % 60)).slice(-2)
      stateText.textContent = tx('等待配对 · ' + clock + ' 后失效', 'Waiting · expires in ' + clock)
    }
    function fetchPairing() {
      pairingValue = null
      known = null
      paired = null
      if (timers.tick !== null) { clearInterval(timers.tick); timers.tick = null }
      setState('loading')
      fetch(PAIRING_PATH, { headers: langHeaders() })
        .then(function (r) { return r.ok ? r.json() : r.text().then(function (x) { throw new Error(x) }) })
        .then(function (d) {
          if (closed) return
          pairingValue = d.pairingString
          expiresAt = Date.now() + d.expiresInSec * 1000
          setState('ready')
          // 尾巴那一段:身份的末四位 + # + 六位数;万一格式变了、找不到 #,就留最后六个字符
          var cut = d.pairingString.lastIndexOf('#')
          var keep = cut > 4 ? d.pairingString.length - cut + 4 : 6
          head.textContent = d.pairingString.slice(0, -keep)
          tail.textContent = d.pairingString.slice(-keep)
          field.title = d.pairingString
          var matrix = qrMatrix(d.pairingString)
          qrArt.textContent = ''
          if (matrix) qrArt.append(qrSvg(matrix, 4))
          countdown()
          if (pairingValue) timers.tick = setInterval(countdown, 1000)
          checkDevices()   // 窗口一开就记下此刻的列表,之后多出来的才算新配上的
        })
        .catch(function (e) { if (!closed) setState('failed', e && e.message ? e.message : String(e)) })
    }

    // —— 已配对设备 ——(名称、在线状态、两步移除)
    // 这一页开着的时候每两秒看一眼列表:在线状态跟着变;配对窗口开着时列表里多出一台,就是手机那边配上了
    var hook = {}
    var devices = devicesBlock(k, hook)
    var lastList = ''
    function checkDevices() {
      fetch(DEVICES_PATH, { headers: langHeaders() })
        .then(function (r) { return r.ok ? r.json() : null })
        .then(function (x) {
          if (!x || closed) return
          var ids = x.devices.map(function (d) { return d.id })
          if (known === null) known = ids
          var fresh = x.devices.filter(function (d) { return known.indexOf(d.id) === -1 })
          if (pairingValue && fresh.length) {
            if (timers.tick !== null) { clearInterval(timers.tick); timers.tick = null }
            pairingValue = null
            paired = fresh[0]
            setState('done', paired)
          } else if (paired) {
            // 刚配上的那台:主卡上的在线状态跟着列表走;它要是被移除了,主卡回到配对码
            var mine = x.devices.filter(function (d) { return d.id === paired.id })[0]
            if (!mine) fetchPairing()
            else if (mine.online !== paired.online || mine.name !== paired.name) { paired = mine; setState('done', mine) }
          }
          // 列表没变就不重画:重画会把「确认移除?」那一下打回去
          var now = JSON.stringify(x.devices)
          if (now !== lastList) { lastList = now; hook.update(x.devices) }
        })
        .catch(function () {})
    }
    timers.poll = setInterval(checkDevices, 2000)

    // —— 使用说明 ——(每一步一行:序号、做什么、补一句细节)
    var guideBox = el('div', 'min-width:0')
    var guide = k.group()
    guideBox.append(k.groupTitle(tx('使用说明', 'How it works')), guide)
    var steps = [
      [tx('在手机上安装 DSH Tether', 'Install DSH Tether on your phone'), 'github.com/zexadev/dsh-tether'],
      [tx('App 里点「添加电脑」', 'In the app, tap “Add a computer”'), tx('扫上面的二维码，或粘贴配对码', 'Scan the QR code above or paste the code')],
      [tx('配对后就能在手机上用 dsh', 'Then use dsh from your phone'), tx('审批请求会以通知送到手机', 'Approval requests arrive as phone notifications')],
    ]
    for (var i = 0; i < steps.length; i++) {
      var step = k.row(i === 0)
      var text = el('div', 'flex:1;min-width:0')
      text.append(k.title(steps[i][0]), k.sub(steps[i][1]))
      step.append(k.tile(String(i + 1)), text)
      guide.append(step)
    }

    // 两组白卡:放得下就并排,放不下各占一行
    var groups = el('div', 'display:grid;gap:0 16px;align-items:start;grid-template-columns:' + (wide ? 'repeat(auto-fit,minmax(280px,1fr))' : 'minmax(0,1fr)'))
    groups.append(devices, guideBox)

    body.append(hero, groups)
    if (inline) {
      host.replaceChildren(body)
      fetchPairing()
      return closeAll
    }
    card.append(bar, body)
    mask.append(card)
    // 宽屏点遮罩关闭,窄屏没有遮罩可点。按下和松开都得在遮罩上才算:
    // 在卡片里按住(比如拖选那行配对码)、拖到外面才松手,浏览器会把这一下 click 记在遮罩头上,不能当成点了遮罩
    if (wide) {
      var downOnMask = false
      mask.addEventListener('pointerdown', function (e) { downOnMask = e.target === mask })
      mask.addEventListener('click', function (e) { if (e.target === mask && downOnMask) closeAll() })
    }
    document.body.append(mask)
    // 进场:弹窗是从下面浮上来一点,铺满一屏时是从右边整页推进来(和 App 进子页一个方向)。顶掉旧的一页时不放
    if (!old && !calm && mask.animate) {
      var ease = { duration: 320, easing: 'cubic-bezier(.22,.8,.24,1)' }
      if (wide) {
        mask.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' })
        card.animate([{ transform: 'translateY(14px) scale(.98)' }, { transform: 'none' }], ease)
      } else {
        mask.animate([{ transform: 'translateX(100%)' }, { transform: 'none' }], ease)
      }
    }
    fetchPairing()
    return closeAll
  }

  // 可抄样式的参照行。浏览器侧是「设置」:triggerRow(定高的横排容器)套 trigger
  // (flex:1 1 0%)两层,只抄里层放进纵向堆叠的插槽,basis 0% 会变成高度、按钮塌成
  // 一行字,所以两层都抄。dsh desktop 的设置入口在原生壳里(⌘,),侧栏里没有
  // settings.trigger,但 footer 底下那一行(登录后是账号行,没登录是「更多」)是同一
  // 族的 triggerRow,改抄它。
  function hostsReference() {
    var settings = document.querySelector('[data-slot="settings.trigger"]')
    var trigger = settings && settings.closest ? settings.closest('button') : null
    if (trigger && trigger.parentElement) return { row: trigger.parentElement, trigger: trigger, browser: true }
    var row = document.querySelector('[class*="settingsArea"] [class*="triggerRow"]')
    var button = row && row.querySelector('button')
    if (row && button) return { row: row, trigger: button, browser: false }
    return null
  }

  // 同一行里 padding + 图标 + gap 决定文字从哪开始,所以图标与参照行一样宽,两行的
  // 图标列和文字列才对齐。桌面端那一行会随登录状态换形态(没登录是 14px 字形,登录
  // 后是 24px 头像),宽度因此是量参照行量出来的,不写死;量不到就退回 16。
  function referenceIconWidth(trigger) {
    var art = trigger.querySelector('svg, img')
    var width = art ? Math.round(art.getBoundingClientRect().width) : 0
    return width >= 12 && width <= 24 ? width : 16
  }

  // 参照行里装文字的那个 span。登录后账号行是「头像 span + 文字 span」两个,头像那个
  // 24×24、圆、带 skeleton 底色,抄到它中文就竖成一字一行;头像恒在文字前面,所以取
  // 末位。判据是「里面没有元素、不带 data-avatar-status」,不认类名 —— 类名带内容哈希。
  // 侧栏收起时那一行只有图标、没有文字 span,返回 null。
  function referenceLabelOf(trigger) {
    var spans = trigger.querySelectorAll('span')
    var picked = null
    for (var i = 0; i < spans.length; i++) {
      var span = spans[i]
      if (span.children.length === 0 && !span.hasAttribute('data-avatar-status')) picked = span
    }
    return picked
  }

  // dsh 自己那套小图标的画法:16 视图框、1.3px 描边,字形落在 1.5~14.5 的方框里
  function phoneIcon(size) {
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">'
      + '<rect x="5.15" y="2.15" width="5.7" height="11.7" rx="1.6"/><path d="M7.1 11.6h1.8" stroke-linecap="round"/></svg>'
  }

  function mountHostsTrigger() {
    if (appHasNav) return
    var slot = document.querySelector('[data-slot="sidebar.footer.action"]')
    if (!slot || slot.querySelector('[data-dsh-tether="hosts-trigger"]')) return
    if (!inApp) {
      // 电脑上入口在设置里;侧栏这颗只在设置那一页没挂上时才画(等一小会儿再认定没挂上)
      if (sectionReady) return
      if (slotSeenAt === 0) { slotSeenAt = Date.now(); setTimeout(mountHostsTrigger, SECTION_GRACE_MS + 50) }
      if (Date.now() - slotSeenAt < SECTION_GRACE_MS) return
    }
    var reference = hostsReference()
    var row = document.createElement('div')
    row.setAttribute('data-dsh-tether', 'hosts-row')
    var button = document.createElement('button')
    button.type = 'button'
    button.setAttribute('data-dsh-tether', 'hosts-trigger')
    var label = inApp ? tx('我的电脑', 'My computers') : tx('连接手机', 'Connect a phone')
    button.setAttribute('aria-label', label)
    // 浏览器侧沿用原来那个 18px 图标,一字不改;抄不到「设置」时按参照行的尺寸画
    var icon = reference === null || reference.browser
      ? '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/></svg>'
      : phoneIcon(referenceIconWidth(reference.trigger))
    button.innerHTML = icon + '<span data-dsh-tether="hosts-label">' + label + '</span>'
    button.addEventListener('click', function () {
      // 主机页是手机界面,由 App 自己画;这里只通知外层 App 切过去
      if (inApp) window.parent.postMessage({ type: 'dsh-tether:open-hosts' }, '*')
      else showPairing()
    })
    row.append(button)
    slot.append(row)
    if (reference === null) {
      ensureFallbackStyle()
    } else {
      var labelSpan = button.querySelector('[data-dsh-tether="hosts-label"]')
      // 类名带内容哈希,照抄参照行当前的,外观自然跟随 dsh 自己的构建。侧栏收起/
      // 展开、登录状态变化时它会换类名,也会换图标尺寸,跟着同步
      var sync = function () {
        row.className = reference.row.className
        button.className = reference.trigger.className
        if (reference.browser) return
        // 参照行换形态时文字 span 会换一个节点(登录后前面多出头像),每次重挑
        var referenceLabel = referenceLabelOf(reference.trigger)
        // 侧栏收成竖条时参照行干脆不渲染文字,我们的文字也跟着收掉
        labelSpan.style.display = referenceLabel ? '' : 'none'
        if (referenceLabel) labelSpan.className = referenceLabel.className
        // 账号行的形态写在自己的 data-* 上(没登录 32px 矮一截,收起时 36×36 居中),
        // 光抄类名只拿到组件的默认形态,会比隔壁高一截。属性名按前缀抄,不写死是哪几个
        for (var i = button.attributes.length - 1; i >= 0; i--) {
          var own = button.attributes[i].name
          if (own.indexOf('data-') === 0 && own !== 'data-dsh-tether') button.removeAttribute(own)
        }
        for (var j = 0; j < reference.trigger.attributes.length; j++) {
          var attr = reference.trigger.attributes[j]
          if (attr.name.indexOf('data-') === 0 && attr.name !== 'data-dsh-tether') button.setAttribute(attr.name, attr.value)
        }
        var svg = button.querySelector('svg')
        var width = referenceIconWidth(reference.trigger)
        if (svg) { svg.setAttribute('width', width); svg.setAttribute('height', width) }
      }
      sync()
      // 浏览器侧只有类名会变,照旧只盯 class;桌面端那一行换形态是改 data-*,得全盯
      new MutationObserver(sync).observe(reference.row, reference.browser
        ? { attributes: true, attributeFilter: ['class'], subtree: true }
        : { attributes: true, subtree: true })
    }
    // dsh 的语言能在设置里当场切,这个标签跟着换
    new MutationObserver(function () {
      var next = inApp ? tx('我的电脑', 'My computers') : tx('连接手机', 'Connect a phone')
      button.setAttribute('aria-label', next)
      var span = button.querySelector('[data-dsh-tether="hosts-label"]')
      if (span) span.textContent = next
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
  }
  // 两处参照都抄不到时的兜底。只保证这一行能看、能点:宽度铺满插槽、行高与 dsh 的
  // panelRow 一致,颜色圆角焦点环全取 --dsw-* 变量,不碰任何带内容哈希的类名,也不
  // 去猜隔壁此刻长什么样。抄不到就不挂按钮的话,桌面端等于没有配对入口。
  var fallbackStyleInstalled = false
  function ensureFallbackStyle() {
    if (fallbackStyleInstalled) return
    fallbackStyleInstalled = true
    var style = document.createElement('style')
    style.setAttribute('data-dsh-tether', 'fallback-style')
    style.textContent = [
      '[data-dsh-tether="hosts-row"] { box-sizing: border-box; flex: none; display: flex; align-items: center; width: 100%; }',
      '[data-dsh-tether="hosts-row"] > [data-dsh-tether="hosts-trigger"] {',
      '  -webkit-appearance: none; appearance: none; box-sizing: border-box;',
      '  flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 8px;',
      '  height: 36px; margin: 0; padding: 6px; border: none;',
      '  border-radius: var(--dsw-radius-md); background: transparent;',
      '  color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px;',
      '  text-align: left; cursor: pointer; overflow: hidden;',
      '}',
      '[data-dsh-tether="hosts-row"] > [data-dsh-tether="hosts-trigger"]:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '[data-dsh-tether="hosts-row"] [data-dsh-tether="hosts-label"] { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '[data-sidebar-collapsed] [data-dsh-tether="hosts-row"] > [data-dsh-tether="hosts-trigger"] { justify-content: center; gap: 0; padding: 0; }',
      '[data-sidebar-collapsed] [data-dsh-tether="hosts-label"] { display: none; }',
    ].join(' ')
    document.head.append(style)
  }

  // —— 电脑上的入口:dsh 设置里的「手机远程」一页 ——
  // 那一页是插件的浏览器半边(lib/client.js)往 settings.section 注册的,内容还是这边画:它把节点交给
  // __DSH_TETHER_MOUNT__,拿回收场函数。它注册上了会立 __DSH_TETHER_SECTION_READY__ 并发一个事件;
  // 等了 SECTION_GRACE_MS 还没动静(那半边没被加载),就退回老样子,在侧栏底部画按钮。
  // 手机 App 里不注册那一页:老外壳的「我的电脑」照旧在侧栏,新外壳自己有「电脑」页。
  var SECTION_GRACE_MS = 2500
  var slotSeenAt = 0
  var sectionReady = !!window.__DSH_TETHER_SECTION_READY__
  function sectionLabel() { return tx('手机远程', 'Phone remote') }
  window.__DSH_TETHER_MOUNT__ = function (node) { return showPairing(node) }
  window.addEventListener('dsh-tether:section', function () {
    sectionReady = true
    var row = document.querySelector('[data-dsh-tether="hosts-row"]')
    if (row && !inApp) row.remove()
    mountMovedTip()
  })

  // 入口搬家的提示:老用户习惯去侧栏底部找,第一次在那个位置冒一个气泡说搬到哪了,点过就不再出现。
  // 记在 localStorage 里(按浏览器记);分不出谁是老用户,所以新装的人也会看到这一次。
  var MOVED_KEY = 'dsh-tether:entry-moved'
  function movedSeen() { try { return localStorage.getItem(MOVED_KEY) === '1' } catch (e) { return true } }
  function settingsButton() {
    var mark = document.querySelector('[data-slot="settings.trigger"]')
    return mark && mark.closest ? mark.closest('button') : null
  }
  // 旧版没有 settingsNavigation,只能先打开设置再按文字找导航项。
  function navItem() {
    var want = sectionLabel()
    var buttons = document.querySelectorAll('[role="dialog"] nav button')
    for (var i = 0; i < buttons.length; i++) if ((buttons[i].textContent || '').trim() === want) return buttons[i]
    return null
  }
  function pressShortcut(mods) {
    var init = { key: ',', code: 'Comma', bubbles: true, cancelable: true }
    for (var name in mods) init[name] = mods[name]
    ;(document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', init))
  }
  function openSection(done) {
    // 浏览器半边接手跳转后不能再发快捷键,否则已打开的设置会被关掉。
    var trigger = settingsButton()
    var menu = !trigger && document.querySelector('[class*="settingsArea"] [class*="triggerRow"] button[data-signed-out][aria-haspopup="menu"]')
    var detail = { accountMenu: !!menu }
    var direct = !window.dispatchEvent(new CustomEvent('dsh-tether:open-settings', { cancelable: true, detail: detail }))
    if (!direct) {
      if (trigger) trigger.click()
      else if (menu && detail.settingsLabel) {
        if (menu.getAttribute('aria-expanded') !== 'true') menu.click()
      } else pressShortcut({ ctrlKey: true, altKey: true })
    }
    var tries = 0
    var timer = setInterval(function () {
      tries++
      if (document.querySelector('[data-dsh-tether="settings-page"]')) {
        clearInterval(timer)
        done(true)
        return
      }
      var item = !direct && navItem()
      if (item) {
        clearInterval(timer)
        item.click()
        if (item.scrollIntoView) item.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        done(true)
        return
      }
      // 0.2.1-rc.2 的菜单展开后焦点仍可能留在输入框。只点唯一可见的「设置」,标签不含快捷键。
      if (menu && detail.settingsLabel && menu.getAttribute('aria-expanded') === 'true') {
        var matches = Array.prototype.filter.call(document.querySelectorAll('button[role="menuitem"]'), function (button) {
          var label = button.querySelector('[class*="itemLabel"]')
          return label && label.textContent === detail.settingsLabel && button.getClientRects().length > 0
        })
        if (matches.length === 1) matches[0].click()
      }
      if (tries === 10 && !direct && !trigger && !detail.settingsLabel && !document.querySelector('[role="dialog"] nav')) pressShortcut({ metaKey: true })
      if (tries >= 40) { clearInterval(timer); done(false) }
    }, 50)
  }
  function mountMovedTip() {
    if (!sectionReady || inApp || movedSeen()) return
    if (document.querySelector('[data-dsh-tether="moved-tip"]')) return
    // 有弹窗开着(首次使用的说明、登录)就先不冒:那时候人顾不上看,「带我去」也开不了设置
    if (document.querySelector('[role="dialog"][aria-modal="true"]')) return
    // 气泡指着侧栏底部原来放按钮的地方:那一行的参照(0.1.x 是「设置」,0.2.x 是「更多」/ 账号行)
    function anchorNode() { var ref = hostsReference(); return ref ? ref.trigger : null }
    var anchor = anchorNode()
    if (!anchor) return
    var at = anchor.getBoundingClientRect()
    if (at.width === 0 || at.height === 0) return   // 侧栏收着(窄屏的抽屉没拉开),等它露出来
    var dark = matchMedia('(prefers-color-scheme: dark)').matches
    var bg = dark ? '#f5f6f7' : '#0f1115', fg = dark ? '#0f1115' : '#ffffff'
    var tip = document.createElement('div')
    tip.setAttribute('data-dsh-tether', 'moved-tip')
    tip.setAttribute('role', 'status')
    tip.style.cssText = 'position:fixed;z-index:2147482000;box-sizing:border-box;width:232px;display:flex;flex-direction:column;gap:8px;'
      + 'padding:12px;border-radius:10px;background:' + bg + ';color:' + fg + ';font:13px/1.4 ' + TETHER_FONT + ';'
      + 'box-shadow:0 8px 24px rgba(0,0,0,.22)'
    var arrow = document.createElement('div')
    arrow.style.cssText = 'position:absolute;left:34px;bottom:-5px;width:10px;height:10px;background:' + bg + ';transform:rotate(45deg)'
    var title = document.createElement('b')
    title.style.cssText = 'font-weight:600;font-size:13.5px'
    title.textContent = tx('手机远程搬到设置里了', 'Phone remote moved to Settings')
    var path = document.createElement('div')
    path.style.cssText = 'font-size:12.5px;opacity:.8'
    path.textContent = tx('设置 → 手机远程', 'Settings → Phone remote')
    var acts = document.createElement('div')
    acts.style.cssText = 'display:flex;gap:8px'
    var btn = 'flex:1;font:inherit;font-size:12.5px;border:0;border-radius:7px;padding:7px 12px;cursor:pointer;'
    function done() {
      try { localStorage.setItem(MOVED_KEY, '1') } catch (e) {}
      window.removeEventListener('resize', place)
      tip.remove()
    }
    var go = document.createElement('button')
    go.type = 'button'
    go.style.cssText = btn + 'background:' + fg + ';color:' + bg
    go.textContent = tx('带我去', 'Take me there')
    go.addEventListener('click', function () {
      go.disabled = true
      // 跳得过去才算看过;跳不过去(桌面版)就收起这颗按钮,气泡留着那行路径给人自己去点
      openSection(function (ok) { if (ok) done(); else go.remove() })
    })
    acts.append(go)
    var ok = document.createElement('button')
    ok.type = 'button'
    ok.style.cssText = btn + 'background:' + (dark ? 'rgba(15,17,21,.12)' : 'rgba(255,255,255,.22)') + ';color:' + fg
    ok.textContent = tx('知道了', 'Got it')
    ok.addEventListener('click', done)
    acts.append(ok)
    tip.append(title, path, acts, arrow)
    function place() {
      var r = (anchorNode() || anchor).getBoundingClientRect()
      if (r.width === 0) { tip.style.display = 'none'; return }
      tip.style.display = 'flex'
      tip.style.left = Math.max(8, Math.round(r.left)) + 'px'
      tip.style.bottom = Math.round(window.innerHeight - r.top + 10) + 'px'
    }
    place()
    window.addEventListener('resize', place)
    document.body.append(tip)
    if (tip.animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      tip.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'ease-out' })
    }
  }

  function syncEntry() { mountHostsTrigger(); mountMovedTip() }
  syncEntry()
  new MutationObserver(syncEntry).observe(document.documentElement, { childList: true, subtree: true })

  // —— 连接阶段的加载文字 ——
  // 手机 App 里,连接阶段把 dsh 自己的加载文字「正在加载工作区… / Loading
  // workspaces…」改写成「正在连接至电脑」;顶层 App 连上后会发
  // dsh-tether:connected(iframe load 之后还会补发一次,覆盖「iframe 还没起来
  // connected 就到了」的时序),收到即停,之后加载文字恢复 dsh 原文。
  // 桌面浏览器与 dsh desktop 没有 App 标记,这段完全不生效。
  if (inApp) {
    var tetherConnected = false
    window.addEventListener('message', function (event) {
      var data = event.data
      if (data && data.type === 'dsh-tether:connected') tetherConnected = true
    })
    function connectingText(text) {
      if (text === '正在加载工作区…') return '正在连接至电脑'
      if (text === 'Loading workspaces…') return 'Connecting to the computer'
      return null
    }
    function rewriteLoadingNode(node) {
      if (node.nodeType === 3) {
        var next = connectingText(node.data)
        if (next !== null && node.data !== next) node.data = next
        return
      }
      // 加载状态行是「一个元素只含这一句文本」,整体替换最省事;
      // 带子元素的节点不碰,交给它自己的文本节点进到上面的分支
      if (node.nodeType === 1 && node.children.length === 0) {
        var next2 = connectingText(node.textContent)
        if (next2 !== null) node.textContent = next2
      }
    }
    new MutationObserver(function (records) {
      if (tetherConnected) return
      for (var i = 0; i < records.length; i++) {
        var record = records[i]
        if (record.type === 'characterData') rewriteLoadingNode(record.target)
        for (var j = 0; j < record.addedNodes.length; j++) rewriteLoadingNode(record.addedNodes[j])
      }
    }).observe(document.documentElement, { childList: true, characterData: true, subtree: true })
  }

  document.addEventListener('click', function (event) {
    if (!narrow.matches) return
    var target = event.target
    var button = target && target.closest ? target.closest('button') : null
    if (!button || !/打开配置文件|Open config|open the config/i.test(button.textContent || '')) return
    event.preventDefault()
    event.stopPropagation()
    fetch('${CONFIG_DOCUMENT_PATH}', { headers: langHeaders() })
      .then(function (r) { return r.ok ? r.json() : r.text().then(function (t) { throw new Error(t) }) })
      .then(function (d) { viewer(d.path, d.text) })
      .catch(function (e) { viewer(tx('配置文件', 'Config file'), '', String(e && e.message ? e.message : e)) })
  }, true)
})()`

/** 把那两份注入以字符串变换塞进 index.html */
function injectNarrowScreenCss(html) {
  return html.replace(
    '</head>',
    `<style data-dsh-tether="narrow-screen">${tetherCss}\n</style><script data-dsh-tether="narrow-screen">${tetherScript}\n</script></head>`,
  )
}

/**
 * sidecar 二进制的解析顺序:
 * 1. 平台子包 `dsh-tether-host-<platform>-<arch>` —— 发布路径。子包声明 os/cpu,
 *    npm 只装匹配当前平台的那一个(dsh 自己的 node-addon-landlock-run 同款结构)。
 * 2. 仓库内 cargo 产物 —— 开发路径,release 优先于 debug。
 * 返回 undefined 表示两处都没有,由调用方给出可操作的报错。
 */
function resolveHostBinary() {
  const exe = process.platform === 'win32' ? 'tether-host.exe' : 'tether-host'
  const platformPackage = `dsh-tether-host-${process.platform}-${process.arch}`
  try {
    return createRequire(import.meta.url).resolve(`${platformPackage}/bin/${exe}`)
  } catch {
    // 未安装平台子包(源码使用或该平台尚未发布),继续找本地构建
  }
  const here = dirname(fileURLToPath(import.meta.url))
  for (const profile of ['release', 'debug']) {
    const candidate = join(here, 'target', profile, exe)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

export { name, inject, apply }
