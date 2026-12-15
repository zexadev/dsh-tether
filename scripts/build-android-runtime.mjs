// Android 本地模式的运行时打包。产物进 app/src-tauri/android-runtime/(不入 git):
//   jniLibs/arm64-v8a/libnode.so     Node 可执行文件。Android 10+ 只允许 exec APK
//                                    原生库目录里的文件,所以它必须以 lib*.so 的身份进 APK
//   assets/dsh-runtime.tar           其余全部:node 的共享库、openssl.cnf、dsh 依赖树、
//                                    DSH_HOME 骨架、manifest.json;首启由 App 解压到数据目录
//
// 两种用法:
//   node scripts/build-android-runtime.mjs            按 package.json 里钉住的版本组装(默认)
//   node scripts/build-android-runtime.mjs mirror     从 Termux 仓库重做 Node 运行时镜像包
//
// Node 来自 Termux 仓库的 nodejs-lts(唯一现成的 bionic 链接、动态依赖只有八个库的 Node)。
// Termux 的 apt 仓库是滚动的,旧版本 deb 会从 pool 消失,所以 Node 运行时先做成镜像包
// 挂在本仓库 Release 上,默认模式只从镜像取;`mirror` 模式才碰 Termux。
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync, statSync, copyFileSync, cpSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join, basename } from 'node:path'
import { platform, tmpdir } from 'node:os'
import { patchHardLinks } from './android-link-fallback.mjs'
import { patchFlock } from './android-flock-shim.mjs'
import { patchDirSync } from './android-dirsync-fallback.mjs'
import { patchRequireBuiltin } from './android-require-builtin-fallback.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const pin = pkg.dsh?.androidRuntime
if (!pin?.node || !pin?.dsh || !pin?.koffi || !pin?.zod) throw new Error('package.json 缺 dsh.androidRuntime.{node,dsh,koffi,zod}')

const OUT = join(root, 'app', 'src-tauri', 'android-runtime')
const CACHE = join(OUT, 'cache')
const MIRROR_TAG = `android-runtime-node${pin.node}`
const MIRROR_NAME = `node-android-arm64-${pin.node}.tar.gz`
const MIRROR_URL = `https://github.com/zexadev/dsh-tether/releases/download/${MIRROR_TAG}/${MIRROR_NAME}`

// Termux 包与版本:只在 mirror 模式用。改 Node 版本时同步改这里和 package.json 的钉。
const TERMUX_BASE = 'https://packages.termux.dev/apt/termux-main'
const TERMUX_DEBS = {
  'nodejs-lts': `pool/main/n/nodejs-lts/nodejs-lts_${pin.node}-1_aarch64.deb`,
  'libc++': 'pool/main/libc/libc++/libc++_29_aarch64.deb',
  openssl: 'pool/main/o/openssl/openssl_1:3.6.3_aarch64.deb',
  'c-ares': 'pool/main/c/c-ares/c-ares_1.34.8_aarch64.deb',
  libicu: 'pool/main/libi/libicu/libicu_78.3_aarch64.deb',
  libsqlite: 'pool/main/libs/libsqlite/libsqlite_3.53.4_aarch64.deb',
  zlib: 'pool/main/z/zlib/zlib_1.3.2_aarch64.deb',
}
// node 二进制 NEEDED 的全部共享库(llvm-readelf -d 查得),按 soname 列出
const NODE_LIBS = ['libz.so.1', 'libcares.so', 'libsqlite3.so', 'libcrypto.so.3', 'libssl.so.3', 'libicui18n.so.78', 'libicuuc.so.78', 'libicudata.so.78', 'libc++_shared.so']
const TERMUX_PREFIX = 'data/data/com.termux/files/usr'

const log = (...a) => console.log('[android-runtime]', ...a)
const tar = platform() === 'win32' ? 'C:\\Windows\\System32\\tar.exe' : 'tar'

async function download(url, dest) {
  if (existsSync(dest)) return dest
  mkdirSync(dirname(dest), { recursive: true })
  log('下载', url)
  const r = await fetch(url, { redirect: 'follow' })
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`)
  const tmp = dest + '.part'
  await pipeline(Readable.fromWeb(r.body), createWriteStream(tmp))
  copyFileSync(tmp, dest)
  rmSync(tmp)
  return dest
}

/** .deb 是 ar 归档;60 字节定长头。只取 data.tar.* 写出去,交给系统 tar 解 xz */
function extractDeb(deb, into) {
  const buf = readFileSync(deb)
  if (buf.subarray(0, 8).toString() !== '!<arch>\n') throw new Error(`${deb} 不是 ar 归档`)
  let off = 8
  while (off + 60 <= buf.length) {
    // GNU ar 的条目名以 / 结尾(data.tar.xz/)
    const name = buf.subarray(off, off + 16).toString().trim().replace(/\/$/, '')
    const size = Number(buf.subarray(off + 48, off + 58).toString().trim())
    const start = off + 60
    if (name.startsWith('data.tar')) {
      const out = join(into, name)
      writeFileSync(out, buf.subarray(start, start + size))
      execFileSync(tar, ['-xf', out, '-C', into], { stdio: 'inherit' })
      rmSync(out)
      return
    }
    off = start + size + (size % 2)
  }
  throw new Error(`${deb} 里没有 data.tar`)
}

function ndkBin() {
  const home = process.env.NDK_HOME || process.env.ANDROID_NDK_HOME
    || (process.env.ANDROID_HOME && (() => {
      const d = join(process.env.ANDROID_HOME, 'ndk')
      const vers = existsSync(d) ? readdirSync(d).sort() : []
      return vers.length ? join(d, vers[vers.length - 1]) : undefined
    })())
  if (!home) throw new Error('找不到 NDK:设 NDK_HOME')
  const host = { win32: 'windows-x86_64', linux: 'linux-x86_64', darwin: 'darwin-x86_64' }[platform()]
  const bin = join(home, 'toolchains', 'llvm', 'prebuilt', host, 'bin')
  if (!existsSync(bin)) throw new Error(`NDK 里没有 ${bin}`)
  return bin
}

/** node-pty 没有 android 预编译;unix 实现就一个 pty.cc,用 NDK clang 直接编 */
function buildPtyNode(nodeInclude, ptySrcDir, out) {
  const bin = ndkBin()
  const cxx = join(bin, platform() === 'win32' ? 'aarch64-linux-android24-clang++.cmd' : 'aarch64-linux-android24-clang++')
  const napi = join(ptySrcDir, '..', 'node-addon-api')
  const args = ['-shared', '-fPIC', '-O2', '-std=c++17', '-fexceptions', '-Wall',
    '-DNAPI_CPP_EXCEPTIONS', '-DBUILDING_NODE_EXTENSION', '-DNAPI_VERSION=9',
    `-I${nodeInclude}`, `-I${napi}`, join(ptySrcDir, 'src', 'unix', 'pty.cc'), '-o', out, '-static-libstdc++']
  log('编译 pty.node')
  const r = spawnSync(cxx, args, { stdio: 'inherit', shell: platform() === 'win32' })
  if (r.status !== 0) throw new Error('pty.node 编译失败')
}

/** android-arm64 的 koffi 原生件在树里的位置 */
const koffiNative = (nodeModules) => join(nodeModules, '@koromix', 'koffi-android-arm64', 'android_arm64', 'koffi.node')

/** 依赖树里只装一份 node-pty 源码用来编 pty.node;它随 npm install 一起来 */
function npmInstallDsh(into) {
  mkdirSync(into, { recursive: true })
  // 整棵树重装:npm 看见已有的 node_modules 就不会再解析一遍,上次装下的版本(如被 overrides
  // 顶掉之前的 koffi)会原样留着
  rmSync(join(into, 'node_modules'), { recursive: true, force: true })
  // koffi 自己没有 android 的原生件时会让会话锁失效,所以版本由本仓库钉,见 assertKoffi。
  // zod 也钉:0.2.1-rc.2 起有 50 个 @deepseek-ai 包把 zod 逐字钉成 4.4.3、另外 4 个写 ^4.4.3,
  // npm 于是顶层装 ^ 解析出的新版、再给那 50 个各塞一份嵌套副本 —— 一份 4.4 MB,合计 217 MB,
  // tar 从 190 MB 涨到 390 MB。顶到 4.4.3 三方都满足(openai 的可选 peer 是 ^3.25 || ^4.0),
  // 树里只留一份,见 assertSingleZod
  writeFileSync(join(into, 'package.json'), JSON.stringify({
    name: 'dsh-android-bundle', private: true, overrides: { koffi: pin.koffi, zod: pin.zod },
  }, null, 2))
  log(`npm install @deepseek-ai/dsh@${pin.dsh}(os=android cpu=arm64,koffi 顶到 ${pin.koffi})`)
  const r = spawnSync(platform() === 'win32' ? 'npm.cmd' : 'npm', ['install', `@deepseek-ai/dsh@${pin.dsh}`,
    '--os=android', '--cpu=arm64', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', '--loglevel=error'],
    { cwd: into, stdio: 'inherit', shell: platform() === 'win32' })
  if (r.status !== 0) throw new Error('npm install 失败')
}

/**
 * 会话锁经 koffi 调 libc 的 flock(见 android-flock-shim.mjs),拿不到 koffi 的原生件就没有锁,
 * 每次恢复会话都失败、一条消息都发不出去,而这在构建期毫无声响 —— 所以在这里拦住。
 * koffi 的 android-arm64 预编译从 3.2.1 才有;dsh 0.2.0-rc.2 把 koffi 死锁在 3.1.1,
 * 装出来的树里就没有这一份(0.1.5-rc.2 写的是 `^3.1.0`,解析到 3.3.0,所以一直没露头)。
 */
function assertKoffi(nodeModules) {
  const version = JSON.parse(readFileSync(join(nodeModules, 'koffi', 'package.json'), 'utf8')).version
  if (version !== pin.koffi) throw new Error(`koffi 实得 ${version},期望 ${pin.koffi}(overrides 没生效?)`)
  if (!existsSync(koffiNative(nodeModules))) {
    throw new Error(`koffi ${version} 没有 android-arm64 原生件:${koffiNative(nodeModules)} 不存在`)
  }
}

/**
 * zod 的嵌套副本会把 tar 撑大一倍(50 份 × 4.4 MB),而这在构建期一声不响,只体现为 APK 变大。
 * overrides 失效时这里拦住:树里只该有顶层那一份。
 */
function assertSingleZod(nodeModules) {
  const copies = []
  const scan = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      if (e.name !== 'node_modules') { scan(join(dir, e.name)); continue }
      const nested = join(dir, 'node_modules')
      if (existsSync(join(nested, 'zod'))) copies.push(join(nested, 'zod'))
      scan(nested)
    }
  }
  if (existsSync(join(nodeModules, 'zod'))) copies.push(join(nodeModules, 'zod'))
  scan(nodeModules)
  if (copies.length !== 1) throw new Error(`树里有 ${copies.length} 份 zod,期望 1 份(overrides 没生效?)`)
  const version = JSON.parse(readFileSync(join(nodeModules, 'zod', 'package.json'), 'utf8')).version
  if (version !== pin.zod) throw new Error(`zod 实得 ${version},期望 ${pin.zod}`)
}

/** 去掉不会在 android-arm64 上用到的东西:别的平台的预编译、源码映射、类型声明 */
/** 不打进安装包、由 App 按需下载的那个包 */
const OFFICE_ENGINE = '@deepseek-ai/libreoffice-kit-wasm'

/**
 * 清单里 office 那一项:App 下载 Office 引擎要的全部信息。版本和校验值取自这次 npm install 的锁文件
 * (装进依赖树的就是这一份),所以手机上下到的和打包时看到的是同一个包。
 * 地址给两个:npmmirror 在前(国内快),npm 官方在后;内容对不对只认 sha512。
 * 在 prune 之前调:那时包还在树里,解开后的大小直接量。
 */
async function officeComponent(bundle, nodeModules) {
  const lock = JSON.parse(readFileSync(join(bundle, 'node_modules', '.package-lock.json'), 'utf8'))
  const entry = lock.packages?.[`node_modules/${OFFICE_ENGINE}`]
  if (!entry?.version || !entry?.integrity?.startsWith('sha512-') || !entry?.resolved) throw new Error(`锁文件里没有 ${OFFICE_ENGINE} 的版本、sha512 或地址,dsh 的依赖变了?`)
  const file = `${OFFICE_ENGINE.split('/')[1]}-${entry.version}.tgz`
  const official = `https://registry.npmjs.org/${OFFICE_ENGINE}/-/${file}`
  if (entry.resolved !== official) throw new Error(`${OFFICE_ENGINE} 不是从 npm 官方源解析的:${entry.resolved}`)
  // npm 官方源的 HEAD 不带 content-length;要一个字节,从 content-range(bytes 0-0/总长)里读总长
  const probe = await fetch(official, { headers: { Range: 'bytes=0-0' } })
  const bytes = Number((probe.headers.get('content-range') || '').split('/')[1])
  await probe.arrayBuffer()
  if (!(bytes > 0)) throw new Error(`${official}: HTTP ${probe.status},取不到大小`)
  return {
    name: OFFICE_ENGINE,
    version: entry.version,
    sha512: Buffer.from(entry.integrity.slice('sha512-'.length), 'base64').toString('hex'),
    bytes,
    unpacked: dirSize(join(nodeModules, ...OFFICE_ENGINE.split('/'))),
    urls: [`https://registry.npmmirror.com/${OFFICE_ENGINE}/-/${file}`, official],
  }
}

function prune(nodeModules) {
  let freed = 0
  const rmAll = (p) => { if (existsSync(p)) { freed += dirSize(p); rmSync(p, { recursive: true, force: true }) } }
  for (const d of readdirSync(join(nodeModules, 'node-pty', 'prebuilds'))) {
    if (d !== 'android-arm64') rmAll(join(nodeModules, 'node-pty', 'prebuilds', d))
  }
  // 0.2.2 起带的 Office 文档转换引擎(LibreOffice 的 wasm 构建,146 MB,其中 dsoffice.wasm 一个文件 128 MB),
  // 留着的话运行时 tar 从 225 MB 涨到 411 MB。不打进安装包,改成 App 里按需下载:要不要它由用的人定
  // (清单里的 office 一项就是给 App 下载用的,见 officeComponent)。office-kit 用到时才去解析这个包,
  // 解析不到按「引擎没装」处理(dsh-office-kit 的 createEnginePackageResolver:MODULE_NOT_FOUND 原样抛给上层)。
  // 要删就整个目录删:目录还在而 package.json 解析不到会被判成「安装不完整」直接报错
  rmAll(join(nodeModules, ...OFFICE_ENGINE.split('/')))
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(map|d\.ts|d\.mts|d\.cts)$/.test(e.name)) { freed += statSync(p).size; rmSync(p) }
    }
  }
  walk(nodeModules)
  log(`裁剪 ${(freed / 1048576).toFixed(1)} MB`)
}

function dirSize(p) {
  const st = statSync(p)
  if (!st.isDirectory()) return st.size
  return readdirSync(p).reduce((n, e) => n + dirSize(join(p, e)), 0)
}

/**
 * 拷进运行时的插件,package.json 的 exports 指到的文件必须都在。
 * 这里按文件清单拷、不经 npm pack:清单漏一项在构建期不响,到手机上才表现为本机 DSH 起不来。
 */
function assertPluginExports(plugin) {
  const { exports: exp = {} } = JSON.parse(readFileSync(join(plugin, 'package.json'), 'utf8'))
  const targets = Object.values(exp).flatMap((v) => (typeof v === 'string' ? [v] : Object.values(v))).filter((v) => typeof v === 'string')
  const missing = targets.filter((rel) => !existsSync(join(plugin, rel)))
  if (missing.length > 0) throw new Error(`运行时里的插件缺文件:${missing.join(', ')}(package.json 的 exports 指到了它,writeHomeSkeleton 没拷)`)
}

// DSH_HOME 骨架:dsh 首启只需要 profile 的这几个文件,其余自己补,不联网。
// 本插件也装进去(sidecar: false):手机上的 dsh 同样需要窄屏适配与目录选择器
// 替换;文件直接从仓库拷,与 App 同一版本,不经 npm。
function writeHomeSkeleton(home) {
  const web = join(home, 'profiles', 'web')
  const plugin = join(web, 'node_modules', pkg.name)
  mkdirSync(plugin, { recursive: true })
  for (const f of ['index.js', 'cordis.patch.yml', 'package.json']) copyFileSync(join(root, f), join(plugin, f))
  // lib/ 是插件的浏览器半边(package.json 的 dsh.client + exports["./client"])。dsh 启动时逐个核对
  // 声明了界面包的插件,文件不在就整个启动失败(ClientPackageCompositionError),不只是少一页设置
  cpSync(join(root, 'lib'), join(plugin, 'lib'), { recursive: true })
  // locale/ 同样在 npm 包的 files 里:电脑上装到的有它,手机上这份也带上,两边是同一个插件
  cpSync(join(root, 'locale'), join(plugin, 'locale'), { recursive: true })
  assertPluginExports(plugin)
  writeFileSync(join(web, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dependencies: { [pkg.name]: pkg.version },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', pkg.name], patchReload: 'live' } },
  }, null, 2) + '\n')
  // 与 dsh plugin --profile web 初始化出的文件一致:patch 必须是 YAML 数组,
  // 空文件会被判为非法;workspace 的写法也照抄,免得 dsh 首启自己动它。
  // patch 里按 id 给本插件配置 sidecar: false。
  writeFileSync(join(web, 'cordis.patch.yml'), [
    '# 本机 profile 的用户 patch 层。本插件以无 sidecar 模式运行:dsh 就在手机上,',
    '# 只要界面适配,不要配对与远端。',
    '- id: dsh-tether',
    '  config:',
    '    sidecar: false',
    '',
  ].join('\n'))
  writeFileSync(join(web, 'pnpm-workspace.yaml'), ['packages:', '  - .', '', 'nodeLinker: hoisted', 'autoInstallPeers: false', ''].join('\n'))
}

async function mirror() {
  const work = join(CACHE, 'termux')
  mkdirSync(work, { recursive: true })
  const rootfs = join(work, 'rootfs')
  rmSync(rootfs, { recursive: true, force: true })
  mkdirSync(rootfs)
  for (const [name, rel] of Object.entries(TERMUX_DEBS)) {
    const deb = await download(`${TERMUX_BASE}/${rel}`, join(work, basename(rel).replace(/:/g, '_')))
    log('解包', name)
    extractDeb(deb, rootfs)
  }
  const usr = join(rootfs, TERMUX_PREFIX)
  const stage = join(work, `node-android-arm64-${pin.node}`)
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(join(stage, 'lib'), { recursive: true })
  copyFileSync(join(usr, 'bin', 'node'), join(stage, 'node'))
  for (const so of NODE_LIBS) copyFileSync(join(usr, 'lib', so), join(stage, 'lib', so))
  cpSync(join(usr, 'include', 'node'), join(stage, 'include', 'node'), { recursive: true })
  // Termux 的 OpenSSL 会去读它前缀下的 openssl.cnf,读不到就退出;给一份最小配置
  writeFileSync(join(stage, 'openssl.cnf'), '# 供打包进 App 的 node 使用\nopenssl_conf = default_conf\n[default_conf]\n')
  // pty.node 要 node-pty 源码,装一份依赖树取之(与默认模式同一份缓存)
  const bundle = join(CACHE, `dsh-${pin.dsh}`)
  if (!existsSync(join(bundle, 'node_modules', 'node-pty', 'src', 'unix', 'pty.cc'))) npmInstallDsh(bundle)
  buildPtyNode(join(stage, 'include', 'node'), join(bundle, 'node_modules', 'node-pty'), join(stage, 'pty.node'))
  const out = join(OUT, MIRROR_NAME)
  execFileSync(tar, ['-czf', out, '-C', work, basename(stage)], { stdio: 'inherit' })
  log('镜像包已生成:', out)
  log(`上传:gh release create ${MIRROR_TAG} "${out}" --title "${MIRROR_TAG}" --notes "Node ${pin.node} for android-arm64(Termux nodejs-lts + 依赖库 + node-pty prebuild)"`)
}

async function assemble() {
  mkdirSync(CACHE, { recursive: true })
  const tgz = await download(MIRROR_URL, join(CACHE, MIRROR_NAME))
  const rt = join(CACHE, `node-android-arm64-${pin.node}`)
  if (!existsSync(join(rt, 'node'))) execFileSync(tar, ['-xzf', tgz, '-C', CACHE], { stdio: 'inherit' })
  const bundle = join(CACHE, `dsh-${pin.dsh}`)
  // 缓存目录名里只有 dsh 版本,所以 koffi 换了钉法也要重装,否则会拿到上一次装的那棵树
  const nm = join(bundle, 'node_modules')
  if (!existsSync(join(nm, '@deepseek-ai', 'dsh', 'lib', 'bin.js')) || !existsSync(koffiNative(nm))) npmInstallDsh(bundle)
  assertKoffi(nm)
  assertSingleZod(nm)

  const stage = join(OUT, 'stage')
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(join(stage, 'lib'), { recursive: true })
  for (const so of NODE_LIBS) copyFileSync(join(rt, 'lib', so), join(stage, 'lib', so))
  copyFileSync(join(rt, 'openssl.cnf'), join(stage, 'openssl.cnf'))
  cpSync(join(bundle, 'node_modules'), join(stage, 'app', 'node_modules'), { recursive: true })
  copyFileSync(join(bundle, 'package.json'), join(stage, 'app', 'package.json'))
  // mkdirSync 会把路径凭空造出来,所以 node-pty 万一不在顶层(npm 的提升不是契约),
  // pty.node 会被放进一个没人 require 的空目录,手机上的终端静默失效。先断言。
  const pty = join(stage, 'app', 'node_modules', 'node-pty')
  if (!existsSync(pty)) throw new Error(`node-pty 不在 ${pty},npm 布局变了`)
  const prebuild = join(pty, 'prebuilds', 'android-arm64')
  mkdirSync(prebuild, { recursive: true })
  copyFileSync(join(rt, 'pty.node'), join(prebuild, 'pty.node'))
  // Android 不许 App 建硬链接,dsh 里用 link 发布文件的两处换成回退实现,见 android-link-fallback.mjs
  patchHardLinks(join(stage, 'app', 'node_modules'))
  // App 不能 open 沙箱外的目录,附件入库却会 fsync 到文件系统根,见 android-dirsync-fallback.mjs
  // (必须排在 patchHardLinks 之后:两个补丁给 attachment-local 注入的前导段要按这个顺序叠)
  patchDirSync(join(stage, 'app', 'node_modules'))
  // 会话锁的原生 flock 没有 android 构建,改走 koffi,见 android-flock-shim.mjs
  patchFlock(join(stage, 'app', 'node_modules'))
  // 取 Node 内部模块的原生件也没有 android 构建,而 0.2 的 app-boot 直奔它、不带回退,
  // 见 android-require-builtin-fallback.mjs
  patchRequireBuiltin(join(stage, 'app', 'node_modules'))
  const office = await officeComponent(bundle, join(stage, 'app', 'node_modules'))
  prune(join(stage, 'app', 'node_modules'))
  // 裁剪不该碰到它,但打进 tar 之前再确认一次:这一份没了手机上就发不出消息
  assertKoffi(join(stage, 'app', 'node_modules'))
  assertSingleZod(join(stage, 'app', 'node_modules'))
  writeHomeSkeleton(join(stage, 'home'))
  const manifest = JSON.stringify({ node: pin.node, dsh: pin.dsh, app: pkg.version, office }, null, 2) + '\n'
  writeFileSync(join(stage, 'manifest.json'), manifest)

  const jni = join(OUT, 'jniLibs', 'arm64-v8a')
  mkdirSync(jni, { recursive: true })
  copyFileSync(join(rt, 'node'), join(jni, 'libnode.so'))
  const assets = join(OUT, 'assets')
  mkdirSync(assets, { recursive: true })
  // 同一份 manifest 再单独放一份:App 判断已解压的运行时是否还是包里这份,不必翻 158 MB 的 tar
  writeFileSync(join(assets, 'dsh-runtime-manifest.json'), manifest)
  const tarPath = join(assets, 'dsh-runtime.tar')
  rmSync(tarPath, { force: true })
  execFileSync(tar, ['-cf', tarPath, '-C', stage, '.'], { stdio: 'inherit' })
  rmSync(stage, { recursive: true, force: true })
  log(`Office 引擎 ${office.version} 不进包:下载 ${(office.bytes / 1048576).toFixed(1)} MB,解开 ${(office.unpacked / 1048576).toFixed(1)} MB`)
  log(`libnode.so ${(statSync(join(jni, 'libnode.so')).size / 1048576).toFixed(1)} MB,dsh-runtime.tar ${(statSync(tarPath).size / 1048576).toFixed(1)} MB`)
}

if (process.argv[2] === 'mirror') await mirror()
else await assemble()
