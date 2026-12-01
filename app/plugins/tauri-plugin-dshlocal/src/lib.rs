//! 本地模式的 Android 前台服务:手机上跑着 dsh 时挂一条常驻通知,系统就不会在
//! App 退到后台时把进程(连同 node 子进程)收掉。只有 Android 有实现;其余平台
//! 的调用是空操作,调用方不用分平台。
#[cfg(target_os = "android")]
use serde::Serialize;
use tauri::plugin::{Builder, TauriPlugin};
use tauri::Runtime;

#[cfg(target_os = "android")]
use tauri::{plugin::PluginHandle, Manager};

#[cfg(target_os = "android")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ServiceArgs<'a> {
    title: &'a str,
    text: &'a str,
}

#[cfg(target_os = "android")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct KeepAliveArgs<'a> {
    title: &'a str,
    text: &'a str,
    wake_lock: bool,
}

#[cfg(target_os = "android")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SaveDownloadArgs<'a> {
    path: &'a str,
    name: &'a str,
    mime: &'a str,
}

#[cfg(target_os = "android")]
#[derive(serde::Deserialize)]
struct SavedDownload {
    name: String,
}

/// App 内更新:查到的版本(Kotlin DshUpdater.check 的结果)
#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct UpdateCheck {
    pub current: String,
    pub latest: String,
    pub available: bool,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct UpdateProgress {
    pub downloaded: i64,
    pub total: i64,
}

#[cfg(target_os = "android")]
#[derive(Serialize)]
struct OpenSettingsArgs<'a> {
    page: &'a str,
}

#[cfg(target_os = "android")]
#[derive(serde::Deserialize)]
struct ClipboardText {
    text: String,
}

/// 相机权限现在的状态。Kotlin `cameraPermission` 的结果
#[derive(serde::Serialize, serde::Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CameraPermission {
    pub granted: bool,
    /// 系统还肯不肯再弹授权框。拒过一回之后是 true;拒过两回、或者勾了「不再询问」之后是 false
    pub can_ask: bool,
}

/// 这台手机:名字、系统版本、内存(字节)。Kotlin `deviceInfo` 的结果
#[derive(serde::Serialize, serde::Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub name: String,
    /// 系统版本号,如 "16"
    pub release: String,
    /// API 级别,如 36
    pub sdk: i32,
    pub mem_total: i64,
    /// 此刻还能分给应用的内存;总量减它就是已经用掉的
    pub mem_avail: i64,
}

#[cfg(target_os = "android")]
#[derive(Serialize)]
struct UpdateDownloadArgs<'a> {
    version: &'a str,
}

#[cfg(target_os = "android")]
#[derive(Serialize)]
struct UpdateInstallArgs<'a> {
    path: &'a str,
}

#[cfg(target_os = "android")]
#[derive(Serialize)]
struct FetchArgs<'a> {
    urls: &'a [String],
    sha512: &'a str,
    dest: &'a str,
}

#[cfg(target_os = "android")]
#[derive(serde::Deserialize)]
struct UpdateDownloaded {
    path: String,
}

#[cfg(target_os = "android")]
#[derive(serde::Deserialize)]
struct UpdateInstalled {
    status: String,
}

#[cfg(target_os = "android")]
pub struct DshLocal<R: Runtime>(PluginHandle<R>);

#[cfg(target_os = "android")]
impl<R: Runtime> DshLocal<R> {
    pub fn start_service(&self, title: &str, text: &str) -> tauri::Result<()> {
        self.0
            .run_mobile_plugin::<()>("startService", ServiceArgs { title, text })
            .map_err(Into::into)
    }

    pub fn stop_service(&self) -> tauri::Result<()> {
        self.0.run_mobile_plugin::<()>("stopService", ()).map_err(Into::into)
    }

    pub fn start_keep_alive(&self, title: &str, text: &str, wake_lock: bool) -> tauri::Result<()> {
        self.0
            .run_mobile_plugin::<()>("startKeepAlive", KeepAliveArgs { title, text, wake_lock })
            .map_err(Into::into)
    }

    pub fn stop_keep_alive(&self) -> tauri::Result<()> {
        self.0.run_mobile_plugin::<()>("stopKeepAlive", ()).map_err(Into::into)
    }

    pub fn save_download(&self, path: &str, name: &str, mime: &str) -> tauri::Result<String> {
        self.0
            .run_mobile_plugin::<SavedDownload>("saveDownload", SaveDownloadArgs { path, name, mime })
            .map(|saved| saved.name)
            .map_err(Into::into)
    }

    pub fn open_settings(&self, page: &str) -> tauri::Result<()> {
        self.0.run_mobile_plugin::<()>("openSettings", OpenSettingsArgs { page }).map_err(Into::into)
    }

    pub fn clipboard_text(&self) -> tauri::Result<String> {
        self.0.run_mobile_plugin::<ClipboardText>("clipboardText", ()).map(|c| c.text).map_err(Into::into)
    }

    pub fn leave_app(&self) -> tauri::Result<()> {
        self.0.run_mobile_plugin::<()>("leaveApp", ()).map_err(Into::into)
    }

    pub fn camera_permission(&self) -> tauri::Result<CameraPermission> {
        self.0.run_mobile_plugin::<CameraPermission>("cameraPermission", ()).map_err(Into::into)
    }

    pub fn device_info(&self) -> tauri::Result<DeviceInfo> {
        self.0.run_mobile_plugin::<DeviceInfo>("deviceInfo", ()).map_err(Into::into)
    }

    pub fn update_check(&self) -> tauri::Result<UpdateCheck> {
        self.0.run_mobile_plugin::<UpdateCheck>("updateCheck", ()).map_err(Into::into)
    }

    pub fn update_download(&self, version: &str) -> tauri::Result<String> {
        self.0
            .run_mobile_plugin::<UpdateDownloaded>("updateDownload", UpdateDownloadArgs { version })
            .map(|d| d.path)
            .map_err(Into::into)
    }

    pub fn update_progress(&self) -> tauri::Result<UpdateProgress> {
        self.0.run_mobile_plugin::<UpdateProgress>("updateProgress", ()).map_err(Into::into)
    }

    pub fn fetch_archive(&self, urls: &[String], sha512: &str, dest: &str) -> tauri::Result<()> {
        self.0.run_mobile_plugin::<()>("fetchArchive", FetchArgs { urls, sha512, dest }).map_err(Into::into)
    }

    pub fn fetch_progress(&self) -> tauri::Result<UpdateProgress> {
        self.0.run_mobile_plugin::<UpdateProgress>("fetchProgress", ()).map_err(Into::into)
    }

    pub fn fetch_cancel(&self) -> tauri::Result<()> {
        self.0.run_mobile_plugin::<()>("fetchCancel", ()).map_err(Into::into)
    }

    pub fn update_cancel(&self) -> tauri::Result<()> {
        self.0.run_mobile_plugin::<()>("updateCancel", ()).map_err(Into::into)
    }

    pub fn update_install(&self, path: &str) -> tauri::Result<String> {
        self.0
            .run_mobile_plugin::<UpdateInstalled>("updateInstall", UpdateInstallArgs { path })
            .map(|r| r.status)
            .map_err(Into::into)
    }
}

/// 起前台服务(带通知)。非 Android 平台无事发生。
pub fn start_service<R: Runtime>(app: &tauri::AppHandle<R>, title: &str, text: &str) -> tauri::Result<()> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().start_service(title, text);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, title, text);
        Ok(())
    }
}

pub fn stop_service<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<()> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().stop_service();
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(())
    }
}

/// 起远程连接的后台保活前台服务(带静默常驻通知)。`wake_lock` 为真时服务期间
/// 另持 CPU 唤醒锁,熄屏深度休眠也不停。非 Android 平台无事发生。
pub fn start_keep_alive<R: Runtime>(
    app: &tauri::AppHandle<R>,
    title: &str,
    text: &str,
    wake_lock: bool,
) -> tauri::Result<()> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().start_keep_alive(title, text, wake_lock);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, title, text, wake_lock);
        Ok(())
    }
}

pub fn stop_keep_alive<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<()> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().stop_keep_alive();
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(())
    }
}

/// 把 `path` 处的文件拷进系统公共「下载」目录(显示名 `name`,类型 `mime`)并发
/// 完成通知,返回最终文件名(重名时系统会改名)。`path` 本身不动,调用方自己删。
/// 非 Android 平台报不支持。
pub fn save_download<R: Runtime>(app: &tauri::AppHandle<R>, path: &str, name: &str, mime: &str) -> tauri::Result<String> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().save_download(path, name, mime);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, path, name, mime);
        Err(tauri::Error::Io(std::io::Error::new(std::io::ErrorKind::Unsupported, "save_download is Android-only")))
    }
}

/// 只有 Android 有实现的那些调用,在别的平台上统一报这个错
#[cfg(not(target_os = "android"))]
fn android_only<T>() -> tauri::Result<T> {
    Err(tauri::Error::Io(std::io::Error::new(std::io::ErrorKind::Unsupported, "Android-only")))
}

/// 打开系统设置里属于本应用的一页:`page` 为 "notifications" 开通知设置,其余开应用详情页
/// (省电策略从那里进)。非 Android 平台报不支持。
pub fn open_settings<R: Runtime>(app: &tauri::AppHandle<R>, page: &str) -> tauri::Result<()> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().open_settings(page);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, page);
        android_only()
    }
}

/// 把 App 退到后台:活动不销毁,页面和连接都留着。非 Android 平台报不支持。
pub fn leave_app<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<()> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().leave_app();
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        android_only()
    }
}

/// 剪贴板里的文字(没有、或者不是文字时为空串)。非 Android 平台报不支持。
pub fn clipboard_text<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<String> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().clipboard_text();
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        android_only()
    }
}

/// 相机权限给了没有、系统还肯不肯再弹授权框。非 Android 平台报不支持。
pub fn camera_permission<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<CameraPermission> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().camera_permission();
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        android_only()
    }
}

/// 这台手机的名字、系统版本和内存。非 Android 平台报不支持。
pub fn device_info<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<DeviceInfo> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().device_info();
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        android_only()
    }
}

// App 内更新,实现全在 Kotlin(DshUpdater.kt),这里只转发。都是阻塞调用:下载要
// 等文件落完盘才返回,调用方放到阻塞线程里。非 Android 平台报不支持。

pub fn update_check<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<UpdateCheck> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().update_check();
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        android_only()
    }
}

/// 下载 `version` 的安装包(与本机同 ABI),校验包名与版本号后返回落盘路径
pub fn update_download<R: Runtime>(app: &tauri::AppHandle<R>, version: &str) -> tauri::Result<String> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().update_download(version);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, version);
        android_only()
    }
}

pub fn update_progress<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<UpdateProgress> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().update_progress();
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        android_only()
    }
}

/// 下载一个 gzip 包并解成 `dest`(见 Kotlin 的 DshFetch):`urls` 按顺序试,`sha512` 是压缩包的校验值(十六进制)。
/// 等文件落完盘才返回,调用方放到阻塞线程里。被 `fetch_cancel` 停下时以 "cancelled" 报错
pub fn fetch_archive<R: Runtime>(app: &tauri::AppHandle<R>, urls: &[String], sha512: &str, dest: &str) -> tauri::Result<()> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().fetch_archive(urls, sha512, dest);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, urls, sha512, dest);
        android_only()
    }
}

pub fn fetch_progress<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<UpdateProgress> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().fetch_progress();
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        android_only()
    }
}

pub fn fetch_cancel<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<()> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().fetch_cancel();
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        android_only()
    }
}

/// 停掉正在进行的下载。`update_download` 那边随即以 "cancelled" 报错返回;没在下载就什么都不发生
pub fn update_cancel<R: Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<()> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().update_cancel();
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        android_only()
    }
}

/// 交给系统安装器。返回 "started",或 "needs-permission"(已打开「安装未知应用」设置页)
pub fn update_install<R: Runtime>(app: &tauri::AppHandle<R>, path: &str) -> tauri::Result<String> {
    #[cfg(target_os = "android")]
    {
        return app.state::<DshLocal<R>>().update_install(path);
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, path);
        android_only()
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("dshlocal")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let handle = api.register_android_plugin("cc.zexa.dshtether.dshlocal", "DshLocalPlugin")?;
                app.manage(DshLocal(handle));
            }
            #[cfg(not(target_os = "android"))]
            {
                let _ = (app, api);
            }
            Ok(())
        })
        .build()
}
