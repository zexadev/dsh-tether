//! Android 本地模式:在手机上起内置的 Node + dsh,经本地注入代理把 web UI 交给 WebView。
//!
//! 运行时分两处:Node 可执行文件以 `libnode.so` 打在 APK 原生库目录(Android 10+ 只允许
//! exec 那里的文件),其余(共享库、dsh 依赖树、DSH_HOME 骨架)在 assets 里的一个 tar,
//! 首启解压到应用数据目录。dsh 0.1.2 起 index/api 要求认证 cookie,而 WebView 里的
//! dsh 界面在 iframe 内(跨站,Strict cookie 不带),所以和远程模式一样在本地起一个
//! 逐请求注入 cookie 的代理,iframe 只看见代理端口。
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use anyhow::{bail, Context as _, Result};
use tether_core::i18n::t;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tether_core::{read_request_head, rewrite_request_head, ProxyAuth};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

/// 本地模式的代理端口。与远程主机按 EndpointId 派生的端口同在 20000–31999 段,
/// 「本机」这个源固定用段尾这一个,web UI 的 localStorage 与任何远程主机都不串。
const LOCAL_PROXY_PORT: u16 = 31999;
/// 本 crate 编出的动态库名,进程里一定已加载,用它在映射表里找原生库目录
const SELF_LIB: &str = "/libdsh_tether_app_lib.so";
/// 运行时 tar 在 APK 里的路径
const RUNTIME_ASSET: &str = "assets/dsh-runtime.tar";
/// 同一份 manifest 在 APK 里另放的一份,用来判断已解压的运行时是不是包里这份
const RUNTIME_MANIFEST: &str = "assets/dsh-runtime-manifest.json";
/// 日志环形缓冲行数;够看清启动失败的原因
const LOG_LINES: usize = 200;
/// 内置插件的包名,与 package.json 的 name 一致;运行时骨架按它铺进 profile 的 node_modules
const PLUGIN_NAME: &str = "dsh-plugin-tether";

pub struct LocalHost {
    child: Child,
    proxy_port: u16,
    /// 代理的 accept 循环;stop 时必须中止,否则监听套接字一直占着固定端口,
    /// 下次启动只能退到随机端口,web UI 的 localStorage 就换了源
    proxy_task: tauri::async_runtime::JoinHandle<()>,
    log: Arc<Mutex<VecDeque<String>>>,
    /// 起好的那一刻;界面上「已运行多久」从它算
    started: std::time::Instant,
}

/// 「本机」页上那几个数
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalInfo {
    /// 这个安装包里带的 dsh 与 Node 版本
    dsh: String,
    node: String,
    /// DSH_HOME:会话、设置、工作区记录都在这下面
    dir: String,
    /// 在跑的时候:node 进程占的物理内存(字节)和已经跑了多久(秒)。没在跑为空
    memory: Option<u64>,
    uptime: Option<u64>,
}

/// 安装包里那份清单写的两个版本号(dsh, node)。进程活着的时候安装包不会变,读一次就够
fn bundled_versions() -> (String, String) {
    static CACHE: OnceLock<(String, String)> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            let text = layout().and_then(|l| manifest_in_apk(&l.apk)).unwrap_or_default();
            let value: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
            let pick = |key: &str| value.get(key).and_then(|v| v.as_str()).unwrap_or_default().to_string();
            (pick("dsh"), pick("node"))
        })
        .clone()
}

pub fn info(app: &AppHandle, host: Option<&LocalHost>) -> Result<LocalInfo> {
    let (dsh, node) = bundled_versions();
    Ok(LocalInfo {
        dsh,
        node,
        dir: data_dir(app)?.join("dsh-home").to_string_lossy().into_owned(),
        memory: host.and_then(LocalHost::memory),
        uptime: host.map(|h| h.started.elapsed().as_secs()),
    })
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LocalStateEvent {
    status: &'static str,
    detail: String,
    /// 解压走到百分之几(0–99);别的阶段没有
    progress: Option<u8>,
}

fn emit(app: &AppHandle, status: &'static str, detail: impl Into<String>) {
    let _ = app.emit("local:state", LocalStateEvent { status, detail: detail.into(), progress: None });
}

/// 数读过多少字节的读取器:解压进度按它算
struct Counting<R> {
    inner: R,
    read: Arc<AtomicU64>,
}

impl<R: std::io::Read> std::io::Read for Counting<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.read.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

/// APK 原生库目录与 APK 本体路径。进程已加载本 crate 的 .so,`/proc/self/maps`
/// 里就有它的绝对路径,同一目录就是原生库目录。APK 不从映射表里挑:进程里还
/// 映射着 WebView 等别的包的 base.apk,按顺序取会拿错;安装目录的布局是固定的
/// `<install dir>/lib/<abi>/` 与 `<install dir>/base.apk`,从库目录反推即可。
struct Layout {
    native_lib_dir: PathBuf,
    apk: PathBuf,
}

fn layout() -> Result<Layout> {
    let maps = std::fs::read_to_string("/proc/self/maps").context(t("读不到 /proc/self/maps", "cannot read /proc/self/maps"))?;
    let native_lib_dir = maps
        .lines()
        .filter_map(|line| line.split_whitespace().nth(5))
        .find(|path| path.ends_with(SELF_LIB))
        .and_then(|path| Path::new(path).parent().map(Path::to_path_buf))
        .context(t("映射表里找不到本应用的原生库目录", "the app native library directory is not in the memory map"))?;
    let apk = native_lib_dir
        .parent()
        .and_then(Path::parent)
        .map(|install| install.join("base.apk"))
        .filter(|p| p.is_file())
        .context(t("原生库目录旁找不到 base.apk", "no base.apk next to the native library directory"))?;
    Ok(Layout { native_lib_dir, apk })
}

fn node_binary(layout: &Layout) -> PathBuf {
    layout.native_lib_dir.join("libnode.so")
}

/// 只有带 libnode.so 的构建(arm64)才有本地模式;其余 ABI 与 iOS 没有这个入口
pub fn available() -> bool {
    layout().map(|l| node_binary(&l).is_file()).unwrap_or(false)
}

fn data_dir(app: &AppHandle) -> Result<PathBuf> {
    app.path().app_data_dir().context(t("取不到应用数据目录", "cannot locate the app data directory"))
}

fn runtime_dir(app: &AppHandle) -> Result<PathBuf> {
    Ok(data_dir(app)?.join("dsh-runtime"))
}

/// 已解压的运行时是不是这个 APK 里的那份:逐字比对 manifest(App 版本 + 内置的 Node 与 dsh
/// 版本)。只比 App 版本会漏掉「版本号没动但换了内置 dsh」的构建,手机上留着旧运行时还以为已就绪。
/// 不比对 tar 内容:158 MB,每次启动都读不值当,manifest 变了就说明 tar 变了。
fn runtime_ready(apk: &Path, dir: &Path) -> bool {
    let Ok(unpacked) = std::fs::read_to_string(dir.join("manifest.json")) else { return false };
    let Ok(packed) = manifest_in_apk(apk) else { return false };
    unpacked.trim() == packed.trim()
}

fn manifest_in_apk(apk: &Path) -> Result<String> {
    use std::io::Read as _;
    let mut zip = zip::ZipArchive::new(std::fs::File::open(apk)?)?;
    let mut entry = zip.by_name(RUNTIME_MANIFEST)?;
    let mut text = String::new();
    entry.read_to_string(&mut text)?;
    Ok(text)
}

/// 从 APK 里把运行时 tar 解到数据目录。先解到临时目录再改名,半途被杀不会留下
/// 「看似就绪」的残缺目录。进度按读过的 tar 字节占整个 tar 的比例报给前端:
/// 两万五千个文件大小相差很远,按文件数算的话前半程飞快、后半程像卡住。
fn extract_runtime(app: &AppHandle, apk: &Path, dir: &Path) -> Result<()> {
    let tmp = extracting_dir(dir);
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp)?;
    let file = std::fs::File::open(apk).context(t("打不开 APK", "cannot open the APK"))?;
    let mut zip = zip::ZipArchive::new(file).context(t("APK 不是有效的 zip", "the APK is not a valid zip"))?;
    let entry = zip.by_name(RUNTIME_ASSET).context(t("APK 里没有运行时,这个构建不含本地模式", "the APK carries no runtime; this build has no local mode"))?;
    // size() 是解开之后的大小,也就是整个 tar 有多少字节
    let total = entry.size().max(1);
    let read = Arc::new(AtomicU64::new(0));
    let mut archive = tar::Archive::new(Counting { inner: entry, read: read.clone() });
    let mut count = 0usize;
    let mut shown = None;
    for item in archive.entries().context(t("运行时 tar 损坏", "the runtime archive is damaged"))? {
        let mut item = item?;
        item.unpack_in(&tmp)?;
        count += 1;
        // 封顶 99:解完还要改名,那一步做完才算好
        let percent = (read.load(Ordering::Relaxed).saturating_mul(100) / total).min(99) as u8;
        if shown != Some(percent) {
            shown = Some(percent);
            let detail = format!("{}{count}", t("正在解压运行时… 已解出 ", "Unpacking the runtime… files so far: "));
            let _ = app.emit("local:state", LocalStateEvent { status: "extracting", detail, progress: Some(percent) });
        }
    }
    // 换运行时(升级 App)不该把人下好的 Office 引擎丢掉:旧目录里装着的要还是新清单要的那一版,
    // 先挪进新目录再换。版本对不上的不带,留着也没人用
    if let Some(spec) = office_spec() {
        let (old, new) = (office_dir(dir, &spec), office_dir(&tmp, &spec));
        if office_installed(&old, &spec) {
            if let Some(parent) = new.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::rename(&old, &new);
        }
    }
    let _ = std::fs::remove_dir_all(dir);
    std::fs::rename(&tmp, dir).context(t("运行时目录改名失败", "cannot rename the runtime directory"))?;
    Ok(())
}

/// 解压同一时刻只许一个;删除运行时也拿它,等后台那次解压跑完再删(见 `start` 与 `remove`)
static EXTRACTING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 解到一半用的临时目录:`dsh-runtime.extracting`
fn extracting_dir(runtime: &Path) -> PathBuf {
    runtime.with_extension("extracting")
}

/// 本机 DSH 在这台手机上占了多少(字节)
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalStorage {
    /// 解压出来的运行时(Node 的共享库和 dsh 的依赖树),删了下次启动会从安装包里再解一份
    runtime: u64,
    /// DSH_HOME:会话、设置、工作区记录、附件,删了就没有了
    data: u64,
}

/// 一个目录在盘上实际占了多少:按文件和目录各自占的块数算(每块 512 字节),不是文件长度之和。
/// 运行时是两万多个小文件,每个都要占满整块,按长度加起来会少报两成(实测 249 MB 对 du 的 314 MB)。
/// 不跟符号链接走;读不了的跳过
fn dir_size(path: &Path) -> u64 {
    use std::os::unix::fs::MetadataExt as _;
    let own = std::fs::symlink_metadata(path).map(|m| m.blocks() * 512).unwrap_or(0);
    let Ok(entries) = std::fs::read_dir(path) else { return 0 };
    own + entries
        .flatten()
        .map(|entry| match entry.file_type() {
            Ok(kind) if kind.is_dir() => dir_size(&entry.path()),
            Ok(kind) if kind.is_file() => entry.metadata().map(|m| m.blocks() * 512).unwrap_or(0),
            _ => 0,
        })
        .sum::<u64>()
}

/// 要走一遍两万多个文件,调用方放到阻塞线程里
pub fn storage(app: &AppHandle) -> Result<LocalStorage> {
    let data = data_dir(app)?;
    let runtime = data.join("dsh-runtime");
    Ok(LocalStorage {
        runtime: dir_size(&runtime) + dir_size(&extracting_dir(&runtime)),
        data: dir_size(&data.join("dsh-home")),
    })
}

/// 删掉解压出来的运行时;`with_data` 时连 DSH_HOME 一起删。调用方保证 dsh 已经停了。
/// 后台要是还有一次解压在跑(启动被取消后它停不下来),等它跑完再删,不然它会把目录又写回来。
pub fn remove(app: &AppHandle, with_data: bool) -> Result<()> {
    let _one = EXTRACTING.lock().unwrap_or_else(|e| e.into_inner());
    let data = data_dir(app)?;
    let runtime = data.join("dsh-runtime");
    let mut targets = vec![extracting_dir(&runtime), runtime, data.join("tmp")];
    if with_data {
        targets.push(data.join("dsh-home"));
    }
    for dir in targets {
        match std::fs::remove_dir_all(&dir) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e).with_context(|| format!("{}{}", t("删不掉 ", "cannot remove "), dir.display())),
        }
    }
    Ok(())
}

/// 清单里 office 那一项:Office 文档转换引擎(LibreOffice 的 wasm 构建)。它不在安装包里,
/// 要不要由用的人定,要的时候按这里写的地址下、按 sha512 验(见 scripts/build-android-runtime.mjs)
#[derive(serde::Deserialize, Clone)]
struct OfficeSpec {
    /// npm 包名,也就是它在 node_modules 里的相对路径
    name: String,
    version: String,
    /// 压缩包(.tgz)的 SHA-512,十六进制
    sha512: String,
    /// 压缩包多大、解开后多大(字节)
    bytes: u64,
    unpacked: u64,
    urls: Vec<String>,
}

/// 这个安装包有没有登记 Office 引擎;没登记(旧清单、或者以后 dsh 不再用它)就没有这个入口
fn office_spec() -> Option<OfficeSpec> {
    static CACHE: OnceLock<Option<OfficeSpec>> = OnceLock::new();
    CACHE
        .get_or_init(|| {
            let text = layout().and_then(|l| manifest_in_apk(&l.apk)).ok()?;
            let value: serde_json::Value = serde_json::from_str(&text).ok()?;
            serde_json::from_value(value.get("office")?.clone()).ok()
        })
        .clone()
}

fn office_dir(runtime: &Path, spec: &OfficeSpec) -> PathBuf {
    spec.name.split('/').fold(runtime.join("app").join("node_modules"), |dir, part| dir.join(part))
}

/// 装着的是不是清单要的那一版:看它自己的 package.json
fn office_installed(dir: &Path, spec: &OfficeSpec) -> bool {
    let Ok(text) = std::fs::read_to_string(dir.join("package.json")) else { return false };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else { return false };
    value.get("version").and_then(|v| v.as_str()) == Some(spec.version.as_str())
}

/// 「本机」页上 Office 引擎那一行
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeState {
    /// 这个安装包有这个入口
    offered: bool,
    /// 运行时解压过了:引擎是放进运行时目录里的,没解压过没处放
    ready: bool,
    installed: bool,
    /// 要下多少、装上占多少(字节)
    bytes: u64,
    unpacked: u64,
}

pub fn office_state(app: &AppHandle) -> Result<OfficeState> {
    let Some(spec) = office_spec() else {
        return Ok(OfficeState { offered: false, ready: false, installed: false, bytes: 0, unpacked: 0 });
    };
    let runtime = runtime_dir(app)?;
    Ok(OfficeState {
        offered: true,
        ready: layout().map(|l| runtime_ready(&l.apk, &runtime)).unwrap_or(false),
        installed: office_installed(&office_dir(&runtime, &spec), &spec),
        bytes: spec.bytes,
        unpacked: spec.unpacked,
    })
}

/// 下载并装上 Office 引擎。要等下完、拆完才返回,调用方放到阻塞线程里。
/// 下载被叫停时报 "cancelled"(Kotlin 那头定的词)。
/// 先拆到旁边的临时目录、核对过版本再改名:office-kit 看到目录在而包不全会直接报「安装不完整」。
pub fn office_install(app: &AppHandle) -> Result<()> {
    let spec = office_spec().context(t("这个版本没有 Office 引擎可装", "this build offers no Office engine"))?;
    let runtime = runtime_dir(app)?;
    if !runtime_ready(&layout()?.apk, &runtime) {
        bail!("{}", t("先启动一次本机 DSH", "start DSH on this phone once first"));
    }
    let tmp = data_dir(app)?.join("tmp");
    std::fs::create_dir_all(&tmp)?;
    let archive = tmp.join("office-engine.tar");
    tauri_plugin_dshlocal::fetch_archive(app, &spec.urls, &spec.sha512, &archive.to_string_lossy()).map_err(|e| anyhow::anyhow!("{e}"))?;
    // 从这里到改名完,和解压运行时、删除运行时互斥
    let _one = EXTRACTING.lock().unwrap_or_else(|e| e.into_inner());
    let dir = office_dir(&runtime, &spec);
    let staging = dir.with_extension("installing");
    let unpacked = unpack_npm_tar(&archive, &staging).and_then(|()| {
        if !office_installed(&staging, &spec) {
            bail!("{}", t("下到的不是清单里那一版", "the downloaded package is not the version in the manifest"));
        }
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::rename(&staging, &dir).context(t("引擎目录改名失败", "cannot rename the engine directory"))
    });
    let _ = std::fs::remove_file(&archive);
    if unpacked.is_err() {
        let _ = std::fs::remove_dir_all(&staging);
    }
    unpacked
}

/// npm 的包:tar 里每一项都在 `package/` 下面。只收普通文件和目录,路径里不许有往上走的段
fn unpack_npm_tar(archive: &Path, into: &Path) -> Result<()> {
    use std::path::Component;
    let _ = std::fs::remove_dir_all(into);
    std::fs::create_dir_all(into)?;
    let mut tar = tar::Archive::new(std::fs::File::open(archive)?);
    for item in tar.entries().context(t("引擎包损坏", "the engine archive is damaged"))? {
        let mut item = item?;
        let kind = item.header().entry_type();
        if !kind.is_file() && !kind.is_dir() {
            continue;
        }
        let path = item.path()?.into_owned();
        let Ok(rel) = path.strip_prefix("package") else { continue };
        if rel.as_os_str().is_empty() {
            continue;
        }
        if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
            bail!("{}{}", t("引擎包里有越界的路径: ", "the engine archive has a path outside the package: "), path.display());
        }
        let target = into.join(rel);
        if kind.is_dir() {
            std::fs::create_dir_all(&target)?;
            continue;
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        item.unpack(&target)?;
    }
    Ok(())
}

/// 删掉装上的 Office 引擎(没装就什么都不发生)
pub fn office_remove(app: &AppHandle) -> Result<()> {
    let Some(spec) = office_spec() else { return Ok(()) };
    let _one = EXTRACTING.lock().unwrap_or_else(|e| e.into_inner());
    let dir = office_dir(&runtime_dir(app)?, &spec);
    for target in [dir.with_extension("installing"), dir] {
        match std::fs::remove_dir_all(&target) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e).with_context(|| format!("{}{}", t("删不掉 ", "cannot remove "), target.display())),
        }
    }
    Ok(())
}

/// DSH_HOME 只需要 profile 的三个骨架文件;已有就不动,里面是用户的会话与设置。
/// 例外是内置插件自己那个目录,每次启动都照骨架覆盖:升级只换 APK 与运行时,dsh-home 是上次
/// 留下的,里头那份插件会一直停在首次运行时的版本。dsh 0.2 起按插件 package.json 的
/// peerDependencies 判它与运行时兼容与否,不兼容就整个跳过这个 bundle —— 实测 0.1.16 的插件
/// 配 0.2.0-rc.2 的运行时正是如此(`skipping profile bundle "dsh-plugin-tether"`),dsh 照常
/// 起来但界面里插件没了。profiles/web 下的 package.json 与 cordis.patch.yml 不碰:那是用户
/// 加插件、改配置动的地方。
fn ensure_dsh_home(runtime: &Path, home: &Path) -> Result<()> {
    let skeleton = runtime.join("home");
    if !home.join("profiles").join("web").join("package.json").is_file() {
        return copy_dir(&skeleton, home);
    }
    let plugin: PathBuf = ["profiles", "web", "node_modules", PLUGIN_NAME].iter().collect();
    copy_dir(&skeleton.join(&plugin), &home.join(&plugin))
}

fn copy_dir(from: &Path, to: &Path) -> Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// node 的 stdout 第一条有用的行:`dsh web: http://127.0.0.1:<port>/?token=<token>`
fn parse_ready_line(line: &str) -> Option<(u16, String)> {
    let rest = line.trim().strip_prefix("dsh web: http://127.0.0.1:")?;
    let (port, query) = rest.split_once("/?token=")?;
    Some((port.parse().ok()?, query.trim().to_string()))
}

/// 拿启动 token 换认证 cookie:GET /?token= 回 303 + set-cookie。只要 name=value。
async fn exchange_cookie(port: u16, token: &str) -> Result<String> {
    let mut tcp = TcpStream::connect(("127.0.0.1", port)).await.context(t("连不上本机 dsh", "cannot reach the local dsh"))?;
    let req = format!("GET /?token={token} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    tcp.write_all(req.as_bytes()).await?;
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 1024];
    while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 64 * 1024 {
        let n = tcp.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let head = String::from_utf8_lossy(&buf);
    for line in head.lines() {
        if let Some((key, value)) = line.split_once(':') {
            if key.trim().eq_ignore_ascii_case("set-cookie") {
                let pair = value.trim().split(';').next().unwrap_or_default().trim();
                if !pair.is_empty() {
                    return Ok(pair.to_string());
                }
            }
        }
    }
    bail!("{}{}", t("dsh 没有下发认证 cookie,应答首行:", "dsh returned no auth cookie; first response line: "), head.lines().next().unwrap_or_default())
}

/// 本地注入代理:每条入站 TCP 读完请求头改写(Host、cookie、Connection: close),
/// 再原样双向转发到 dsh 端口。与 sidecar 上的代理流是同一套改写。
async fn start_proxy(dsh_port: u16, auth: Arc<ProxyAuth>) -> Result<(u16, tauri::async_runtime::JoinHandle<()>)> {
    let listener = match TcpListener::bind(("127.0.0.1", LOCAL_PROXY_PORT)).await {
        Ok(l) => l,
        Err(_) => TcpListener::bind(("127.0.0.1", 0))
            .await
            .context(t("本地代理监听失败", "the local proxy could not listen"))?,
    };
    let port = listener.local_addr()?.port();
    let task = tauri::async_runtime::spawn(async move {
        loop {
            let Ok((mut tcp, _)) = listener.accept().await else { break };
            let auth = auth.clone();
            tauri::async_runtime::spawn(async move {
                let Ok(head) = read_request_head(&mut tcp).await else { return };
                let head = rewrite_request_head(&head, &auth);
                let Ok(mut upstream) = TcpStream::connect(("127.0.0.1", dsh_port)).await else { return };
                if upstream.write_all(head.as_bytes()).await.is_err() {
                    return;
                }
                let _ = tokio::io::copy_bidirectional(&mut tcp, &mut upstream).await;
            });
        }
    });
    Ok((port, task))
}

fn push_log(log: &Arc<Mutex<VecDeque<String>>>, line: String) {
    let log = log.clone();
    tauri::async_runtime::spawn(async move {
        let mut guard = log.lock().await;
        if guard.len() >= LOG_LINES {
            guard.pop_front();
        }
        guard.push_back(line);
    });
}

/// 起本机 dsh:解压(如需)→ spawn node → 等就绪行 → 换 cookie → 起代理。
/// 返回代理 URL,WebView 加载它即可。
pub async fn start(app: &AppHandle) -> Result<(LocalHost, String)> {
    let layout = layout()?;
    let node = node_binary(&layout);
    if !node.is_file() {
        bail!("{}", t("这个构建不含本地运行时", "this build carries no local runtime"));
    }
    let runtime = runtime_dir(app)?;
    if !runtime_ready(&layout.apk, &runtime) {
        emit(app, "extracting", t("首次使用,正在解压运行时…", "First run: unpacking the runtime…"));
        let app2 = app.clone();
        let apk = layout.apk.clone();
        let dir = runtime.clone();
        tauri::async_runtime::spawn_blocking(move || {
            // 启动被取消时,已经开始的解压停不下来(它在阻塞线程里),会在后台跑完。
            // 这时再点启动,两次解压写的是同一个临时目录,不能同时进行:后来的这次等前一次
            // 结束,再看一眼是不是已经解好了
            let _one = EXTRACTING.lock().unwrap_or_else(|e| e.into_inner());
            if runtime_ready(&apk, &dir) {
                return Ok(());
            }
            extract_runtime(&app2, &apk, &dir)
        })
        .await
        .context(t("解压任务中断", "the unpacking task was interrupted"))??;
    }
    let data = data_dir(app)?;
    let home = data.join("dsh-home");
    ensure_dsh_home(&runtime, &home)?;
    let tmp = data.join("tmp");
    std::fs::create_dir_all(&tmp)?;

    emit(app, "starting", t("正在启动本机 DSH…", "Starting DSH on this phone…"));
    let bin_js = runtime.join("app").join("node_modules").join("@deepseek-ai").join("dsh").join("lib").join("bin.js");
    let mut child = Command::new(&node)
        // cordis 加载器先试 --expose-internals 取内部模块加载器,有了它就不需要
        // node-addon-require-builtin 的原生件(那个没有 android 构建)
        .arg("--expose-internals")
        .arg(&bin_js)
        .args(["web", "--no-open", "--port", "0"])
        .env("LD_LIBRARY_PATH", runtime.join("lib"))
        // Termux 构建的 OpenSSL 会去读它前缀下的配置文件,读不到就退出
        .env("OPENSSL_CONF", runtime.join("openssl.cnf"))
        .env("HOME", &data)
        .env("TMPDIR", &tmp)
        .env("DSH_HOME", &home)
        .env("PATH", "/system/bin:/system/xbin")
        // Office 引擎找字体:它在 Linux 一类的系统上看 $XDG_DATA_DIRS 下各目录的 fonts,
        // 安卓的字体在 /system/fonts。不给的话它找 /usr/share/fonts,报「没有可用的字体」
        .env("XDG_DATA_DIRS", "/system")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context(t("起不了 node", "cannot start node"))?;
    let log = Arc::new(Mutex::new(VecDeque::new()));
    let stdout = child.stdout.take().context(t("拿不到 stdout", "cannot capture stdout"))?;
    let stderr = child.stderr.take().context(t("拿不到 stderr", "cannot capture stderr"))?;
    {
        let log = log.clone();
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                push_log(&log, line);
            }
        });
    }
    let mut lines = BufReader::new(stdout).lines();
    let ready = tokio::time::timeout(std::time::Duration::from_secs(90), async {
        while let Some(line) = lines.next_line().await? {
            if let Some(found) = parse_ready_line(&line) {
                return Ok::<_, anyhow::Error>(Some(found));
            }
            push_log(&log, line);
        }
        Ok(None)
    })
    .await;
    let (dsh_port, token) = match ready {
        Ok(Ok(Some(found))) => found,
        Ok(Ok(None)) => {
            let tail = log.lock().await.iter().rev().take(8).cloned().collect::<Vec<_>>();
            bail!("{}{}", t("本机 DSH 启动失败:", "DSH failed to start on this phone: "), tail.into_iter().rev().collect::<Vec<_>>().join(" | "))
        }
        Ok(Err(e)) => bail!("{}{e:#}", t("读取 DSH 输出失败:", "cannot read the DSH output: ")),
        Err(_) => bail!("{}", t("本机 DSH 90 秒内未就绪", "DSH did not become ready within 90 seconds")),
    };
    {
        let log = log.clone();
        tauri::async_runtime::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                push_log(&log, line);
            }
        });
    }
    let cookie = exchange_cookie(dsh_port, &token).await?;
    let auth = Arc::new(ProxyAuth { cookie, authority: format!("127.0.0.1:{dsh_port}") });
    let (proxy_port, proxy_task) = start_proxy(dsh_port, auth).await?;
    let url = format!("http://127.0.0.1:{proxy_port}/");
    Ok((LocalHost { child, proxy_port, proxy_task, log, started: std::time::Instant::now() }, url))
}

impl LocalHost {
    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/", self.proxy_port)
    }

    /// 进程是否还活着;死了就不该再把 URL 交给 WebView
    pub fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    pub async fn stop(mut self) {
        self.proxy_task.abort();
        let _ = self.child.kill().await;
    }

    /// node 进程此刻占的物理内存(字节):/proc/<pid>/status 里的 VmRSS。
    /// 只算 node 自己,dsh 跑工具时另起的子进程不在内
    fn memory(&self) -> Option<u64> {
        let pid = self.child.id()?;
        let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
        let line = status.lines().find_map(|l| l.strip_prefix("VmRSS:"))?;
        let kb: u64 = line.trim().trim_end_matches("kB").trim().parse().ok()?;
        Some(kb * 1024)
    }

    pub async fn log_tail(&self) -> Vec<String> {
        self.log.lock().await.iter().cloned().collect()
    }
}
