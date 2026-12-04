//! 让 iroh 读得到手机自己的 DNS。
//!
//! iroh 的解析器在安卓上经 JNI 问 ConnectivityManager 要当前网络的 DNS 服务器,JVM 和 Context
//! 从 ndk-context 里取。这个壳用的 tao 不往 ndk-context 里放东西,不交接的话那一步每次都失败,
//! 解析器只剩它自带的公共 DNS(Cloudflare / Google / Quad9)。那几家到不了的网络上(国内蜂窝网络
//! 实测如此),dns.iroh.link 和 relay 的域名都解析不出来,表现就是「连不上主机」,而同一台手机
//! 换到 WiFi 就好。
//!
//! 读系统 DNS 还要 ACCESS_NETWORK_STATE 权限(见 AndroidManifest.xml),缺了同样读不到。

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use jni::objects::JObject;
use jni::JNIEnv;

/// 交接做完了(成没成都算):建端点的那头等的是这个
static DONE: AtomicBool = AtomicBool::new(false);

/// 等交接的上限。交接排在界面线程上,正常几十毫秒就到;到点还没到就不等了,
/// 那样解析器照旧只有公共 DNS,不比原先差
const WAIT: Duration = Duration::from_secs(3);

/// 把 JVM 和应用的 Context 交给 ndk-context。只在建窗口后调一次。
pub fn install(window: &tauri::WebviewWindow) {
    let asked = window.with_webview(|webview| {
        webview.jni_handle().exec(|env, activity, _webview| {
            if let Err(e) = hand_over(env, activity) {
                eprintln!("[tether] system DNS unavailable: {e}");
            }
            DONE.store(true, Ordering::SeqCst);
        });
    });
    if asked.is_err() {
        DONE.store(true, Ordering::SeqCst);
    }
}

fn hand_over(env: &mut JNIEnv, activity: &JObject) -> jni::errors::Result<()> {
    let vm = env.get_java_vm()?;
    // 要的是应用的 Context 而不是 Activity:Activity 会随界面重建换掉,而交出去的指针得活到进程结束
    let context = env.call_method(activity, "getApplicationContext", "()Landroid/content/Context;", &[])?.l()?;
    let context = env.new_global_ref(context)?;
    let raw = context.as_obj().as_raw();
    // 这个全局引用故意不放:ndk-context 只记指针,引用一放指针就悬空
    std::mem::forget(context);
    // SAFETY: JVM 活到进程结束;Context 由上面那个不再释放的全局引用拿着,同样活到进程结束
    unsafe { iroh::dns::install_android_jni_context(vm.get_java_vm_pointer() as *mut c_void, raw as *mut c_void) };
    Ok(())
}

pub async fn wait_ready() {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !DONE.load(Ordering::SeqCst) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
