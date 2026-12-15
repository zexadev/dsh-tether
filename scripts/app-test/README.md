# 手机 App 界面与配对流程的测试脚本

不进 CI(要本机的 Chrome、编好的 sidecar 和 App、安卓模拟器),改界面、改连接逻辑、改电脑端「连接手机」页之后手动跑。
都在仓库根下执行;截图和临时数据落在根目录的 `tmp_*` 里(被 `.gitignore` 忽略)。

## 三层

| 层 | 脚本 | 要什么 | 验什么 |
|---|---|---|---|
| 假后端 | `ui-check.mjs` `ui-scan.mjs` `ui-intro.mjs` | Chrome | 界面逻辑:`mock.js` 顶替 `window.__TAURI__`(事件字段、原因码照 Rust 的约定),无头 Chrome 开 `app/ui/index.html`。扫码那组用 Chrome 的假摄像头放一帧画着码的画面 |
| 假后端 | `pc-check.mjs` `pc-dsh-css.mjs` `qr-check.mjs` | Chrome | 电脑端插件(`index.js` 的注入脚本):「连接手机」页的各个状态;二维码编码器和手机端认码用的 jsQR 对测 |
| 真后端 | `e2e-conn.mjs` `e2e-ui.mjs` `e2e-scan.mjs` | `cargo build -p tether-host` 和桌面版 App(见下) | 真的 sidecar + 桌面上跑的 App,经 WebView2 的调试口驱动。conn 只走命令和事件;ui、scan 走界面 |
| 真 dsh | `dsh-verify.mjs` `e2e-settings.mjs` | Chrome、`cargo build --release -p tether-host`、能联网装 dsh(npx) | 升 dsh 版本时用,参数是 dsh 的版本号。verify 核接口层(认证、路由、栅栏、index 注入、经 phone-sim 代理);settings 开真的 dsh web 看「手机远程」一页和「添加工作区」,加 `app` 装成手机 App 的页面。跑之前要临时给 index.js 加一行 `--data-dir`,见脚本开头 |
| 安卓 | `emu-scan.mjs` `emu-back.mjs` `emu-intro.mjs` `emu-tour.mjs` | 安卓模拟器(见下) | 只有安卓上才有的行为:相机权限的系统授权框、返回键、iframe 里的历史、新界面介绍;tour 只截图 |

另有 `keys.mjs`(界面用到的文案键中英两份都有、没有多余的)、`sheet.py`(把截图拼成一张)、`diff.py`(两组截图逐像素比)、
`ui-glow.mjs`(停掉动画给主卡各状态截图,改颜色写法前后对比用)。

## 怎么跑

```sh
node scripts/app-test/ui-check.mjs        # 假后端的几组直接跑,静态服务(serve.mjs)它们自己会起

# 真后端:先编。App 的界面是编进二进制里的,改了 app/ui 要重编
cargo build -p tether-host
cargo build -p dsh-tether-app --features tauri/custom-protocol
node scripts/app-test/e2e-ui.mjs

# 安卓:模拟器没开会自己开;包要先打
bash scripts/app-test/emu-build.sh
node scripts/app-test/emu-back.mjs
```

每条检查失败时打印 `FAIL 名字 现场数据`,最后一行 `pass N  fail M`;环境变量 `V=1` 时假后端那几组把通过的也列出来。

## 要知道的几件事

- **真后端那几组会起一个真的 App 窗口**,并清空 `%APPDATA%/cc.zexa.dshtether`(桌面版 App 的数据目录,平时没人用)。
  清理进程只按命令行里带 `tmp_e2e` 的杀,不会动别的 `tether-host`。
- **模拟器**:AVD 放在仓库里的 `tmp_avd/`,怎么建写在 `emu-boot.mjs` 开头。镜像是 android-33 google_apis x86_64
  (WebView 109,正好当一台「WebView 比较老」的手机用)。
  - 模拟器进程崩了的话,刚装的包会丢(没落盘),所以 `emu-lib.mjs` 的 `launch()` 每次都核对包的指纹和界面文件,对不上就重装。
  - 这个版本的模拟器在 WebView 开着 GPU 栅格化时会自己退出,`emu-boot.mjs` 已经替它关掉了。
  - 相机是模拟器的虚拟场景,里面摆不出一张对着镜头的二维码:权限那条路是真的,认码那一段的画面是页面里画出来的。
- 这些脚本在 Windows + Git Bash 下写的、跑的;路径默认值(Chrome、安卓 SDK、NDK)在 `paths.mjs` 和 `emu-build.sh` 里,可用环境变量覆盖。
