package cc.zexa.dshtether.dshlocal

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.view.View
import android.webkit.WebView
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class ServiceArgs {
  var title: String = "DSH Tether"
  var text: String = ""
}

@InvokeArg
class KeepAliveArgs {
  var title: String = "DSH Tether"
  var text: String = ""
  /** 熄屏时也持有 CPU 唤醒锁;手机端页面的开关,默认关 */
  var wakeLock: Boolean = false
}

@InvokeArg
class UpdateDownloadArgs {
  var version: String = ""
}

@InvokeArg
class UpdateInstallArgs {
  var path: String = ""
}

@InvokeArg
class FetchArgs {
  var urls: Array<String> = arrayOf()
  var sha512: String = ""
  var dest: String = ""
}

@InvokeArg
class OpenSettingsArgs {
  /** "notifications" = 本应用的通知设置;其余 = 本应用的详情页 */
  var page: String = ""
}

@InvokeArg
class SaveDownloadArgs {
  var path: String = ""
  var name: String = ""
  var mime: String = ""
}

/** Rust 侧经 run_mobile_plugin 调 startService / stopService;不暴露给 JS。 */
@TauriPlugin
class DshLocalPlugin(private val activity: Activity) : Plugin(activity) {
  override fun load(webView: WebView) {
    super.load(webView)
    // MainActivity 在所有版本上都调了 enableEdgeToEdge():窗口不再适配系统栏,
    // windowSoftInputMode=adjustResize 随之不再压缩窗口(API 30+ 明确如此,
    // Android 15 targetSdk≥35 更是强制边到边),键盘直接盖在 WebView 上,
    // dsh 的输入框待在键盘底下(0.1.28 真机报告)。改为把 IME inset 变成内容区
    // 底部 padding:WebView 随之变矮,页面 innerHeight 变小,输入框跟着键盘上移,
    // 等同 adjustResize 旧行为。不分版本:病根 enableEdgeToEdge 也不分版本,
    // WindowInsetsCompat 的 ime() 在低版本由 androidx 兼容实现。
    val content = activity.window.decorView.findViewById<View>(android.R.id.content)
    val target = content ?: activity.window.decorView
    ViewCompat.setOnApplyWindowInsetsListener(target) { v, insets ->
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
      v.setPadding(v.paddingLeft, v.paddingTop, v.paddingRight, ime.bottom)
      insets
    }
    ViewCompat.requestApplyInsets(target)
  }

  @Command
  fun startService(invoke: Invoke) {
    val args = invoke.parseArgs(ServiceArgs::class.java)
    val intent = Intent(activity, DshLocalService::class.java)
      .putExtra(DshLocalService.EXTRA_TITLE, args.title)
      .putExtra(DshLocalService.EXTRA_TEXT, args.text)
    ContextCompat.startForegroundService(activity, intent)
    invoke.resolve()
  }

  @Command
  fun stopService(invoke: Invoke) {
    activity.stopService(Intent(activity, DshLocalService::class.java))
    invoke.resolve()
  }

  @Command
  fun startKeepAlive(invoke: Invoke) {
    val args = invoke.parseArgs(KeepAliveArgs::class.java)
    val intent = Intent(activity, DshKeepAliveService::class.java)
      .putExtra(DshKeepAliveService.EXTRA_TITLE, args.title)
      .putExtra(DshKeepAliveService.EXTRA_TEXT, args.text)
      .putExtra(DshKeepAliveService.EXTRA_WAKE_LOCK, args.wakeLock)
    ContextCompat.startForegroundService(activity, intent)
    invoke.resolve()
  }

  @Command
  fun stopKeepAlive(invoke: Invoke) {
    activity.stopService(Intent(activity, DshKeepAliveService::class.java))
    invoke.resolve()
  }

  /**
   * 打开系统设置里属于本应用的某一页。notifications 是通知设置(Android 8 起有单独一页);
   * 别的一律开应用详情页——省电策略、电池用量各家系统叫法不同、位置不同,但都从这一页进。
   * 通知那页打不开(个别系统没有这个入口)也退到详情页。
   */
  @Command
  fun openSettings(invoke: Invoke) {
    val args = invoke.parseArgs(OpenSettingsArgs::class.java)
    val details = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${activity.packageName}"))
    val wanted = if (args.page == "notifications" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
    } else {
      details
    }
    try {
      try {
        activity.startActivity(wanted)
      } catch (e: Exception) {
        if (wanted === details) throw e
        activity.startActivity(details)
      }
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject(e.message ?: e.toString())
    }
  }

  /**
   * 相机权限现在的状态:granted 给了没有;canAsk 系统还肯不肯再弹授权框。
   * 人拒过一回之后 canAsk 是 true(还能再问一次);拒过两回、或者勾了「不再询问」之后是 false——这时再申请,
   * 系统问都不问就拒,只能让人去系统设置里开。从没申请过的时候它也是 false,所以只在「申请过、被拒了」
   * 之后问才有意义(扫码页的「去开启」就是这么用的)。
   */
  @Command
  fun cameraPermission(invoke: Invoke) {
    val ret = JSObject()
    ret.put("granted", ContextCompat.checkSelfPermission(activity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
    ret.put("canAsk", ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.CAMERA))
    invoke.resolve(ret)
  }

  /**
   * 把 App 退到后台:活动不销毁,页面和连接都留着。返回键由页面接管之后(见 app/ui/main.js),
   * 页面上已经没有可关的层时调这条——和系统自己处理最底层返回键的做法一致(Android 12 起是退到后台;
   * 更早的系统是销毁活动,这里统一成退到后台,回来时不用重新加载)。
   */
  @Command
  fun leaveApp(invoke: Invoke) {
    activity.moveTaskToBack(true)
    invoke.resolve()
  }

  /**
   * 剪贴板里的文字;没有东西、或者放的不是文字时是空串。配对时的「粘贴」按钮用:
   * WebView 里的 navigator.clipboard.readText 在安卓上要不到权限。
   * 系统只让前台的应用读剪贴板,这里是人点了按钮才调的,那时一定在前台。
   */
  @Command
  fun clipboardText(invoke: Invoke) {
    val manager = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    val text = try {
      manager.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(activity)?.toString() ?: ""
    } catch (e: Exception) {
      ""
    }
    invoke.resolve(JSObject().apply { put("text", text) })
  }

  /** 这台手机叫什么、什么系统、内存多大还剩多少:「本机」页上那张卡片用 */
  @Command
  fun deviceInfo(invoke: Invoke) {
    val manager = activity.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
    val memory = ActivityManager.MemoryInfo().also { manager.getMemoryInfo(it) }
    // 人在系统里给手机起的名字,多数机型默认就是销售型号(如 Redmi K70);
    // Build.MODEL 给的是 23113RKC6C 这种内部型号,取不到名字时才退到它。
    // 键名直接写字面量:Settings.Global.DEVICE_NAME 这个常量 API 25 才有,而这里最低支持 24
    val named = try {
      Settings.Global.getString(activity.contentResolver, "device_name")
    } catch (e: Exception) {
      null
    }
    val name = if (!named.isNullOrBlank()) named else "${Build.MANUFACTURER} ${Build.MODEL}".trim()
    invoke.resolve(JSObject().apply {
      put("name", name)
      put("release", Build.VERSION.RELEASE ?: "")
      put("sdk", Build.VERSION.SDK_INT)
      put("memTotal", memory.totalMem)
      put("memAvail", memory.availMem)
    })
  }

  /** 下载桥截下的文件:Rust 已落到缓存临时文件,这里存进公共「下载」。拷贝可能
   *  有几十 MB,不占主线程。 */
  @Command
  fun saveDownload(invoke: Invoke) {
    val args = invoke.parseArgs(SaveDownloadArgs::class.java)
    Thread {
      try {
        val name = DshDownloads.save(activity.applicationContext, java.io.File(args.path), args.name, args.mime)
        invoke.resolve(JSObject().apply { put("name", name) })
      } catch (e: Exception) {
        invoke.reject(e.message ?: e.toString())
      }
    }.start()
  }

  // —— App 内更新,实现都在 DshUpdater;联网的两条不占主线程 ——

  @Command
  fun updateCheck(invoke: Invoke) {
    Thread {
      try {
        val c = DshUpdater.check(activity.applicationContext)
        invoke.resolve(JSObject().apply {
          put("current", c.current)
          put("latest", c.latest)
          put("available", c.available)
        })
      } catch (e: Exception) {
        invoke.reject(e.message ?: e.toString())
      }
    }.start()
  }

  @Command
  fun updateDownload(invoke: Invoke) {
    val args = invoke.parseArgs(UpdateDownloadArgs::class.java)
    Thread {
      try {
        val path = DshUpdater.download(activity.applicationContext, args.version)
        invoke.resolve(JSObject().apply { put("path", path) })
      } catch (e: Exception) {
        invoke.reject(e.message ?: e.toString())
      }
    }.start()
  }

  @Command
  fun updateCancel(invoke: Invoke) {
    DshUpdater.cancel()
    invoke.resolve()
  }

  @Command
  fun updateProgress(invoke: Invoke) {
    invoke.resolve(JSObject().apply {
      put("downloaded", DshUpdater.downloaded)
      put("total", DshUpdater.total)
    })
  }

  // —— 可选组件的下载,实现在 DshFetch;下载不占主线程 ——

  @Command
  fun fetchArchive(invoke: Invoke) {
    val args = invoke.parseArgs(FetchArgs::class.java)
    Thread {
      try {
        DshFetch.fetch(args.urls.toList(), args.sha512, args.dest)
        invoke.resolve()
      } catch (e: Exception) {
        invoke.reject(e.message ?: e.toString())
      }
    }.start()
  }

  @Command
  fun fetchCancel(invoke: Invoke) {
    DshFetch.cancel()
    invoke.resolve()
  }

  @Command
  fun fetchProgress(invoke: Invoke) {
    invoke.resolve(JSObject().apply {
      put("downloaded", DshFetch.downloaded)
      put("total", DshFetch.total)
    })
  }

  @Command
  fun updateInstall(invoke: Invoke) {
    val args = invoke.parseArgs(UpdateInstallArgs::class.java)
    try {
      invoke.resolve(JSObject().apply { put("status", DshUpdater.install(activity, args.path)) })
    } catch (e: Exception) {
      invoke.reject(e.message ?: e.toString())
    }
  }
}
