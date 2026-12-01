// 起测试用的安卓模拟器(已经开着就不动)。node scripts/app-test/emu-boot.mjs [emulator 的附加参数…]
//
// AVD 放在仓库里(tmp_avd/,被 .gitignore 忽略),不碰这台机器上别的 AVD。头一回要先建:
//   ANDROID_AVD_HOME=<仓库>/tmp_avd avdmanager create avd -n dsh_tether_test -k "system-images;android-33;google_apis;x86_64" -d pixel_6
// 默认:无窗口、ANGLE 渲染、关 Vulkan、后置相机用虚拟场景,端口 5570(设备名 emulator-5570)。
// 关:adb -s emulator-5570 emu kill
import { spawn } from 'node:child_process'
import { openSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ROOT, ANDROID_SDK } from './paths.mjs'
import { sh, sleep } from './emu-lib.mjs'

const alive = () => { try { return sh('getprop sys.boot_completed').trim() === '1' } catch { return false } }
export async function ensureEmulator(extra = []) {
  if (!alive()) {
    const avdHome = ROOT + 'tmp_avd'
    if (!existsSync(avdHome + '/dsh_tether_test.ini')) throw new Error('no AVD at ' + avdHome + ' (see the top of emu-boot.mjs for how to create it)')
    const args = ['-avd', 'dsh_tether_test', '-no-window', '-no-audio', '-no-boot-anim', '-no-snapshot', '-port', '5570', '-memory', '3072', '-camera-back', 'virtualscene',
      ...(extra.length ? extra : ['-gpu', 'angle_indirect', '-feature', '-Vulkan'])]
    const log = openSync(ROOT + 'tmp_emu_run.log', 'w')
    spawn(ANDROID_SDK + '/emulator/emulator.exe', args, { stdio: ['ignore', log, log], detached: true,
      env: { ...process.env, ANDROID_AVD_HOME: avdHome.replaceAll('/', '\\'), ANDROID_SDK_ROOT: ANDROID_SDK.replaceAll('/', '\\') } }).unref()
    console.log('emulator starting:', args.join(' '))
    const t0 = Date.now()
    for (let i = 0; i < 150 && !alive(); i++) await sleep(2000)
    if (!alive()) throw new Error('the emulator did not boot (see tmp_emu_run.log)')
    await sleep(6000)
    console.log('booted in', Math.round((Date.now() - t0) / 1000), 's')
  }
  // 这个版本的模拟器(37.1.11)在 WebView 开着 GPU 栅格化时会自己退出(画「添加电脑」页头部那段动画时,三种 -gpu 模式都一样)。
  // 镜像是 userdebug 的,WebView 会读这个文件里的启动参数:关掉 GPU 栅格化就稳了
  sh(`echo 'webview --disable-gpu-rasterization' > /data/local/tmp/webview-command-line; sync`)
}

if (process.argv[1] && fileURLToPath(import.meta.url).replaceAll('\\', '/') === process.argv[1].replaceAll('\\', '/')) {
  await ensureEmulator(process.argv.slice(2))
  console.log('ready')
}
