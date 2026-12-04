//! DSH Tether 手机端 Rust 核心:iroh 连接、配对、审批事件转发。
//!
//! 前端只做渲染与两个按钮;连接生命周期全在这层。按「打开 app 时连接」设计,
//! 无后台常驻(Android doze 语义下这是产品决定,不是缺陷)。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(target_os = "android")]
mod local;
#[cfg(target_os = "android")]
mod system_dns;

use anyhow::{bail, Context as _, Result};
use tether_core::i18n::t;
use iroh::endpoint::presets;
use iroh::{Endpoint, EndpointId};
use tether_core::{
    load_or_create_secret, pair_fail_text, read_line_bounded, write_line, write_private, Wire, ALPN,
    MAX_LINE,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, Mutex};

#[derive(Default)]
struct AppState {
    ep: Mutex<Option<Endpoint>>,
    /// 在线连接的决定发送端;None = 未连接
    outgoing: Mutex<Option<mpsc::Sender<Wire>>>,
    /// 本地代理监听端口;WebView 指向它即拿到主机的完整 dsh web UI
    proxy_port: Mutex<Option<u16>>,
    /// 当前这条 iroh 连接;换连接时要主动关掉它
    conn: Mutex<Option<iroh::endpoint::Connection>>,
    /// 当前这条连接的代理监听任务;换连接时要先停掉它,端口才让得出来
    proxy_task: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    /// 连接请求的序号,每发起一次加一。连上要等一会儿,这期间人可能已经点了别的;
    /// 结果回来时序号对不上,这次就算过时:不再顶上去,也不再报状态(见 `supersede`)
    attempt: AtomicU64,
    /// 本地模式:手机上跑着的 dsh(仅 Android arm64 构建有)
    #[cfg(target_os = "android")]
    local: Mutex<Option<local::LocalHost>>,
    /// 同一时刻只起一个本机 dsh:启动的全程拿着它(见 `local_start`)
    #[cfg(target_os = "android")]
    local_gate: Mutex<()>,
    /// 正在进行的那次启动;`local_stop` 靠它把启动叫停
    #[cfg(target_os = "android")]
    local_starting: Mutex<Option<std::sync::Arc<StartToken>>>,
}

/// 一次正在进行的本机启动。首次启动要解压两万多个文件,几十秒;人不想等了点「取消」,
/// `local_stop` 就置上 cancelled 再叫醒它,启动那头随即收手。
#[cfg(target_os = "android")]
#[derive(Default)]
struct StartToken {
    cancelled: std::sync::atomic::AtomicBool,
    wake: tokio::sync::Notify,
}

/// 一台已配对主机
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct HostRecord {
    id: String,
    /// 配对时用户给这台主机起的名字;空则前端显示 ID 前缀
    #[serde(default)]
    label: String,
    /// 上次连上它是什么时候(Unix 秒);0 = 不知道(这一项是后加的,老记录里没有)
    #[serde(default)]
    last_used: u64,
}

/// 手机侧的主机簿:配过的都留着,不必为换一台重填凭证
#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct HostBook {
    hosts: Vec<HostRecord>,
    /// 上次连的那台,下次打开直接用
    current: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct StateEvent {
    status: &'static str,
    detail: String,
    /// 断开的原因码(见 `Coded`);不是断开,或者没有可分的原因时为空
    code: String,
    /// 这条说的是一次配对(从发起到连上或没成),不是现有那条连接。配对没成时现有连接
    /// 原样留着,界面不能把这条 disconnected 当成它断了
    pairing: bool,
}

/// 带原因码的失败。界面要按原因分情况(码不对就得换一个码,连不上可以原样重试),而报错句子
/// 是给人看的、还分中英文,不能拿去比对,所以码另带一份。Display 只出句子。
/// 码的取值:主机发来的配对失败码原样带出(tether-core 的 `PAIR_*`),另加
///   unreachable   连不上主机
///   pair-refused  配对时主机没给应答就断了
///   closed        连上之后断的
///   user          人自己断开的(见 `disconnect`)
#[derive(Debug)]
struct Coded {
    code: String,
    text: String,
}

impl Coded {
    fn new(code: impl Into<String>, text: impl Into<String>) -> Self {
        Self { code: code.into(), text: text.into() }
    }
}

impl std::fmt::Display for Coded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.text)
    }
}

impl std::error::Error for Coded {}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ApprovalEvent {
    id: String,
    tool_name: String,
    reason: String,
}

fn data_dir(app: &AppHandle) -> Result<PathBuf> {
    app.path().app_data_dir().context(t("取不到应用数据目录", "cannot locate the app data directory"))
}

fn host_book_path(app: &AppHandle) -> Result<PathBuf> {
    Ok(data_dir(app)?.join("hosts.json"))
}

fn load_book(app: &AppHandle) -> HostBook {
    let Ok(path) = host_book_path(app) else { return HostBook::default() };
    if let Ok(bytes) = std::fs::read(&path) {
        if let Ok(book) = serde_json::from_slice::<HostBook>(&bytes) {
            return book
        }
    }
    // 单主机时代的 host.json:读一次迁移过来,免得老用户要重新配对
    let Ok(dir) = data_dir(app) else { return HostBook::default() };
    let legacy = dir.join("host.json");
    let Ok(bytes) = std::fs::read(&legacy) else { return HostBook::default() };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else { return HostBook::default() };
    let Some(id) = value.get("id").and_then(|v| v.as_str()) else { return HostBook::default() };
    HostBook {
        hosts: vec![HostRecord { id: id.to_string(), label: String::new(), last_used: 0 }],
        current: Some(id.to_string()),
    }
}

// 这份清单记着每台已配对电脑的公钥;手机侧同样按私密文件写。
fn save_book(app: &AppHandle, book: &HostBook) -> Result<()> {
    let path = host_book_path(app)?;
    write_private(&path, &serde_json::to_vec_pretty(book)?)
}

/// 记下这台刚连上过。写不进去不算事:它只影响列表里「上次使用」那行字
fn touch_host(app: &AppHandle, id: &str) {
    let mut book = load_book(app);
    let Some(host) = book.hosts.iter_mut().find(|h| h.id == id) else { return };
    host.last_used = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let _ = save_book(app, &book);
}

fn emit_state(app: &AppHandle, status: &'static str, detail: impl Into<String>, pairing: bool) {
    let _ = app.emit("remote:state", StateEvent { status, detail: detail.into(), code: String::new(), pairing });
}

/// 报错连同它的原因链排成一句给人看的话(「连不上主机: timed out」)。
/// 底层的错误常常一层套一层、每层说的是同一句:实测安卓上 iroh 连接超时,照 `{:#}` 排出来是
/// 「…: timed out: timed out: timed out」。和前一段说得一样的、或者前一段末尾已经带着的,不再重复。
fn chain_text(e: &anyhow::Error) -> String {
    let mut parts: Vec<String> = Vec::new();
    for cause in e.chain() {
        let text = cause.to_string();
        let said = parts.last().is_some_and(|prev| *prev == text || prev.ends_with(&format!(": {text}")));
        if !said {
            parts.push(text);
        }
    }
    parts.join(": ")
}

fn emit_disconnected(app: &AppHandle, detail: impl Into<String>, code: impl Into<String>, pairing: bool) {
    let _ = app.emit("remote:state", StateEvent { status: "disconnected", detail: detail.into(), code: code.into(), pairing });
}

async fn get_or_init_endpoint(app: &AppHandle, state: &AppState) -> Result<Endpoint> {
    let mut guard = state.ep.lock().await;
    if let Some(ep) = guard.as_ref() {
        return Ok(ep.clone());
    }
    let secret = load_or_create_secret(&data_dir(app)?.join("identity.key"))?;
    // 解析器头一回查询就去读系统 DNS,那时还没交接的话读不到、只剩公共 DNS(下次换网才重读);交接排在界面线程上,这里等它一下
    #[cfg(target_os = "android")]
    system_dns::wait_ready().await;
    let ep = Endpoint::builder(presets::N0)
        .secret_key(secret)
        .bind()
        .await
        .context(t("iroh endpoint 启动失败", "failed to start the iroh endpoint"))?;
    *guard = Some(ep.clone());
    Ok(ep)
}

/// 发起一次新的连接请求:现有那条连接和还在路上的请求就此作废,返回这次的序号。
/// 人点了「连接」,从那一刻起要连的就是新点的这台。旧连接要是留到新的连上才撤,
/// 新的没连上时它就成了界面上已经不算数、却还活着占着端口的一条。
async fn supersede(state: &AppState) -> u64 {
    // 先拿住发送端这把锁再动别的:连接顶上去的那一段(见 run_connection_inner)也先拿它,两边不会交错
    let mut outgoing = state.outgoing.lock().await;
    let attempt = state.attempt.fetch_add(1, Ordering::SeqCst) + 1;
    // 摘掉发送端:旧连接收尾时认不出自己还是「当前那条」,不会再报一次「连接已断开」
    outgoing.take();
    if let Some(old) = state.conn.lock().await.take() {
        old.close(0u32.into(), b"replaced");
    }
    // abort 之后等它 join 完,监听口才真的让出来(理由同 run_connection_inner 里那段)
    if let Some(task) = state.proxy_task.lock().await.take() {
        task.abort();
        let _ = task.await;
    }
    state.proxy_port.lock().await.take();
    attempt
}

/// 连接 actor:发首行(Pair 或 Hello),配对成功即持久化 host,
/// 之后读侧转事件给前端、写侧从 mpsc 取决定,断开清理并广播状态。
/// attempt 是这次请求的序号;配对不带(None):配对成了就是换到这台,不存在过时一说。
async fn run_connection(app: AppHandle, peer: EndpointId, first: Wire, pair_label: Option<String>, attempt: Option<u64>) {
    let pairing = matches!(first, Wire::Pair { .. });
    match run_connection_inner(&app, peer, first, pair_label, attempt).await {
        Err(e) => {
            // 等结果的时候人已经点了别的:这次没连上不用再报,报了反而盖掉新那次的状态
            if attempt.is_some_and(|n| app.state::<AppState>().attempt.load(Ordering::SeqCst) != n) {
                return;
            }
            let code = e.downcast_ref::<Coded>().map(|c| c.code.clone()).unwrap_or_default();
            emit_disconnected(&app, chain_text(&e), code, pairing)
        }
        // 走到这儿连接早就立住了,不管它当初是不是配对来的,断的都是现有那条
        Ok(true) => emit_disconnected(&app, t("连接已断开", "Connection closed"), "closed", false),
        // 旧连接在收尾,当前那条还活着 —— 不能替它报断开
        Ok(false) => {}
    }
}

async fn run_connection_inner(
    app: &AppHandle,
    peer: EndpointId,
    first: Wire,
    pair_label: Option<String>,
    attempt: Option<u64>,
) -> Result<bool> {
    let pairing = matches!(first, Wire::Pair { .. });
    emit_state(app, "connecting", t("正在连接主机…", "Connecting to the computer…"), pairing);
    let state = app.state::<AppState>();
    let ep = get_or_init_endpoint(app, &state).await?;
    let conn = ep
        .connect(peer, ALPN)
        .await
        .context(Coded::new("unreachable", t("连不上主机(插件未运行、ID 不对或网络不可达)", "cannot reach the computer (plugin not running, wrong ID, or no route)")))?;
    let (mut send, mut recv) = conn.open_bi().await.context(t("打开控制流失败", "failed to open the control stream"))?;

    write_line(&mut send, &serde_json::to_string(&first)?).await?;
    if pairing {
        let resp = read_line_bounded(&mut recv, MAX_LINE)
            .await
            .context(Coded::new("pair-refused", t("配对被主机拒绝(配对码错误或窗口已关闭)", "the computer refused the pairing (wrong code, or its window is gone)")))?;
        match serde_json::from_str::<Wire>(&resp)? {
            Wire::PairOk => {
                let id = peer.to_string();
                let label = pair_label.unwrap_or_default();
                let mut book = load_book(app);
                match book.hosts.iter_mut().find(|h| h.id == id) {
                    Some(existing) => existing.label = label,
                    None => book.hosts.push(HostRecord { id: id.clone(), label, last_used: 0 }),
                }
                book.current = Some(id);
                save_book(app, &book)?;
            }
            Wire::PairFail { reason } => {
                let text = format!("{}{}", t("配对失败: ", "pairing failed: "), pair_fail_text(&reason));
                return Err(Coded::new(reason, text).into());
            }
            _ => bail!("{}", t("配对应答不符合协议", "the pairing reply does not follow the protocol")),
        }
    }

    let (tx, mut rx) = mpsc::channel::<Wire>(16);
    // 从这里到报出「已连接」是一整段,全程拿着发送端这把锁,和 `supersede` 互斥:
    // 要么这段先做完、之后被整条撤掉,要么对方先到、这里看见自己已经过时就不上了
    let mut outgoing = state.outgoing.lock().await;
    match attempt {
        Some(n) if state.attempt.load(Ordering::SeqCst) != n => {
            conn.close(0u32.into(), b"superseded");
            return Ok(false);
        }
        Some(_) => {}
        // 配对成了就换到这台:还在路上的别的连接请求从此作废
        None => {
            state.attempt.fetch_add(1, Ordering::SeqCst);
        }
    }
    // 先换发送端再拆旧连接:反过来的话旧连接收尾时会认出自己还是「当前那条」,
    // 于是清掉发送端并广播断开,新连接刚连上就被判死
    *outgoing = Some(tx.clone());

    // 旧连接不会自己走:iroh 有 keep-alive,没人关它就一直活着,它的监听口也就
    // 一直占着按主机派生的那个端口,新连接只能退回 OS 随机端口 —— 对 dsh 来说
    // 是换了个源,按源存的状态全空。关连接只让监听任务「将要」退出,abort 后
    // 等它 join 完才能确定 TcpListener 真的 drop 了,否则下面照样绑不上。
    if let Some(old) = state.conn.lock().await.take() {
        old.close(0u32.into(), b"replaced");
    }
    if let Some(task) = state.proxy_task.lock().await.take() {
        task.abort();
        let _ = task.await;
    }
    *state.conn.lock().await = Some(conn.clone());

    // 本地代理:每条入站 TCP 对应一条 iroh 代理流,WebView 由此拿到主机的完整
    // dsh web UI。端口按主机派生,同一台主机每次都是同一个源(见 proxy_port_for)。
    match start_proxy(app.clone(), conn.clone()).await {
        Ok((port, task)) => {
            *state.proxy_task.lock().await = Some(task);
            *state.proxy_port.lock().await = Some(port);
            let _ = app.emit("remote:proxy-ready", serde_json::json!({ "url": format!("http://127.0.0.1:{port}/") }));
        }
        Err(e) => emit_state(app, "connecting", format!("{}{e:#}", t("代理启动失败: ", "proxy failed to start: ")), pairing),
    }
    touch_host(app, &peer.to_string());
    emit_state(app, "connected", t("已连接", "Connected"), pairing);
    watch_path(app.clone(), conn.clone());
    drop(outgoing);

    let writer = async {
        while let Some(msg) = rx.recv().await {
            let line = serde_json::to_string(&msg).expect("Wire is serializable");
            if write_line(&mut send, &line).await.is_err() {
                break;
            }
        }
    };
    let reader = async {
        loop {
            let line = match read_line_bounded(&mut recv, MAX_LINE).await {
                Ok(l) => l,
                Err(_) => break,
            };
            match serde_json::from_str::<Wire>(&line) {
                Ok(Wire::Approval { id, tool_name, reason }) => {
                    let _ = app.emit("remote:approval", ApprovalEvent { id, tool_name, reason });
                }
                Ok(Wire::ApprovalCancel { id }) => {
                    let _ = app.emit("remote:approval-cancel", serde_json::json!({ "id": id }));
                }
                _ => {}
            }
        }
    };
    // 任何一侧结束就算这条连接完了。写侧平时一直阻塞在 rx.recv() 上,链路死掉只有
    // 读侧会报错;等两侧都结束就等于永远不结束,前端于是一直停在「已连接」。
    tokio::select! {
        _ = writer => {}
        _ = reader => {}
    }
    // 收尾时自己还是不是「当前那条」。旧连接晚一步收尾会把新连接刚装上的发送端
    // 一起清掉,新连接从此发不出审批决定,界面还会在刚连上后立刻跳回「未连接」。
    let mut current = state.outgoing.lock().await;
    let was_current = current.as_ref().is_some_and(|cur| cur.same_channel(&tx));
    if was_current {
        *current = None;
        drop(current);
        state.conn.lock().await.take();
        state.proxy_task.lock().await.take();
    }
    Ok(was_current)
}

/// 把这条连接当前走的路径(direct=打洞直连 / relay=经中转)报给前端,变了就再报。
/// 连接刚建立时通常先走 relay,打洞成功才切直连;网络切换(Wi-Fi ↔ 移动数据)
/// 也可能退回 relay,所以盯整个连接生命周期,而不是只报一次。
/// 选中路径暂缺(换路中)不报,前端保留上一个值;连接关闭时 stream 结束。
/// 已被替换的旧连接不再报,免得盖掉新连接的状态。
fn watch_path(app: AppHandle, conn: iroh::endpoint::Connection) {
    use n0_future::StreamExt as _;
    tauri::async_runtime::spawn(async move {
        let mut paths = conn.paths_stream();
        let mut last: &'static str = "";
        while let Some(list) = paths.next().await {
            let Some(kind) = list
                .iter()
                .find(|p| p.is_selected())
                .map(|p| if p.is_ip() { "direct" } else { "relay" })
            else {
                continue;
            };
            drop(list);
            if kind == last {
                continue;
            }
            let state = app.state::<AppState>();
            let current = state.conn.lock().await.as_ref().is_some_and(|c| c.stable_id() == conn.stable_id());
            if !current {
                return;
            }
            last = kind;
            let _ = app.emit("remote:path", serde_json::json!({ "kind": kind }));
        }
    });
}

/// 本地代理端口按主机 ID 派生:dsh 的 web UI 把「当前会话」等状态按源存在
/// localStorage 里,端口每次随机就是每次新源、存储为空,页面只能走「连最近
/// 工作区、没有空白会话就新建」那条路——配上一进会话就写入历史的预设
/// (如 Prefab Anchored Standard),每开一次 App 就多一条会话。
/// 不同主机派生出不同端口,各自的存储互不串。范围避开 Android(32768 起)与
/// iOS(49152 起)的临时端口区,降低被出站连接占走的概率。
fn proxy_port_for(peer: &EndpointId) -> u16 {
    let b = peer.as_bytes();
    20000 + u16::from_be_bytes([b[0], b[1]]) % 12000
}

/// 起本地 TCP 监听,每条连接开一条 iroh 代理流转发;返回实际端口和监听任务。
/// 派生端口被占时退回 OS 分配:这一次不记状态,连接本身不受影响。
/// 连接一断监听就关,端口随即让出来给下次重连用(见循环里的注释);换连接时由
/// 调用方 abort 这个任务,那条路不等连接关闭。
async fn start_proxy(
    app: AppHandle,
    conn: iroh::endpoint::Connection,
) -> Result<(u16, tauri::async_runtime::JoinHandle<()>)> {
    let preferred = proxy_port_for(&conn.remote_id());
    let listener = match tokio::net::TcpListener::bind(("127.0.0.1", preferred)).await {
        Ok(listener) => listener,
        Err(_) => tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .context(t("本地代理监听失败", "the local proxy could not listen"))?,
    };
    let port = listener.local_addr()?.port();
    let task = tauri::async_runtime::spawn(async move {
        let _keep_app_alive = app;
        loop {
            let accepted = tokio::select! {
                accepted = listener.accept() => accepted,
                // 连接断了监听口不关,就会一直占着按主机派生的那个端口,下次重连
                // 只能退回 OS 随机端口 —— 对 dsh 来说是换了个源,按源存的状态全空。
                // 而且这个废监听照样 accept,页面看着「连上了」其实每个请求都被丢掉。
                _ = conn.closed() => break,
            };
            let Ok((mut tcp, _)) = accepted else { break };
            let conn = conn.clone();
            tauri::async_runtime::spawn(async move {
                let Ok((mut send, recv)) = conn.open_bi().await else { return };
                let line = serde_json::to_string(&Wire::Proxy).expect("Wire is serializable");
                if write_line(&mut send, &line).await.is_err() {
                    return;
                }
                let mut stream = tokio::io::join(recv, send);
                let _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream).await;
            });
        }
    });
    Ok((port, task))
}

fn parse_peer(peer: &str) -> Result<EndpointId, String> {
    peer.trim().parse().map_err(|e| format!("{}{e}", t("主机 ID 无效: ", "invalid computer ID: ")))
}

#[tauri::command]
fn list_hosts(app: AppHandle) -> HostBook {
    load_book(&app)
}

/// 界面把系统语言报进来,Rust 侧的报错文案照它出中文或英文
#[tauri::command]
fn set_lang(tag: String) {
    tether_core::i18n::set_from_tag(&tag);
}

/// 构建时写死的版本号,避免界面上再手抄一份而漂移
#[tauri::command]
fn app_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// 给已保存的主机改名。凭证不变,只动本地显示名。
#[tauri::command]
fn rename_host(app: AppHandle, id: String, label: String) -> Result<HostBook, String> {
    let mut book = load_book(&app);
    let Some(host) = book.hosts.iter_mut().find(|h| h.id == id) else {
        return Err(t("这台电脑不在已配对列表里", "that computer is not in the paired list").into());
    };
    host.label = label.trim().to_string();
    save_book(&app, &book).map_err(|e| format!("{e:#}"))?;
    Ok(book)
}

/// 把一台电脑从主机簿里删掉。删的要是正连着(或者正在连)的那台,连接跟着撤:
/// 名单里已经没有它了,连接还通着就对不上——界面上找不到这台,它却还占着会话。
#[tauri::command]
async fn forget_host(app: AppHandle, id: String) -> Result<HostBook, String> {
    let mut book = load_book(&app);
    let state = app.state::<AppState>();
    let live = state.conn.lock().await.as_ref().is_some_and(|c| c.remote_id().to_string() == id);
    // current 是最近一次要连的那台:连接可能还在路上,conn 里看不到它
    if live || book.current.as_deref() == Some(id.as_str()) {
        supersede(&state).await;
        emit_disconnected(&app, "", "user", false);
    }
    book.hosts.retain(|h| h.id != id);
    if book.current.as_deref() == Some(id.as_str()) {
        book.current = book.hosts.first().map(|h| h.id.clone());
    }
    save_book(&app, &book).map_err(|e| format!("{e:#}"))?;
    Ok(book)
}

#[tauri::command]
async fn pair(
    app: AppHandle,
    peer: String,
    code: String,
    name: String,
    label: String,
) -> Result<(), String> {
    let peer = parse_peer(&peer)?;
    let code = code.trim().to_string();
    if code.len() != 6 || !code.chars().all(|c| c.is_ascii_digit()) {
        return Err(t("配对码应为 6 位数字", "the pairing code must be 6 digits").into());
    }
    let name = if name.trim().is_empty() { t("我的手机", "My phone").to_string() } else { name.trim().to_string() };
    tauri::async_runtime::spawn(run_connection(
        app,
        peer,
        Wire::Pair { code, name },
        Some(label.trim().to_string()),
        None,
    ));
    Ok(())
}

/// 连接指定主机;不给 id 就连上次那台。选定的会记为 current。
#[tauri::command]
async fn connect(app: AppHandle, id: Option<String>) -> Result<(), String> {
    let mut book = load_book(&app);
    let target = id.or_else(|| book.current.clone()).or_else(|| book.hosts.first().map(|h| h.id.clone()));
    let Some(target) = target else {
        return Err(t("还没有配对过的电脑", "no computer has been paired yet").into());
    };
    if !book.hosts.iter().any(|h| h.id == target) {
        return Err(t("这台电脑不在已配对列表里", "that computer is not in the paired list").into());
    }
    if book.current.as_deref() != Some(target.as_str()) {
        book.current = Some(target.clone());
        save_book(&app, &book).map_err(|e| format!("{e:#}"))?;
    }
    let peer = parse_peer(&target)?;
    let name = t("我的手机", "My phone").to_string();
    let attempt = supersede(&app.state::<AppState>()).await;
    tauri::async_runtime::spawn(run_connection(app, peer, Wire::Hello { name }, None, Some(attempt)));
    Ok(())
}

/// 主动断开(界面上的「断开」,或者连到一半点「取消」):现有连接和还在路上的请求一并撤掉。
/// 本来就没连着也照样报一次,界面据此落到「未连接」。
#[tauri::command]
async fn disconnect(app: AppHandle) {
    supersede(&app.state::<AppState>()).await;
    emit_disconnected(&app, "", "user", false);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalStatus {
    available: bool,
    running: bool,
    url: Option<String>,
}

/// 本地模式状态:这个构建有没有运行时、dsh 是否在跑、在跑的话 WebView 该加载哪个 URL
#[tauri::command]
async fn local_status(app: AppHandle) -> LocalStatus {
    #[cfg(target_os = "android")]
    {
        let state = app.state::<AppState>();
        let mut guard = state.local.lock().await;
        // 进程死了就当没在跑,免得把死 URL 交给 WebView
        if guard.as_mut().is_some_and(|h| !h.alive()) {
            *guard = None;
        }
        return LocalStatus {
            available: local::available(),
            running: guard.is_some(),
            url: guard.as_ref().map(|h| h.url()),
        };
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        LocalStatus { available: false, running: false, url: None }
    }
}

/// 本机 DSH 的那几个数:内置的 dsh / Node 版本、运行目录,在跑的话还有占用内存与已运行时长。
/// 没有本地模式的平台报错
#[tauri::command]
async fn local_info(app: AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let state = app.state::<AppState>();
        let mut guard = state.local.lock().await;
        // 进程死了就当没在跑(和 local_status 同一个判据)
        if guard.as_mut().is_some_and(|h| !h.alive()) {
            *guard = None;
        }
        let info = local::info(&app, guard.as_ref()).map_err(|e| format!("{e:#}"))?;
        return serde_json::to_value(info).map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(t("这个平台没有本地模式", "this platform has no local mode").into())
    }
}

/// 起本机 dsh;已在跑就直接返回现有 URL。启动途中被 `local_stop` 叫停时以 "cancelled" 报错返回
/// (这个词是给界面比对用的,不翻译)。
#[tauri::command]
async fn local_start(app: AppHandle) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        let state = app.state::<AppState>();
        // 已经有一次在起:后来的这次排在它后面,等它起好直接拿现成的 URL
        let _gate = state.local_gate.lock().await;
        {
            let mut guard = state.local.lock().await;
            if let Some(host) = guard.as_mut() {
                if host.alive() {
                    return Ok(host.url());
                }
                *guard = None;
            }
        }
        // 启动的这段时间不拿 local 那把锁:拿着的话 local_stop / local_status 都得等到它起完
        let token = std::sync::Arc::new(StartToken::default());
        *state.local_starting.lock().await = Some(token.clone());
        let started = tokio::select! {
            result = local::start(&app) => result.map_err(|e| format!("{e:#}")),
            // 被叫停:上面那个 future 就此丢弃,起到一半的 node 跟着被杀(kill_on_drop)
            _ = token.wake.notified() => Err("cancelled".to_string()),
        };
        state.local_starting.lock().await.take();
        let (host, url) = started?;
        let mut guard = state.local.lock().await;
        // 刚起好的那一下人点了取消:local_stop 可能已经来过、那时还没东西可停,这里自己收掉
        if token.cancelled.load(Ordering::SeqCst) {
            drop(guard);
            host.stop().await;
            return Err("cancelled".into());
        }
        *guard = Some(host);
        drop(guard);
        // 前台通知让系统别在退后台时收掉进程;起不来只影响保活,不影响使用
        if let Err(e) = tauri_plugin_dshlocal::start_service(&app, "DSH Tether", t("本机 DSH 运行中", "DSH is running on this phone")) {
            eprintln!("[local] {}{e}", t("前台服务启动失败: ", "the foreground service failed to start: "));
        }
        Ok(url)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(t("这个平台没有本地模式", "this platform has no local mode").into())
    }
}

/// 停掉本机 dsh;正在启动的话把那次启动叫停
#[tauri::command]
async fn local_stop(app: AppHandle) {
    #[cfg(target_os = "android")]
    {
        let state = app.state::<AppState>();
        // 正在起:叫它停。先置标记再叫醒,启动那头两种时机(还在等 / 刚好起完)都看得到
        if let Some(token) = state.local_starting.lock().await.as_ref() {
            token.cancelled.store(true, Ordering::SeqCst);
            token.wake.notify_one();
        }
        let host = state.local.lock().await.take();
        if let Some(host) = host {
            host.stop().await;
        }
        let _ = tauri_plugin_dshlocal::stop_service(&app);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
    }
}

/// 本机 DSH 占了多少空间(运行时、数据各多少字节)。没有本地模式的平台报错
#[tauri::command]
async fn local_storage(app: AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let found = tauri::async_runtime::spawn_blocking(move || local::storage(&app))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("{e:#}"))?;
        return serde_json::to_value(found).map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(t("这个平台没有本地模式", "this platform has no local mode").into())
    }
}

/// 「本机」页上 Office 引擎那一行:这个安装包有没有这个入口、运行时解压过没有、装了没有、多大
#[tauri::command]
async fn local_office(app: AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "android")]
    {
        let found = local::office_state(&app).map_err(|e| format!("{e:#}"))?;
        return serde_json::to_value(found).map_err(|e| e.to_string());
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(t("这个平台没有本地模式", "this platform has no local mode").into())
    }
}

/// 下载并装上 Office 引擎,装完才返回。被 `local_office_cancel` 叫停时报 "cancelled"
#[tauri::command]
async fn local_office_install(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        return tauri::async_runtime::spawn_blocking(move || local::office_install(&app))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("{e:#}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(t("这个平台没有本地模式", "this platform has no local mode").into())
    }
}

/// 下到多少了(压缩包的字节数)
#[tauri::command]
async fn local_office_progress(app: AppHandle) -> Result<tauri_plugin_dshlocal::UpdateProgress, String> {
    blocking(move || tauri_plugin_dshlocal::fetch_progress(&app)).await
}

#[tauri::command]
async fn local_office_cancel(app: AppHandle) -> Result<(), String> {
    blocking(move || tauri_plugin_dshlocal::fetch_cancel(&app)).await
}

#[tauri::command]
async fn local_office_remove(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        return tauri::async_runtime::spawn_blocking(move || local::office_remove(&app))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("{e:#}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(t("这个平台没有本地模式", "this platform has no local mode").into())
    }
}

/// 删掉本机 DSH 解压出来的运行时;`with_data` 时连会话数据(DSH_HOME)一起删。
/// 在跑就先停,正在启动就先叫停。运行时在安装包里还有一份,下次启动会重新解压。
#[tauri::command]
async fn local_remove(app: AppHandle, with_data: bool) -> Result<(), String> {
    #[cfg(target_os = "android")]
    {
        local_stop(app.clone()).await;
        // 被叫停的那次启动收完尾才放开这把锁;拿到它之后到删完为止,新的启动进不来
        let state = app.state::<AppState>();
        let _gate = state.local_gate.lock().await;
        let app2 = app.clone();
        return tauri::async_runtime::spawn_blocking(move || local::remove(&app2, with_data))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("{e:#}"));
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, with_data);
        Err(t("这个平台没有本地模式", "this platform has no local mode").into())
    }
}

/// 远程连接的后台保活:退到后台时前端调用,挂一条静默常驻通知让系统把进程
/// 当前台进程,iroh 连接才不会因为 Doze / 缓存冻结而断。非 Android 无事发生。
#[tauri::command]
fn keep_alive_start(app: AppHandle, title: String, text: String, wake_lock: Option<bool>) {
    let _ = tauri_plugin_dshlocal::start_keep_alive(&app, &title, &text, wake_lock.unwrap_or(false));
}

#[tauri::command]
fn keep_alive_stop(app: AppHandle) {
    let _ = tauri_plugin_dshlocal::stop_keep_alive(&app);
}

/// 通知权限:Rust 侧走插件的原生请求。JS 的 Notification.requestPermission 在
/// Android WebView 里是摆设(永远返回 granted,但系统 POST_NOTIFICATIONS 根本没
/// 给,通知被系统静默丢弃),必须走 Kotlin 侧的原生权限请求(Android 13+ 弹半屏
/// 授权框,13 以下无此权限、恒为已授权)。
#[tauri::command]
fn notify_permission_state(app: AppHandle) -> bool {
    use tauri::plugin::PermissionState;
    use tauri_plugin_notification::NotificationExt;
    matches!(app.notification().permission_state().ok(), Some(PermissionState::Granted))
}

#[tauri::command]
fn notify_request_permission(app: AppHandle) -> bool {
    use tauri::plugin::PermissionState;
    use tauri_plugin_notification::NotificationExt;
    matches!(app.notification().request_permission().ok(), Some(PermissionState::Granted))
}

/// 把 dsh 页面里截下来的下载存进系统「下载」目录(见 download-bridge.js)。
/// 前端把 Blob 读成 base64 传进来;这里落到缓存目录的临时文件,交给插件拷进
/// 公共「下载」目录并发完成通知,临时文件随后删掉。返回最终文件名(重名时系统
/// 会改名)。只有安卓实现,其余平台报不支持,下载桥也只注给安卓。
#[tauri::command]
async fn save_download(app: AppHandle, name: String, mime: String, data: String) -> Result<String, String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| e.to_string())?;
    // 名字只取最后一段,去掉路径分隔与控制字符;落盘名再由插件按目录去重
    let clean: String = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    let clean = if clean.trim().is_empty() || clean == "." || clean == ".." { "download".to_string() } else { clean };
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("downloads");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!("{stamp}.part"));
    std::fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
    let mime = if mime.is_empty() { "application/octet-stream".to_string() } else { mime };
    let result = tauri_plugin_dshlocal::save_download(&app, &tmp.to_string_lossy(), &clean, &mime)
        .map_err(|e| e.to_string());
    let _ = std::fs::remove_file(&tmp);
    result
}

/// 打开系统设置里属于本应用的一页(仅安卓):page 为 "notifications" 是通知设置,
/// "battery" 是应用详情页——省电策略在各家系统里都从那一页进
#[tauri::command]
fn open_settings(app: AppHandle, page: String) -> Result<(), String> {
    tauri_plugin_dshlocal::open_settings(&app, &page).map_err(|e| e.to_string())
}

/// 把 App 退到后台(仅安卓)。返回键由页面接管:页面上还有打开的层就关最上面那层,
/// 一层都没有了才调这条离开 App
#[tauri::command]
fn leave_app(app: AppHandle) -> Result<(), String> {
    tauri_plugin_dshlocal::leave_app(&app).map_err(|e| e.to_string())
}

/// 剪贴板里的文字(仅安卓;别的平台报错,界面退回让人自己往输入框里贴)
#[tauri::command]
fn clipboard_text(app: AppHandle) -> Result<String, String> {
    tauri_plugin_dshlocal::clipboard_text(&app).map_err(|e| e.to_string())
}

/// 相机权限给了没有、系统还肯不肯再弹授权框(仅安卓;别的平台报错,界面那边就只是再要一次相机)
#[tauri::command]
async fn camera_permission(app: AppHandle) -> Result<tauri_plugin_dshlocal::CameraPermission, String> {
    blocking(move || tauri_plugin_dshlocal::camera_permission(&app)).await
}

/// 这台手机的名字、系统版本、内存总量与余量(仅安卓;别的平台报错,界面就不显示那张卡片)
#[tauri::command]
async fn device_info(app: AppHandle) -> Result<tauri_plugin_dshlocal::DeviceInfo, String> {
    blocking(move || tauri_plugin_dshlocal::device_info(&app)).await
}

// —— App 内更新(仅安卓)。实现全在插件的 Kotlin(DshUpdater.kt),这里只转发;
// 插件调用是阻塞的(下载要等落盘),一律放到阻塞线程,不卡 IPC ——

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> tauri::Result<T> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn update_check(app: AppHandle) -> Result<tauri_plugin_dshlocal::UpdateCheck, String> {
    blocking(move || tauri_plugin_dshlocal::update_check(&app)).await
}

/// 下载 `version` 的安装包,返回落盘路径
#[tauri::command]
async fn update_download(app: AppHandle, version: String) -> Result<String, String> {
    blocking(move || tauri_plugin_dshlocal::update_download(&app, &version)).await
}

#[tauri::command]
async fn update_progress(app: AppHandle) -> Result<tauri_plugin_dshlocal::UpdateProgress, String> {
    blocking(move || tauri_plugin_dshlocal::update_progress(&app)).await
}

/// 停掉正在进行的下载;`update_download` 那次调用随即以 "cancelled" 报错返回
#[tauri::command]
async fn update_cancel(app: AppHandle) -> Result<(), String> {
    blocking(move || tauri_plugin_dshlocal::update_cancel(&app)).await
}

/// 返回 "started",或 "needs-permission"(已打开「安装未知应用」设置页,用户允许后再装)
#[tauri::command]
async fn update_install(app: AppHandle, path: String) -> Result<String, String> {
    blocking(move || tauri_plugin_dshlocal::update_install(&app, &path)).await
}

/// 本机 dsh 的最近输出;启动失败时给用户看原因
#[tauri::command]
async fn local_log(app: AppHandle) -> Vec<String> {
    #[cfg(target_os = "android")]
    {
        let state = app.state::<AppState>();
        return match state.local.lock().await.as_ref() {
            Some(host) => host.log_tail().await,
            None => Vec::new(),
        };
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Vec::new()
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // iroh 引入的 reqwest 0.13 以 rustls-no-provider 构建:任何普通 reqwest 客户端
    // 在第一次构建时 panic("No rustls crypto provider is configured")——手机上
    // 打开 App 自动重连,端点一建就崩(Android 16 真机实测复现,release 与 debug
    // 同样)。在这里装全局默认 provider,ring 与 iroh 默认的 tls-ring 同一后端,
    // 零额外链接成本;重复安装返回 Err,忽略即可。
    let _ = rustls::crypto::ring::default_provider().install_default();

    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dshlocal::init())
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            list_hosts,
            rename_host,
            forget_host,
            pair,
            connect,
            disconnect,
            app_version,
            set_lang,
            local_status,
            local_info,
            local_storage,
            local_office,
            local_office_install,
            local_office_progress,
            local_office_cancel,
            local_office_remove,
            local_remove,
            local_start,
            local_stop,
            local_log,
            keep_alive_start,
            keep_alive_stop,
            notify_permission_state,
            notify_request_permission,
            save_download,
            open_settings,
            leave_app,
            clipboard_text,
            camera_permission,
            device_info,
            update_check,
            update_download,
            update_progress,
            update_cancel,
            update_install
        ])
        .setup(|app| {
            // 窗口改在这里建(配置里 create: false):启动脚本只能在建窗口时挂,
            // 而 dsh 页面活在 iframe 里,只挂主 frame 够不着它。窗口属性仍在 tauri.conf.json。
            let builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &app.config().app.windows[0])?
                .initialization_script_for_all_frames(include_str!("../webview-compat.js"))
                // dsh 界面那个 iframe 要能应 App 界面的要求把自己登记进当前的历史条目,返回键才退得到它里面压的历史
                .initialization_script_for_all_frames(include_str!("../frame-history.js"))
                // 主机页里的插件界面靠这个标记认出「我长在这个 App 里」。它不能靠
                // window.parent !== window 自己判:dsh 桌面端的插件界面也在内嵌
                // frame 里,那样判会把桌面端当成手机。谁是 App 谁挂标记。
                // 第二个标记说的是「这个 App 自己有电脑列表那一页(底部导航里的『电脑』),从会话页返回就到」:
                // 插件看到它,就不在 dsh 侧栏里再画那颗「我的电脑」。不认识这个标记的老插件照旧画、
                // 照旧发 open-hosts,界面那边收到就退出会话页(见 ui/main.js)。
                .initialization_script_for_all_frames(format!(
                    "window.__DSH_TETHER_APP__ = {:?}; window.__DSH_TETHER_NAV__ = true;",
                    env!("CARGO_PKG_VERSION")
                ));
            // 安卓 WebView 存不了 blob: 下载,dsh 的下载全是 blob:;在 iframe 里截下来交给
            // save_download。其余平台不注,保持 WebView 原行为
            #[cfg(target_os = "android")]
            let builder = builder.initialization_script_for_all_frames(include_str!("../download-bridge.js"));
            let window = builder.build()?;
            #[cfg(target_os = "android")]
            system_dns::install(&window);
            #[cfg(not(target_os = "android"))]
            let _ = window;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("tauri failed to start");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 原因链里重复的话只说一遍() {
        // 三层都说 timed out(安卓上连一台不在线的电脑,实测就是这样的链)
        let e: anyhow::Error = std::io::Error::other("timed out").into();
        let e = e.context("timed out").context("timed out").context(Coded::new("unreachable", "连不上主机"));
        assert_eq!(format!("{e:#}"), "连不上主机: timed out: timed out: timed out");
        assert_eq!(chain_text(&e), "连不上主机: timed out");
        // 外层的话末尾已经带着里层那句
        let e: anyhow::Error = std::io::Error::other("connection refused").into();
        let e = e.context("connect failed: connection refused").context("连不上主机");
        assert_eq!(chain_text(&e), "连不上主机: connect failed: connection refused");
        // 不相邻的、不一样的都留着;只有一层的原样
        let e: anyhow::Error = std::io::Error::other("timed out").into();
        let e = e.context("relay unreachable").context("timed out");
        assert_eq!(chain_text(&e), "timed out: relay unreachable: timed out");
        let e: anyhow::Error = Coded::new("bad-code", "配对失败: 配对码不正确").into();
        assert_eq!(chain_text(&e), "配对失败: 配对码不正确");
    }

    #[test]
    fn 原因码能从报错里取回_给人看的句子不变() {
        let io: Result<()> = Err(std::io::Error::other("timed out").into());
        let e = io.context(Coded::new("unreachable", "连不上主机")).unwrap_err();
        assert_eq!(e.downcast_ref::<Coded>().map(|c| c.code.as_str()), Some("unreachable"));
        assert_eq!(format!("{e:#}"), "连不上主机: timed out");

        let e: anyhow::Error = Coded::new("bad-code", "配对失败: 配对码不正确").into();
        assert_eq!(e.downcast_ref::<Coded>().map(|c| c.code.as_str()), Some("bad-code"));
        assert_eq!(format!("{e:#}"), "配对失败: 配对码不正确");

        // 外面再套一层说明,码照样取得到
        let e = Err::<(), _>(e).context("外面一层").unwrap_err();
        assert_eq!(e.downcast_ref::<Coded>().map(|c| c.code.as_str()), Some("bad-code"));

        // 没带码的报错取不到码
        let plain: anyhow::Error = std::io::Error::other("x").into();
        assert!(plain.downcast_ref::<Coded>().is_none());
    }
}
